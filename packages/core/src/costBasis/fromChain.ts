import { palletIdOf } from "../chain/palletAccount.js";
import { asRao } from "../types/brands.js";
import type { Coldkey, Rao, UsdCents } from "../types/brands.js";
import type { StakeEventKind } from "../types/chain.js";
import type { CostBasisEvent } from "./costBasis.js";

/**
 * Maps one block's silver rows onto {@link CostBasisEvent}s
 * (tao-analytics-plan.md §7.3, Phase 4.2). Pure: the pipeline reads silver
 * and prices, this decides what each row means for cost basis.
 *
 * Rows are grouped by where they were emitted (one extrinsic, or the block's
 * initialization/finalization), and within a group:
 *
 * 1. **Stake events take their free-balance leg.** Every staking era pairs a
 *    stake event with a move of the coldkey's free balance in the same
 *    extrinsic (Phase 4.0 finding 2): a `Withdraw`/`Deposit` up to spec ~411,
 *    a `Transfer` to/from a subnet pallet account after. The leg becomes a
 *    `stake`/`unstake` instead of a sale/purchase. `StakeAdded` withdraws the
 *    stake plus its fee (the fee is a `dispose`); `StakeRemoved` deposits the
 *    TAO returned. Pre-dTAO stake events name no coldkey, so the leg's
 *    account is the coldkey (finding 3).
 * 2. **A `StakeRemoved` and a `StakeAdded` with no leg are a move.** That's
 *    how `StakeMoved`/`StakeTransferred`/`StakeSwapped` appear (each with a
 *    Removed + Added pair beside it), and the pair carries both ends, so the
 *    marker events themselves are not needed.
 * 3. **Everything else nets per coldkey.** Fees in later runtimes are a
 *    `Withdraw` followed by a partial refund `Deposit` to the same account;
 *    netting them is one disposal of the real fee, not a sale and a fresh
 *    purchase at today's price. Positive net in an extrinsic is an
 *    `acquire`; outside extrinsics (block initialization: emission
 *    deposits, finding 4) it's an `emission`. Transfers stay gross (they
 *    move TAO between two holders), except that TAO paid out by a pallet
 *    account is an `emission`.
 *
 * Stake is bucketed per subnet (`stakeKey` = netuid, `"0"` before dTAO, when
 * all stake was root stake), not per hotkey: hotkey swaps and moves inside a
 * subnet then cost nothing, and alpha shares are only comparable within one
 * subnet. Alpha is passed only off the root subnet, where it differs from TAO.
 */

export type EventPhaseName = "ApplyExtrinsic" | "Initialization" | "Finalization";

interface RowBase {
  eventIndex: number;
  extrinsicIndex: number | null;
  phase: EventPhaseName | null;
}

export type ChainCostBasisRow =
  | (RowBase & { source: "transfer"; from: Coldkey; to: Coldkey; amount: Rao })
  | (RowBase & { source: "balance"; kind: "deposit" | "withdraw"; coldkey: Coldkey; amount: Rao })
  | (RowBase & {
      source: "stake";
      kind: StakeEventKind;
      coldkey: Coldkey | null;
      netuid: number | null;
      amount: Rao;
      alpha: bigint | null;
      fee: Rao | null;
      /** Move markers only (StakeMoved etc.): where the stake went. */
      destColdkey?: Coldkey | null;
      destNetuid?: number | null;
    });

export interface BlockMappingStats {
  /** Stake events paired with a free-balance leg. */
  stakesMatched: number;
  /** Removed + Added pairs read as a stake move. */
  moves: number;
  /** `StakeAdded`/`StakeRemoved` left with neither a leg nor a partner (skipped). */
  stakesUnmatched: number;
}

export function emptyMappingStats(): BlockMappingStats {
  return { stakesMatched: 0, moves: 0, stakesUnmatched: 0 };
}

type StakeRow = Extract<ChainCostBasisRow, { source: "stake" }>;
type LegRow = Exclude<ChainCostBasisRow, StakeRow>;

function isPallet(coldkey: Coldkey, cache: Map<string, boolean>): boolean {
  let hit = cache.get(coldkey);
  if (hit === undefined) {
    hit = palletIdOf(coldkey) !== null;
    cache.set(coldkey, hit);
  }
  return hit;
}

function stakeKeyOf(row: StakeRow): string {
  return String(row.netuid ?? 0);
}

function alphaOf(row: StakeRow): bigint | undefined {
  return row.alpha !== null && row.netuid !== null && row.netuid !== 0 ? row.alpha : undefined;
}

function groupKey(row: ChainCostBasisRow): string {
  return row.extrinsicIndex !== null ? `x${row.extrinsicIndex}` : (row.phase ?? "none");
}

/**
 * Finds the free-balance leg of a stake event: a withdraw/deposit by the
 * coldkey, or a transfer between the coldkey and a pallet account, whose
 * amount is one of `amounts`. With no coldkey (pre-dTAO), any account's leg
 * qualifies and names the coldkey.
 *
 * `slack` is for stake events that carry no fee field while the leg still
 * includes a fee (the 5-field dTAO `StakeAdded`: a `Withdraw` 50,000 rao
 * larger than the stake). Failing an exact match, the coldkey's own leg
 * closest to the amount, within the slack (above it going out, below it
 * coming in), is taken.
 */
function findLeg(
  legs: LegRow[],
  used: Set<LegRow>,
  direction: "out" | "in",
  coldkey: Coldkey | null,
  amounts: bigint[],
  slack: bigint,
  palletCache: Map<string, boolean>,
): { leg: LegRow; coldkey: Coldkey } | null {
  const holderOf = (leg: LegRow): Coldkey | null => {
    if (leg.source === "balance") {
      if (leg.kind !== (direction === "out" ? "withdraw" : "deposit")) return null;
      return coldkey !== null && leg.coldkey !== coldkey ? null : leg.coldkey;
    }
    const holder = direction === "out" ? leg.from : leg.to;
    const counterparty = direction === "out" ? leg.to : leg.from;
    if (coldkey !== null && holder !== coldkey) return null;
    return isPallet(counterparty, palletCache) ? holder : null;
  };

  for (const amount of amounts) {
    for (const leg of legs) {
      if (used.has(leg) || leg.amount !== amount) continue;
      const holder = holderOf(leg);
      if (holder !== null) return { leg, coldkey: holder };
    }
  }
  if (slack <= 0n || coldkey === null) return null;

  const target = amounts[amounts.length - 1]!;
  let best: { leg: LegRow; coldkey: Coldkey; gap: bigint } | null = null;
  for (const leg of legs) {
    if (used.has(leg)) continue;
    const gap = direction === "out" ? leg.amount - target : target - leg.amount;
    if (gap <= 0n || gap > slack || (best && gap >= best.gap)) continue;
    const holder = holderOf(leg);
    if (holder !== null) best = { leg, coldkey: holder, gap };
  }
  return best && { leg: best.leg, coldkey: best.coldkey };
}

/** Leg slack for a stake event without a fee field: well above the 50,000 rao flat fee of those runtimes. */
const FEELESS_SLACK = 1_000_000n;

/**
 * Maps one block's rows (any order) to cost-basis events in event order.
 * `priceCents` prices every inflow in the block. `stats` is updated in place.
 */
export function blockCostBasisEvents(
  rows: readonly ChainCostBasisRow[],
  priceCents: UsdCents,
  stats: BlockMappingStats = emptyMappingStats(),
  palletCache: Map<string, boolean> = new Map(),
): CostBasisEvent[] {
  const groups = new Map<string, ChainCostBasisRow[]>();
  for (const row of rows) {
    const key = groupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const out: { index: number; event: CostBasisEvent }[] = [];
  const emit = (index: number, event: CostBasisEvent): void => {
    if (event.kind !== "moveStake" && event.amount <= 0n) return;
    out.push({ index, event });
  };

  for (const group of groups.values()) {
    group.sort((a, b) => a.eventIndex - b.eventIndex);
    const legs = group.filter((r): r is LegRow => r.source !== "stake");
    const used = new Set<LegRow>();
    const removedWithoutLeg: StakeRow[] = [];
    const addedWithoutLeg: StakeRow[] = [];

    for (const row of group) {
      if (row.source !== "stake") continue;
      if (row.kind !== "stakeAdded" && row.kind !== "stakeRemoved") continue;
      // Zero-amount events (e.g. the duplicate after each StakeRemoved of an
      // unstake-all, or empty pre-dTAO removals) move nothing.
      if (row.amount === 0n) continue;
      const fee: bigint = row.fee ?? 0n;
      const slack = row.fee === null ? FEELESS_SLACK : 0n;
      if (row.kind === "stakeAdded") {
        let match = findLeg(legs, used, "out", row.coldkey, fee > 0n ? [row.amount + fee, row.amount] : [row.amount], slack, palletCache);
        if (!match && row.coldkey !== null) {
          // Subnet 24 from ~block 9.55M (2026-11-13) keeps about half of what
          // is sent: the coldkey's Transfer into the pool is ~2x stake + fee.
          // The one larger Transfer is the leg; the excess is a disposal
          // below, like a fee.
          const larger = legs.filter(
            (l) =>
              l.source === "transfer" &&
              l.from === row.coldkey &&
              l.amount > row.amount + fee &&
              !used.has(l) &&
              isPallet(l.to, palletCache),
          );
          if (larger.length === 1) match = { leg: larger[0]!, coldkey: row.coldkey };
        }
        if (!match) {
          addedWithoutLeg.push(row);
          continue;
        }
        used.add(match.leg);
        stats.stakesMatched++;
        const alpha = alphaOf(row);
        emit(row.eventIndex, {
          kind: "stake",
          coldkey: match.coldkey,
          stakeKey: stakeKeyOf(row),
          amount: row.amount,
          ...(alpha !== undefined ? { alpha } : {}),
        });
        if (match.leg.amount > row.amount) {
          emit(row.eventIndex, { kind: "dispose", coldkey: match.coldkey, amount: asRao(match.leg.amount - row.amount) });
        }
      } else {
        const match = findLeg(legs, used, "in", row.coldkey, fee > 0n ? [row.amount, row.amount - fee] : [row.amount], slack, palletCache);
        if (!match) {
          removedWithoutLeg.push(row);
          continue;
        }
        used.add(match.leg);
        stats.stakesMatched++;
        const alpha = alphaOf(row);
        emit(row.eventIndex, {
          kind: "unstake",
          coldkey: match.coldkey,
          stakeKey: stakeKeyOf(row),
          amount: match.leg.amount,
          priceCents,
          ...(alpha !== undefined ? { alpha } : {}),
        });
      }
    }

    // Removed + Added with no free-balance leg: a stake move. One to one
    // (move, swap, transfer), many to one (unstake-all into root: a Removed
    // per subnet, then one Added for the total) or one to many; amounts are
    // split pro rata on the side that has several. Anything else pairs in
    // event order, and what's left over has nothing to attach to.
    const emitMove = (
      from: StakeRow,
      amount: bigint,
      alpha: bigint | undefined,
      to: StakeRow,
      toAmount: bigint,
      toAlpha: bigint | undefined,
    ): void => {
      if (from.coldkey === null || to.coldkey === null) {
        stats.stakesUnmatched++;
        return;
      }
      stats.moves++;
      emit(from.eventIndex, {
        kind: "moveStake",
        coldkey: from.coldkey,
        stakeKey: stakeKeyOf(from),
        amount: asRao(amount),
        ...(alpha !== undefined ? { alpha } : {}),
        toColdkey: to.coldkey,
        toStakeKey: stakeKeyOf(to),
        toAmount: asRao(toAmount),
        ...(toAlpha !== undefined ? { toAlpha } : {}),
      });
    };
    const splits = (total: bigint, weights: bigint[]): bigint[] => {
      const sum = weights.reduce((a, b) => a + b, 0n);
      let left = total;
      return weights.map((w, i) => {
        const part = i === weights.length - 1 ? left : sum > 0n ? (total * w) / sum : 0n;
        left -= part;
        return part;
      });
    };
    // Transaction fee paid from stake (from ~block 8.1M): a StakeRemoved of
    // exactly the fee, with no free-balance leg of its own, and a Deposit of
    // the same amount to someone else (the block author). It's an unstake
    // whose TAO is spent at once, so `unstake` then `dispose`; the author's
    // deposit stays a leftover leg and becomes their acquisition below.
    const feeDeposits = new Set<LegRow>();
    const removed = removedWithoutLeg.filter((row) => {
      if (row.coldkey === null) return true;
      // From spec 413 (~block 8.28M) the fee leaves the subnet pool as a
      // Transfer to the author instead of a Deposit, and from ~8.9M also as
      // a Withdraw from the pool account.
      const deposit = legs.find(
        (l) =>
          l.amount === row.amount &&
          !used.has(l) &&
          !feeDeposits.has(l) &&
          (l.source === "balance"
            ? l.kind === "deposit"
              ? l.coldkey !== row.coldkey
              : isPallet(l.coldkey, palletCache)
            : l.to !== row.coldkey && isPallet(l.from, palletCache)),
      );
      if (!deposit) return true;
      feeDeposits.add(deposit);
      stats.stakesMatched++;
      const alpha = alphaOf(row);
      emit(row.eventIndex, {
        kind: "unstake",
        coldkey: row.coldkey,
        stakeKey: stakeKeyOf(row),
        amount: row.amount,
        priceCents,
        ...(alpha !== undefined ? { alpha } : {}),
      });
      emit(row.eventIndex, { kind: "dispose", coldkey: row.coldkey, amount: row.amount });
      return false;
    });
    const added = addedWithoutLeg;
    if (removed.length > 1 && added.length === 1) {
      const to = added[0]!;
      const weights = removed.map((r) => BigInt(r.amount));
      const toAmounts = splits(to.amount, weights);
      const toAlpha = alphaOf(to);
      const toAlphas = toAlpha === undefined ? null : splits(toAlpha, weights);
      removed.forEach((from, i) => emitMove(from, from.amount, alphaOf(from), to, toAmounts[i]!, toAlphas?.[i]));
    } else if (removed.length === 1 && added.length > 1) {
      const from = removed[0]!;
      const weights = added.map((a) => BigInt(a.amount));
      const amounts = splits(from.amount, weights);
      const alpha = alphaOf(from);
      const alphas = alpha === undefined ? null : splits(alpha, weights);
      added.forEach((to, i) => emitMove(from, amounts[i]!, alphas?.[i], to, to.amount, alphaOf(to)));
    } else {
      const pairs = Math.min(removed.length, added.length);
      for (let i = 0; i < pairs; i++) {
        const from = removed[i]!;
        const to = added[i]!;
        emitMove(from, from.amount, alphaOf(from), to, to.amount, alphaOf(to));
      }
      // Some moves log no StakeAdded, only the Removed and the marker
      // (e.g. "stakeRemoved, stakeMoved"); the marker names the destination.
      const markers = group.filter(
        (r): r is StakeRow => r.source === "stake" && r.kind !== "stakeAdded" && r.kind !== "stakeRemoved" && r.amount > 0n,
      );
      let unpaired = removed.length + added.length - 2 * pairs;
      for (const from of removed.slice(pairs)) {
        const marker = markers.find((m) => m.coldkey === from.coldkey);
        if (!marker) continue;
        markers.splice(markers.indexOf(marker), 1);
        const to: StakeRow = {
          ...marker,
          kind: "stakeAdded",
          coldkey: marker.destColdkey ?? marker.coldkey,
          netuid: marker.destNetuid ?? marker.netuid,
          alpha: null,
        };
        emitMove(from, from.amount, alphaOf(from), to, marker.amount, undefined);
        unpaired--;
      }
      stats.stakesUnmatched += unpaired;
    }

    const inExtrinsic = group[0]!.extrinsicIndex !== null;
    const net = new Map<Coldkey, { index: number; delta: bigint }>();
    for (const leg of legs) {
      if (used.has(leg)) continue;
      if (leg.source === "transfer") {
        emit(leg.eventIndex, { kind: "dispose", coldkey: leg.from, amount: leg.amount });
        emit(leg.eventIndex, {
          kind: isPallet(leg.from, palletCache) ? "emission" : "acquire",
          coldkey: leg.to,
          amount: leg.amount,
          priceCents,
        });
        continue;
      }
      const entry = net.get(leg.coldkey) ?? { index: leg.eventIndex, delta: 0n };
      entry.delta += leg.kind === "deposit" ? leg.amount : -leg.amount;
      net.set(leg.coldkey, entry);
    }
    for (const [coldkey, { index, delta }] of net) {
      if (delta < 0n) emit(index, { kind: "dispose", coldkey, amount: asRao(-delta) });
      else if (delta > 0n) emit(index, { kind: inExtrinsic ? "acquire" : "emission", coldkey, amount: asRao(delta), priceCents });
    }
  }

  out.sort((a, b) => a.index - b.index);
  return out.map((o) => o.event);
}

import { asColdkey, asHotkey, asRao } from "../types/brands.js";
import type { BalanceEvent, StakeEvent } from "../types/chain.js";
import type { BlockNumber } from "../types/brands.js";

/**
 * An already-SCALE-decoded event, expressed as plain data — no `@polkadot/*`
 * type leaks past this boundary (tao-analytics-plan.md §3 dependency rule).
 * The pipeline package owns turning raw bronze hex + metadata into this shape
 * (impure: needs a `TypeRegistry`); this module owns turning *that* into a
 * typed domain object (pure, tao-analytics-plan.md §5 Tier 1: "Event -> row
 * normalization").
 */
export interface DecodedEvent {
  section: string;
  method: string;
  /** Field values in declaration order, already unwrapped to plain JS —
   * addresses as SS58 strings, amounts as `bigint`. */
  data: readonly unknown[];
}

/**
 * Normalizes a decoded `pallet_balances` event into a {@link BalanceEvent}.
 * Returns null for every event this pipeline doesn't fold into balances yet
 * (any non-`balances` section, and `balances` methods other than the four
 * listed below — e.g. `Reserved`/`Unreserved`/`Slashed` are not part of the
 * Phase 2.1/2.2 tracer bullet).
 *
 * `DustLost` normalizes to a `withdraw`, not a distinct `BalanceEvent` kind.
 * Found for real (2026-09-11, reconciling blocks 1-10,000 against live chain
 * data): the runtime reaps an account once a mutation drops its free balance
 * below the existential deposit, emitting `DustLost { account, amount }` for
 * the exact remaining balance it sweeps — same `(who, amount)` shape as
 * `Withdraw`, and debiting that amount is exactly what reaping does to the
 * fold's own balance map. Without this, an account that gets reaped keeps a
 * phantom leftover balance in the fold forever (confirmed against a real
 * account: baseline 9,999,712 rao, a 143-rao fee withdraw, a 9,999,568-rao
 * transfer out, and a `DustLost` of the exact 1-rao remainder — the fold
 * without `DustLost` reconstructs balance 1; the real on-chain balance is 0).
 */
export function normalizeBalanceEvent(
  evt: DecodedEvent,
  blockNumber: BlockNumber,
  eventIndex: number,
): BalanceEvent | null {
  if (evt.section !== "balances") return null;

  switch (evt.method) {
    case "Transfer": {
      const [from, to, amount] = evt.data as [string, string, bigint];
      return {
        kind: "transfer",
        blockNumber,
        eventIndex,
        from: asColdkey(from),
        to: asColdkey(to),
        amount: asRao(amount),
      };
    }
    case "Deposit": {
      const [coldkey, amount] = evt.data as [string, bigint];
      return { kind: "deposit", blockNumber, eventIndex, coldkey: asColdkey(coldkey), amount: asRao(amount) };
    }
    case "Withdraw":
    case "DustLost": {
      const [coldkey, amount] = evt.data as [string, bigint];
      return { kind: "withdraw", blockNumber, eventIndex, coldkey: asColdkey(coldkey), amount: asRao(amount) };
    }
    default:
      return null;
  }
}

const STAKE_KINDS: Record<string, StakeEvent["kind"]> = {
  StakeAdded: "stakeAdded",
  StakeRemoved: "stakeRemoved",
  StakeMoved: "stakeMoved",
  StakeTransferred: "stakeTransferred",
  StakeSwapped: "stakeSwapped",
  StakeAndHotkeyTransferred: "stakeAndHotkeyTransferred",
};

function netuid(v: unknown): number {
  return Number(v as bigint | number);
}

/**
 * Normalizes a decoded `SubtensorModule` stake event into a
 * {@link StakeEvent}, for every shape the chain has used (see that type's doc
 * comment). Field layouts come from the runtime metadata in bronze, specs
 * 101-497 (Phase 4.0).
 *
 * Returns null for non-stake methods. A stake method with a field count
 * this doesn't know **throws**: until 2026-11-29 the dTAO-era 6-field shape
 * was dropped silently here, and silver had no stake data for 4.2M blocks
 * without anyone noticing. A throw makes the silver build skip and log the
 * block (`skippedBlocksLog.ts`).
 */
export function normalizeStakeEvent(
  evt: DecodedEvent,
  blockNumber: BlockNumber,
  eventIndex: number,
): StakeEvent | null {
  if (evt.section !== "subtensormodule") return null;
  const kind = STAKE_KINDS[evt.method];
  if (!kind) return null;

  const d = evt.data;
  const base = {
    kind,
    blockNumber,
    eventIndex,
    alpha: null,
    fee: null,
    destColdkey: null,
    destHotkey: null,
    destNetuid: null,
  };
  const fail = (): never => {
    throw new Error(`Unknown ${evt.method} shape: ${d.length} fields (block ${blockNumber}, event ${eventIndex})`);
  };

  switch (evt.method) {
    case "StakeAdded":
    case "StakeRemoved":
      if (d.length === 2) {
        return { ...base, coldkey: null, hotkey: asHotkey(d[0] as string), netuid: null, amount: asRao(d[1] as bigint) };
      }
      if (d.length === 5 || d.length === 6) {
        return {
          ...base,
          coldkey: asColdkey(d[0] as string),
          hotkey: asHotkey(d[1] as string),
          amount: asRao(d[2] as bigint),
          alpha: d[3] as bigint,
          netuid: netuid(d[4]),
          fee: d.length === 6 ? asRao(d[5] as bigint) : null,
        };
      }
      return fail();
    case "StakeMoved":
      if (d.length !== 6) return fail();
      return {
        ...base,
        coldkey: asColdkey(d[0] as string),
        hotkey: asHotkey(d[1] as string),
        netuid: netuid(d[2]),
        destHotkey: asHotkey(d[3] as string),
        destNetuid: netuid(d[4]),
        amount: asRao(d[5] as bigint),
      };
    case "StakeTransferred":
      if (d.length !== 6) return fail();
      return {
        ...base,
        coldkey: asColdkey(d[0] as string),
        destColdkey: asColdkey(d[1] as string),
        hotkey: asHotkey(d[2] as string),
        netuid: netuid(d[3]),
        destNetuid: netuid(d[4]),
        amount: asRao(d[5] as bigint),
      };
    case "StakeSwapped":
      if (d.length !== 5) return fail();
      return {
        ...base,
        coldkey: asColdkey(d[0] as string),
        hotkey: asHotkey(d[1] as string),
        netuid: netuid(d[2]),
        destNetuid: netuid(d[3]),
        amount: asRao(d[4] as bigint),
      };
    case "StakeAndHotkeyTransferred":
      if (d.length !== 7) return fail();
      return {
        ...base,
        coldkey: asColdkey(d[0] as string),
        destColdkey: asColdkey(d[1] as string),
        hotkey: asHotkey(d[2] as string),
        destHotkey: asHotkey(d[3] as string),
        netuid: netuid(d[4]),
        destNetuid: netuid(d[5]),
        amount: asRao(d[6] as bigint),
      };
    default:
      return null;
  }
}

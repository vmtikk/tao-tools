import { asRao } from "../types/brands.js";
import type { Coldkey, Rao, UsdCents } from "../types/brands.js";

/**
 * Estimated cost basis per coldkey (tao-analytics-plan.md §7.3, Phase 4.1).
 * Account-level approximation: Bittensor is account-based, so there is no
 * coin-level basis to track. Label it "estimated cost basis", never MVRV.
 *
 * Cost is kept as an exact integer: `cost = Σ amount_rao × price_cents_per_tao`,
 * in "cent·rao". The average basis in cents per TAO is then `cost / amount_rao`,
 * an integer ratio with no float anywhere (§3).
 *
 * The decisions this encodes (§7.3 "Decisions", 2026-11-29):
 * - supply is liquid + staked principal (`supplyInProfit`);
 * - staking doesn't sell: principal carries its share of the basis into a
 *   stake bucket and gets it back on unstake (`stake`/`unstake`);
 * - TAO returned beyond the principal is a reward and enters at the
 *   {@link EmissionBasisRule}, as do `emission` events;
 * - genesis balances are `acquire`d at the first available price. That's
 *   the caller's job, since it picks the price.
 *
 * The events are chain-agnostic on purpose: the pipeline decides which silver
 * rows become which kind (a transfer in is an `acquire`, a fee is a
 * `dispose`, and so on).
 */

/** Basis of newly emitted TAO and of staking rewards. `market` = the day's price. */
export type EmissionBasisRule = "market" | "zero";

/** A fraction of a stake position, e.g. alpha unstaked ÷ alpha held (dTAO era). */
export interface StakeShare {
  numerator: bigint;
  denominator: bigint;
}

export type CostBasisEvent =
  /** TAO received from another holder, or a genesis balance. Cost = amount × price. */
  | { kind: "acquire"; coldkey: Coldkey; amount: Rao; priceCents: UsdCents }
  /** Newly emitted TAO landing in free balance. Cost per {@link EmissionBasisRule}. */
  | { kind: "emission"; coldkey: Coldkey; amount: Rao; priceCents: UsdCents }
  /** TAO leaving the holder (sent, fees, dust reaped). The average basis is unchanged. */
  | { kind: "dispose"; coldkey: Coldkey; amount: Rao }
  /** Liquid TAO moved into stake under `stakeKey` (e.g. `hotkey|netuid`), carrying its basis. */
  | { kind: "stake"; coldkey: Coldkey; stakeKey: string; amount: Rao }
  /**
   * TAO returned from stake. Without `share`, the return is matched against
   * principal first and any excess is a reward. With `share`, that fraction of
   * the position comes back with its cost, whatever TAO amount it fetched.
   * Fewer TAO back = the same cost on fewer TAO = a higher basis.
   */
  | {
      kind: "unstake";
      coldkey: Coldkey;
      stakeKey: string;
      amount: Rao;
      priceCents: UsdCents;
      share?: StakeShare;
    };

export interface StakePosition {
  /** TAO staked, as tracked from stake/unstake events. Rewards accrued in stake are not in here. */
  readonly principal: Rao;
  /** Cent·rao of cost carried by the principal. */
  readonly cost: bigint;
}

export interface CostBasisPosition {
  /** Free balance. Matches the balance fold, so it can go negative. */
  readonly liquid: Rao;
  /** Cent·rao of cost carried by the liquid balance. Zero whenever `liquid <= 0`. */
  readonly liquidCost: bigint;
  readonly stakes: ReadonlyMap<string, StakePosition>;
}

export type CostBasisState = ReadonlyMap<Coldkey, CostBasisPosition>;

const EMPTY: CostBasisPosition = { liquid: asRao(0n), liquidCost: 0n, stakes: new Map() };

function max0(v: bigint): bigint {
  return v > 0n ? v : 0n;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Cost of `part` out of `whole`, rounded down. Never more than `cost`. */
function proRata(cost: bigint, part: bigint, whole: bigint): bigint {
  if (whole <= 0n || part <= 0n) return 0n;
  if (part >= whole) return cost;
  return (cost * part) / whole;
}

/**
 * Adds `amount` of liquid TAO that cost `cost` cent·rao in total. When the
 * balance is negative, only the part that lifts it above zero carries cost
 * (pro rata), because a debt has no basis.
 */
function addLiquid(position: CostBasisPosition, amount: bigint, cost: bigint): CostBasisPosition {
  const liquid = position.liquid + amount;
  const costed = min(amount, max0(liquid));
  return { ...position, liquid: asRao(liquid), liquidCost: position.liquidCost + proRata(cost, costed, amount) };
}

/**
 * Removes `amount` of liquid TAO at the average basis. Returns the cost that
 * left with it. A balance driven to or below zero keeps no cost.
 */
function removeLiquid(position: CostBasisPosition, amount: bigint): [CostBasisPosition, bigint] {
  const removedCost = proRata(position.liquidCost, amount, position.liquid);
  const liquid = position.liquid - amount;
  return [
    { ...position, liquid: asRao(liquid), liquidCost: liquid > 0n ? position.liquidCost - removedCost : 0n },
    removedCost,
  ];
}

function rewardPrice(rule: EmissionBasisRule, priceCents: UsdCents): bigint {
  return rule === "market" ? BigInt(priceCents) : 0n;
}

/** Applies one event to one coldkey's position, returning a new position. */
export function applyCostBasisEvent(
  position: CostBasisPosition,
  event: CostBasisEvent,
  rule: EmissionBasisRule,
): CostBasisPosition {
  switch (event.kind) {
    case "acquire":
      return addLiquid(position, event.amount, event.amount * BigInt(event.priceCents));
    case "emission":
      return addLiquid(position, event.amount, event.amount * rewardPrice(rule, event.priceCents));
    case "dispose":
      return removeLiquid(position, event.amount)[0];
    case "stake": {
      const [next, movedCost] = removeLiquid(position, event.amount);
      const existing = position.stakes.get(event.stakeKey) ?? { principal: asRao(0n), cost: 0n };
      const stakes = new Map(position.stakes);
      stakes.set(event.stakeKey, {
        principal: asRao(existing.principal + event.amount),
        cost: existing.cost + movedCost,
      });
      return { ...next, stakes };
    }
    case "unstake": {
      const existing = position.stakes.get(event.stakeKey) ?? { principal: asRao(0n), cost: 0n };
      const amount: bigint = event.amount;
      let principalOut: bigint;
      let costOut: bigint;
      if (event.share) {
        const { numerator, denominator } = event.share;
        if (denominator <= 0n || numerator < 0n) {
          throw new RangeError(`Stake share must be non-negative over a positive denominator, got ${numerator}/${denominator}`);
        }
        const clamped = min(numerator, denominator);
        principalOut = (existing.principal * clamped) / denominator;
        costOut = proRata(existing.cost, clamped, denominator);
      } else {
        principalOut = min(amount, existing.principal);
        costOut = proRata(existing.cost, principalOut, existing.principal);
      }

      const stakes = new Map(position.stakes);
      const principalLeft = existing.principal - principalOut;
      if (principalLeft > 0n) {
        stakes.set(event.stakeKey, { principal: asRao(principalLeft), cost: existing.cost - costOut });
      } else {
        stakes.delete(event.stakeKey);
      }

      // The returned TAO carries the principal's cost. Anything beyond the
      // principal is a reward, at the emission rule. Getting back less than
      // the principal keeps the whole cost on fewer TAO.
      const reward = max0(amount - principalOut);
      return addLiquid({ ...position, stakes }, amount, costOut + reward * rewardPrice(rule, event.priceCents));
    }
  }
}

/**
 * Folds events (already in chain order) into per-coldkey positions. Pure from
 * the outside: `initial` is never mutated. Internally a single Map is updated
 * in place, since copying the whole state per event would be quadratic.
 */
export function foldCostBasis(
  events: Iterable<CostBasisEvent>,
  rule: EmissionBasisRule,
  initial: CostBasisState = new Map(),
): CostBasisState {
  const state = new Map(initial);
  for (const event of events) {
    state.set(event.coldkey, applyCostBasisEvent(state.get(event.coldkey) ?? EMPTY, event, rule));
  }
  return state;
}

/** TAO a position holds for supply purposes: positive liquid balance plus staked principal. */
export function holding(position: CostBasisPosition): bigint {
  let total = max0(position.liquid);
  for (const s of position.stakes.values()) total += s.principal;
  return total;
}

function totalCost(position: CostBasisPosition): bigint {
  let cost = position.liquid > 0n ? position.liquidCost : 0n;
  for (const s of position.stakes.values()) cost += s.cost;
  return cost;
}

/** Average basis in US cents per TAO, rounded down. 0 for an empty position. */
export function averageBasisCents(position: CostBasisPosition): bigint {
  const amount = holding(position);
  return amount > 0n ? totalCost(position) / amount : 0n;
}

/**
 * Supply in profit at `spotCents`: TAO held by coldkeys whose average basis
 * is strictly below spot, out of all TAO held. A basis exactly at spot is
 * not in profit. `exclude` drops coldkeys (e.g. pallet-derived accounts)
 * from both sides.
 */
export function supplyInProfit(
  state: CostBasisState,
  spotCents: UsdCents,
  exclude: (coldkey: Coldkey) => boolean = () => false,
): { inProfit: Rao; total: Rao } {
  const spot = BigInt(spotCents);
  let inProfit = 0n;
  let total = 0n;
  for (const [coldkey, position] of state) {
    if (exclude(coldkey)) continue;
    const amount = holding(position);
    if (amount <= 0n) continue;
    total += amount;
    if (totalCost(position) < amount * spot) inProfit += amount;
  }
  return { inProfit: asRao(inProfit), total: asRao(total) };
}

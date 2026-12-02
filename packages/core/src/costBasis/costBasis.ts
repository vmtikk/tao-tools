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

export type CostBasisEvent =
  /** TAO received from another holder, or a genesis balance. Cost = amount × price. */
  | { kind: "acquire"; coldkey: Coldkey; amount: Rao; priceCents: UsdCents }
  /** Newly emitted TAO landing in free balance. Cost per {@link EmissionBasisRule}. */
  | { kind: "emission"; coldkey: Coldkey; amount: Rao; priceCents: UsdCents }
  /** TAO leaving the holder (sent, fees, dust reaped). The average basis is unchanged. */
  | { kind: "dispose"; coldkey: Coldkey; amount: Rao }
  /**
   * Liquid TAO moved into stake under `stakeKey` (e.g. the netuid), carrying
   * its basis. `alpha` is the subnet alpha the stake bought (dTAO era), which
   * later unstakes measure their share of the position against.
   */
  | { kind: "stake"; coldkey: Coldkey; stakeKey: string; amount: Rao; alpha?: bigint }
  /**
   * TAO returned from stake. With `alpha`, and alpha tracked on the position,
   * the share alpha-out ÷ alpha-held (clamped to 1) of the position comes
   * back with its cost, whatever TAO amount it fetched: fewer TAO back = the
   * same cost on fewer TAO = a higher basis. Otherwise the return is matched
   * against principal first. Either way, TAO beyond the principal returned
   * is a reward.
   */
  | { kind: "unstake"; coldkey: Coldkey; stakeKey: string; amount: Rao; priceCents: UsdCents; alpha?: bigint }
  /**
   * Stake moved between positions without passing through free balance (a
   * subnet swap, a hotkey move, or a transfer to another coldkey). The part
   * of the source position that leaves (measured like an unstake) carries its
   * cost to the destination. `toAmount` is the TAO that arrived; if it is
   * less than the principal that left, the cost sits on fewer TAO.
   */
  | {
      kind: "moveStake";
      coldkey: Coldkey;
      stakeKey: string;
      amount: Rao;
      alpha?: bigint;
      toColdkey: Coldkey;
      toStakeKey: string;
      toAmount: Rao;
      toAlpha?: bigint;
    };

export interface StakePosition {
  /** TAO staked, as tracked from stake/unstake events. Rewards accrued in stake are not in here. */
  readonly principal: Rao;
  /** Cent·rao of cost carried by the principal. */
  readonly cost: bigint;
  /** Alpha bought by the tracked stakes (dTAO era), net of what unstakes took out. 0 if unknown. */
  readonly alpha: bigint;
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

const NO_STAKE: StakePosition = { principal: asRao(0n), cost: 0n, alpha: 0n };

/**
 * Takes the part of a stake position that `amount` TAO / `alpha` alpha
 * leaving it represents. Returns the updated position plus the principal and
 * cost that left.
 */
function takeStake(
  position: CostBasisPosition,
  stakeKey: string,
  amount: bigint,
  alpha: bigint | undefined,
): [CostBasisPosition, bigint, bigint] {
  if (alpha !== undefined && alpha < 0n) throw new RangeError(`Unstaked alpha must be non-negative, got ${alpha}`);
  const existing = position.stakes.get(stakeKey) ?? NO_STAKE;
  let principalOut: bigint;
  let costOut: bigint;
  let alphaOut = 0n;
  if (alpha !== undefined && existing.alpha > 0n) {
    alphaOut = min(alpha, existing.alpha);
    principalOut = (existing.principal * alphaOut) / existing.alpha;
    costOut = proRata(existing.cost, alphaOut, existing.alpha);
  } else {
    principalOut = min(amount, existing.principal);
    costOut = proRata(existing.cost, principalOut, existing.principal);
  }
  if (principalOut === 0n && alphaOut === 0n) return [position, 0n, 0n];

  const stakes = new Map(position.stakes);
  const principalLeft = existing.principal - principalOut;
  if (principalLeft > 0n) {
    stakes.set(stakeKey, {
      principal: asRao(principalLeft),
      cost: existing.cost - costOut,
      alpha: existing.alpha - alphaOut,
    });
  } else {
    stakes.delete(stakeKey);
  }
  return [{ ...position, stakes }, principalOut, costOut];
}

function putStake(
  position: CostBasisPosition,
  stakeKey: string,
  principal: bigint,
  cost: bigint,
  alpha: bigint,
): CostBasisPosition {
  if (principal <= 0n) return position;
  const existing = position.stakes.get(stakeKey) ?? NO_STAKE;
  const stakes = new Map(position.stakes);
  stakes.set(stakeKey, {
    principal: asRao(existing.principal + principal),
    cost: existing.cost + cost,
    alpha: existing.alpha + alpha,
  });
  return { ...position, stakes };
}

type MoveStakeEvent = Extract<CostBasisEvent, { kind: "moveStake" }>;

/**
 * Credits the destination of a stake move. Rewards that had accrued in the
 * source stay untracked, as they were there: only the principal that left
 * (or less, if fewer TAO arrived) moves, with all of its cost.
 */
function arriveStake(position: CostBasisPosition, event: MoveStakeEvent, principalOut: bigint, costOut: bigint): CostBasisPosition {
  return putStake(position, event.toStakeKey, min(principalOut, event.toAmount), costOut, event.toAlpha ?? 0n);
}

/**
 * Applies one event to one coldkey's position, returning a new position.
 * A `moveStake` to another coldkey only takes from this position here; use
 * {@link foldCostBasis} or {@link applyCostBasisEventTo}, which also credit
 * the destination.
 */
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
      return putStake(next, event.stakeKey, event.amount, movedCost, event.alpha ?? 0n);
    }
    case "unstake": {
      const [next, principalOut, costOut] = takeStake(position, event.stakeKey, event.amount, event.alpha);
      // The returned TAO carries the principal's cost. Anything beyond the
      // principal is a reward, at the emission rule. Getting back less than
      // the principal keeps the whole cost on fewer TAO.
      const reward = max0(event.amount - principalOut);
      return addLiquid(next, event.amount, costOut + reward * rewardPrice(rule, event.priceCents));
    }
    case "moveStake": {
      const [next, principalOut, costOut] = takeStake(position, event.stakeKey, event.amount, event.alpha);
      return event.toColdkey === event.coldkey ? arriveStake(next, event, principalOut, costOut) : next;
    }
  }
}

/**
 * Applies one event to a mutable state map, in place: the streaming form of
 * {@link foldCostBasis}, for callers that can't hold every event in memory.
 */
export function applyCostBasisEventTo(
  state: Map<Coldkey, CostBasisPosition>,
  event: CostBasisEvent,
  rule: EmissionBasisRule,
): void {
  const position = state.get(event.coldkey) ?? EMPTY;
  if (event.kind === "moveStake" && event.toColdkey !== event.coldkey) {
    const [next, principalOut, costOut] = takeStake(position, event.stakeKey, event.amount, event.alpha);
    state.set(event.coldkey, next);
    state.set(event.toColdkey, arriveStake(state.get(event.toColdkey) ?? EMPTY, event, principalOut, costOut));
    return;
  }
  state.set(event.coldkey, applyCostBasisEvent(position, event, rule));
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
  for (const event of events) applyCostBasisEventTo(state, event, rule);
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

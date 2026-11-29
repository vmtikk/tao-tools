import type { BlockNumber, Coldkey, Hotkey, Rao } from "./brands.js";

/**
 * A decoded `pallet_balances::Event::Transfer`. tao-analytics-plan.md §2 lists
 * `transfers.parquet` as its own silver file — this is the row shape.
 */
export interface TransferEvent {
  kind: "transfer";
  blockNumber: BlockNumber;
  eventIndex: number;
  from: Coldkey;
  to: Coldkey;
  amount: Rao;
}

/** A decoded `pallet_balances::Event::Deposit` — credits a free balance
 * (block reward emission, fee payout, etc.) with no matching debit elsewhere. */
export interface DepositEvent {
  kind: "deposit";
  blockNumber: BlockNumber;
  eventIndex: number;
  coldkey: Coldkey;
  amount: Rao;
}

/** A decoded `pallet_balances::Event::Withdraw` — debits a free balance
 * (transaction fee, stake lock, etc.) with no matching credit elsewhere. */
export interface WithdrawEvent {
  kind: "withdraw";
  blockNumber: BlockNumber;
  eventIndex: number;
  coldkey: Coldkey;
  amount: Rao;
}

/**
 * Every event kind the balance-reconstruction fold (§7.1, §5 Tier 1) knows
 * how to apply. Deliberately just the three `pallet_balances` primitives for
 * the Phase 2.1/2.2 tracer bullet — subtensor-specific stake events are not
 * decoded yet (see reconstruct.ts's doc comment for what that means for
 * reconciliation).
 */
export type BalanceEvent = TransferEvent | DepositEvent | WithdrawEvent;

export type StakeEventKind =
  | "stakeAdded"
  | "stakeRemoved"
  | "stakeMoved"
  | "stakeTransferred"
  | "stakeSwapped"
  | "stakeAndHotkeyTransferred";

/**
 * A decoded `SubtensorModule` stake event, in one shape across every runtime
 * era (tao-analytics-plan.md Phase 4.0):
 *
 * - **Pre-dTAO** (specs 101-219): `StakeAdded`/`StakeRemoved(hotkey, amount)`.
 *   The event names no coldkey, so `coldkey` is null. The coldkey is the one
 *   whose `Balances.Withdraw`/`Deposit` sits in the same extrinsic for the
 *   same amount, and the pipeline pairs them using the extrinsic index. A
 *   hotkey is not a coldkey (§3), so this type never guesses.
 * - **dTAO** (spec 233+): `StakeAdded`/`StakeRemoved(coldkey, hotkey, tao,
 *   alpha, netuid[, fee])`, plus `StakeMoved`, `StakeTransferred`,
 *   `StakeSwapped` and (spec 437+) `StakeAndHotkeyTransferred`. On real
 *   chain data, each of those four comes with a `StakeRemoved` + `StakeAdded`
 *   pair in the same extrinsic, so it summarises a move rather than being an
 *   extra flow of its own.
 *
 * `amount` is always the TAO side. `netuid`/`dest*` are the origin and
 * destination of moves; null where the event has no such field.
 */
export interface StakeEvent {
  kind: StakeEventKind;
  blockNumber: BlockNumber;
  eventIndex: number;
  coldkey: Coldkey | null;
  hotkey: Hotkey;
  netuid: number | null;
  amount: Rao;
  /** Alpha (subnet token) amount, dTAO `StakeAdded`/`StakeRemoved` only. Not rao: a different token. */
  alpha: bigint | null;
  fee: Rao | null;
  destColdkey: Coldkey | null;
  destHotkey: Hotkey | null;
  destNetuid: number | null;
}

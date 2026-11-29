import { describe, expect, it } from "vitest";
import { normalizeBalanceEvent, normalizeStakeEvent } from "../src/events/normalize.js";
import { asBlockNumber, asColdkey, asHotkey, asRao } from "../src/types/brands.js";

const BLOCK = asBlockNumber(42);

describe("normalizeBalanceEvent", () => {
  it("normalizes a Transfer", () => {
    const result = normalizeBalanceEvent(
      { section: "balances", method: "Transfer", data: ["5Alice", "5Bob", 1_000_000_000n] },
      BLOCK,
      0,
    );
    expect(result).toEqual({
      kind: "transfer",
      blockNumber: BLOCK,
      eventIndex: 0,
      from: asColdkey("5Alice"),
      to: asColdkey("5Bob"),
      amount: asRao(1_000_000_000n),
    });
  });

  it("normalizes a Deposit", () => {
    const result = normalizeBalanceEvent(
      { section: "balances", method: "Deposit", data: ["5Alice", 500n] },
      BLOCK,
      1,
    );
    expect(result).toEqual({
      kind: "deposit",
      blockNumber: BLOCK,
      eventIndex: 1,
      coldkey: asColdkey("5Alice"),
      amount: asRao(500n),
    });
  });

  it("normalizes a Withdraw", () => {
    const result = normalizeBalanceEvent(
      { section: "balances", method: "Withdraw", data: ["5Alice", 250n] },
      BLOCK,
      2,
    );
    expect(result).toEqual({
      kind: "withdraw",
      blockNumber: BLOCK,
      eventIndex: 2,
      coldkey: asColdkey("5Alice"),
      amount: asRao(250n),
    });
  });

  it("normalizes a DustLost as a withdraw (the runtime reaping an account below the existential deposit)", () => {
    const result = normalizeBalanceEvent(
      { section: "balances", method: "DustLost", data: ["5Alice", 1n] },
      BLOCK,
      3,
    );
    expect(result).toEqual({
      kind: "withdraw",
      blockNumber: BLOCK,
      eventIndex: 3,
      coldkey: asColdkey("5Alice"),
      amount: asRao(1n),
    });
  });

  it("returns null for a non-balances section", () => {
    expect(normalizeBalanceEvent({ section: "system", method: "ExtrinsicSuccess", data: [] }, BLOCK, 0)).toBeNull();
  });

  it("returns null for an unhandled balances method", () => {
    expect(
      normalizeBalanceEvent({ section: "balances", method: "Reserved", data: ["5Alice", 1n] }, BLOCK, 0),
    ).toBeNull();
  });
});

const NO_DEST = { destColdkey: null, destHotkey: null, destNetuid: null };
const stakeEvt = (method: string, data: unknown[]) => ({ section: "subtensormodule", method, data });

describe("normalizeStakeEvent", () => {
  it("normalizes a pre-dTAO StakeAdded (hotkey, amount): no coldkey, no netuid", () => {
    expect(normalizeStakeEvent(stakeEvt("StakeAdded", ["5Hotkey", 999_999_000n]), BLOCK, 0)).toEqual({
      kind: "stakeAdded",
      blockNumber: BLOCK,
      eventIndex: 0,
      coldkey: null,
      hotkey: asHotkey("5Hotkey"),
      netuid: null,
      amount: asRao(999_999_000n),
      alpha: null,
      fee: null,
      ...NO_DEST,
    });
  });

  it("normalizes a pre-dTAO StakeRemoved (hotkey, amount)", () => {
    expect(normalizeStakeEvent(stakeEvt("StakeRemoved", ["5Hotkey", 11_999_998_100n]), BLOCK, 1)).toMatchObject({
      kind: "stakeRemoved",
      coldkey: null,
      hotkey: asHotkey("5Hotkey"),
      amount: asRao(11_999_998_100n),
    });
  });

  it("normalizes a dTAO StakeAdded (coldkey, hotkey, tao, alpha, netuid, fee)", () => {
    expect(
      normalizeStakeEvent(stakeEvt("StakeAdded", ["5Cold", "5Hot", 49_950_000n, 3_158_997_560n, 85n, 50_000n]), BLOCK, 16),
    ).toEqual({
      kind: "stakeAdded",
      blockNumber: BLOCK,
      eventIndex: 16,
      coldkey: asColdkey("5Cold"),
      hotkey: asHotkey("5Hot"),
      netuid: 85,
      amount: asRao(49_950_000n),
      alpha: 3_158_997_560n,
      fee: asRao(50_000n),
      ...NO_DEST,
    });
  });

  it("normalizes the 5-field dTAO StakeRemoved (specs 233-252, no fee)", () => {
    expect(normalizeStakeEvent(stakeEvt("StakeRemoved", ["5Cold", "5Hot", 7n, 9n, 3n]), BLOCK, 0)).toMatchObject({
      kind: "stakeRemoved",
      coldkey: asColdkey("5Cold"),
      netuid: 3,
      amount: asRao(7n),
      alpha: 9n,
      fee: null,
    });
  });

  it("normalizes StakeMoved (coldkey, origin hotkey, origin netuid, dest hotkey, dest netuid, tao)", () => {
    expect(
      normalizeStakeEvent(stakeEvt("StakeMoved", ["5Cold", "5HotA", 107n, "5HotB", 108n, 41_755_344n]), BLOCK, 0),
    ).toMatchObject({
      kind: "stakeMoved",
      coldkey: asColdkey("5Cold"),
      hotkey: asHotkey("5HotA"),
      netuid: 107,
      destColdkey: null,
      destHotkey: asHotkey("5HotB"),
      destNetuid: 108,
      amount: asRao(41_755_344n),
    });
  });

  it("normalizes StakeTransferred (origin coldkey, dest coldkey, hotkey, origin netuid, dest netuid, tao)", () => {
    expect(
      normalizeStakeEvent(stakeEvt("StakeTransferred", ["5ColdA", "5ColdB", "5Hot", 15n, 15n, 164_776_189_363n]), BLOCK, 0),
    ).toMatchObject({
      kind: "stakeTransferred",
      coldkey: asColdkey("5ColdA"),
      hotkey: asHotkey("5Hot"),
      netuid: 15,
      destColdkey: asColdkey("5ColdB"),
      destHotkey: null,
      destNetuid: 15,
      amount: asRao(164_776_189_363n),
    });
  });

  it("normalizes StakeSwapped (coldkey, hotkey, origin netuid, dest netuid, tao)", () => {
    expect(normalizeStakeEvent(stakeEvt("StakeSwapped", ["5Cold", "5Hot", 0n, 14n, 2_999_950_000n]), BLOCK, 0)).toMatchObject({
      kind: "stakeSwapped",
      coldkey: asColdkey("5Cold"),
      hotkey: asHotkey("5Hot"),
      netuid: 0,
      destHotkey: null,
      destNetuid: 14,
      amount: asRao(2_999_950_000n),
    });
  });

  it("normalizes StakeAndHotkeyTransferred (both coldkeys, both hotkeys, both netuids, tao)", () => {
    expect(
      normalizeStakeEvent(stakeEvt("StakeAndHotkeyTransferred", ["5ColdA", "5ColdB", "5HotA", "5HotB", 1n, 2n, 5n]), BLOCK, 0),
    ).toMatchObject({
      kind: "stakeAndHotkeyTransferred",
      coldkey: asColdkey("5ColdA"),
      hotkey: asHotkey("5HotA"),
      netuid: 1,
      destColdkey: asColdkey("5ColdB"),
      destHotkey: asHotkey("5HotB"),
      destNetuid: 2,
      amount: asRao(5n),
    });
  });

  it("throws on a known stake method with an unknown field count, rather than dropping it silently", () => {
    expect(() => normalizeStakeEvent(stakeEvt("StakeAdded", ["5Cold", "5Hot", 1n]), BLOCK, 0)).toThrow(/StakeAdded.*3 fields/);
  });

  it("returns null for a non-subtensorModule section", () => {
    expect(normalizeStakeEvent({ section: "balances", method: "StakeAdded", data: ["5Hotkey", 1n] }, BLOCK, 0)).toBeNull();
  });

  it("returns null for an unhandled subtensorModule method", () => {
    expect(normalizeStakeEvent(stakeEvt("WeightsSet", [3, 25]), BLOCK, 0)).toBeNull();
  });
});

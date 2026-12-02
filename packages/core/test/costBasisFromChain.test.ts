import { describe, expect, it } from "vitest";
import {
  blockCostBasisEvents,
  emptyMappingStats,
  type ChainCostBasisRow,
} from "../src/costBasis/fromChain.js";
import { palletIdOf } from "../src/chain/palletAccount.js";
import { asColdkey, asRao, asUsdCents, type Coldkey } from "../src/types/brands.js";
import type { StakeEventKind } from "../src/types/chain.js";

// Shapes below are copied from real blocks decoded out of bronze
// (fixtures/chain/blocks-dtao-stake-events.json, blocks-stake-events.json).
const PRICE = asUsdCents(40_000);
const ALICE = asColdkey("5Alice");
const BOB = asColdkey("5Bob");
const AUTHOR = asColdkey("5Author");
const SUBNET_POOL = asColdkey("5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F");

const at = (eventIndex: number, extrinsicIndex: number | null = 1) => ({
  eventIndex,
  extrinsicIndex,
  phase: extrinsicIndex === null ? ("Initialization" as const) : ("ApplyExtrinsic" as const),
});
const withdraw = (i: number, coldkey: Coldkey, amount: bigint, x?: number | null): ChainCostBasisRow => ({
  ...at(i, x),
  source: "balance",
  kind: "withdraw",
  coldkey,
  amount: asRao(amount),
});
const deposit = (i: number, coldkey: Coldkey, amount: bigint, x?: number | null): ChainCostBasisRow => ({
  ...at(i, x),
  source: "balance",
  kind: "deposit",
  coldkey,
  amount: asRao(amount),
});
const transfer = (i: number, from: Coldkey, to: Coldkey, amount: bigint): ChainCostBasisRow => ({
  ...at(i),
  source: "transfer",
  from,
  to,
  amount: asRao(amount),
});
const stakeRow = (
  i: number,
  kind: StakeEventKind,
  coldkey: Coldkey | null,
  amount: bigint,
  extra: { netuid?: number | null; alpha?: bigint | null; fee?: bigint | null } = {},
): ChainCostBasisRow => ({
  ...at(i),
  source: "stake",
  kind,
  coldkey,
  netuid: extra.netuid ?? null,
  amount: asRao(amount),
  alpha: extra.alpha ?? null,
  fee: extra.fee === undefined || extra.fee === null ? null : asRao(extra.fee),
});

const map = (rows: ChainCostBasisRow[]) => {
  const stats = emptyMappingStats();
  return { events: blockCostBasisEvents(rows, PRICE, stats), stats };
};

describe("blockCostBasisEvents: staking legs", () => {
  it("the test pool account really is pallet-derived", () => {
    expect(palletIdOf(SUBNET_POOL)).not.toBeNull();
  });

  it("pre-dTAO: a nameless StakeAdded takes the matching Withdraw, and its account as the coldkey (block 90)", () => {
    const { events, stats } = map([withdraw(1, ALICE, 999_999_000n), stakeRow(2, "stakeAdded", null, 999_999_000n)]);
    expect(events).toEqual([{ kind: "stake", coldkey: ALICE, stakeKey: "0", amount: 999_999_000n }]);
    expect(stats.stakesMatched).toBe(1);
  });

  it("pre-dTAO: a nameless StakeRemoved takes the matching Deposit (block 795)", () => {
    const { events } = map([deposit(4, ALICE, 11_999_998_100n), stakeRow(5, "stakeRemoved", null, 11_999_998_100n)]);
    expect(events).toEqual([{ kind: "unstake", coldkey: ALICE, stakeKey: "0", amount: 11_999_998_100n, priceCents: PRICE }]);
  });

  it("dTAO: the StakeAdded Withdraw is stake + fee, and the fee is a disposal (block 5,700,017)", () => {
    const { events } = map([
      withdraw(15, ALICE, 50_000_000n),
      stakeRow(16, "stakeAdded", ALICE, 49_950_000n, { netuid: 85, alpha: 3_158_997_560n, fee: 50_000n }),
    ]);
    expect(events).toEqual([
      { kind: "stake", coldkey: ALICE, stakeKey: "85", amount: 49_950_000n, alpha: 3_158_997_560n },
      { kind: "dispose", coldkey: ALICE, amount: 50_000n },
    ]);
  });

  it("dTAO: the StakeRemoved Deposit is the TAO returned, with the alpha that left (block 5,700,275)", () => {
    const { events } = map([
      stakeRow(20, "stakeRemoved", ALICE, 30_153_523n, { netuid: 75, alpha: 1_500_094_769n, fee: 50_000n }),
      deposit(21, ALICE, 30_153_523n),
    ]);
    expect(events).toEqual([
      { kind: "unstake", coldkey: ALICE, stakeKey: "75", amount: 30_153_523n, priceCents: PRICE, alpha: 1_500_094_769n },
    ]);
  });

  it("root subnet: alpha is not passed (it equals TAO there, and pre-dTAO root stake tracks none)", () => {
    const { events } = map([
      transfer(143, ALICE, SUBNET_POOL, 2_900_000_000n),
      stakeRow(145, "stakeAdded", ALICE, 2_900_000_000n, { netuid: 0, alpha: 2_900_000_000n, fee: 0n }),
    ]);
    expect(events).toEqual([{ kind: "stake", coldkey: ALICE, stakeKey: "0", amount: 2_900_000_000n }]);
  });

  it("latest runtimes: unstake arrives as a Transfer from the pool, and the fee refund nets to one disposal (block 8,800,001)", () => {
    const { events, stats } = map([
      withdraw(134, ALICE, 1_304_230n),
      transfer(135, SUBNET_POOL, ALICE, 2_035_287_949n),
      transfer(136, SUBNET_POOL, AUTHOR, 1_022_598n),
      stakeRow(137, "stakeRemoved", ALICE, 2_035_287_949n, { netuid: 70, alpha: 1_442_065_637_757n, fee: 726_514_702n }),
      deposit(138, ALICE, 0n),
      deposit(139, AUTHOR, 1_304_230n),
    ]);
    expect(events).toEqual([
      { kind: "dispose", coldkey: ALICE, amount: 1_304_230n },
      // The pool's own side; pallet accounts are excluded from supply later.
      { kind: "dispose", coldkey: SUBNET_POOL, amount: 1_022_598n },
      { kind: "emission", coldkey: AUTHOR, amount: 1_022_598n, priceCents: PRICE },
      { kind: "unstake", coldkey: ALICE, stakeKey: "70", amount: 2_035_287_949n, priceCents: PRICE, alpha: 1_442_065_637_757n },
      { kind: "acquire", coldkey: AUTHOR, amount: 1_304_230n, priceCents: PRICE },
    ]);
    expect(stats).toEqual({ stakesMatched: 1, moves: 0, stakesUnmatched: 0 });
  });

  it("dTAO 5-field StakeAdded (no fee field): takes the coldkey's Withdraw that includes the flat fee (block 5,000,000)", () => {
    const { events, stats } = map([
      withdraw(26, ALICE, 2_500_000n),
      stakeRow(27, "stakeAdded", ALICE, 2_450_000n, { netuid: 64, alpha: 12_739_999n }),
    ]);
    expect(events).toEqual([
      { kind: "stake", coldkey: ALICE, stakeKey: "64", amount: 2_450_000n, alpha: 12_739_999n },
      { kind: "dispose", coldkey: ALICE, amount: 50_000n },
    ]);
    expect(stats.stakesUnmatched).toBe(0);
  });

  it("no fee field: does not stretch to a Withdraw far larger than the stake", () => {
    const { stats } = map([withdraw(1, ALICE, 9_000_000n), stakeRow(2, "stakeAdded", ALICE, 2_450_000n, { netuid: 64, alpha: 1n })]);
    expect(stats.stakesUnmatched).toBe(1);
  });

  it("ignores zero-amount stake events", () => {
    const { events, stats } = map([stakeRow(5, "stakeRemoved", null, 0n)]);
    expect(events).toEqual([]);
    expect(stats).toEqual({ stakesMatched: 0, moves: 0, stakesUnmatched: 0 });
  });

  it("does not take a leg belonging to another coldkey", () => {
    const { events, stats } = map([
      withdraw(1, BOB, 50_000_000n),
      stakeRow(2, "stakeAdded", ALICE, 49_950_000n, { netuid: 3, alpha: 7n, fee: 50_000n }),
    ]);
    expect(events).toEqual([{ kind: "dispose", coldkey: BOB, amount: 50_000_000n }]);
    expect(stats.stakesUnmatched).toBe(1);
  });

  it("does not pair legs across extrinsics", () => {
    const { stats } = map([
      { ...withdraw(1, ALICE, 10n), extrinsicIndex: 1 },
      { ...stakeRow(2, "stakeAdded", ALICE, 10n), extrinsicIndex: 2 },
    ]);
    expect(stats.stakesMatched).toBe(0);
  });
});

describe("blockCostBasisEvents: stake moves", () => {
  it("StakeTransferred: Removed + Added with no leg move the stake to the new coldkey (block 5,700,048)", () => {
    const { events, stats } = map([
      stakeRow(16, "stakeRemoved", ALICE, 164_776_214_363n, { netuid: 15, alpha: 27_732_221_385_332n, fee: 25_000n }),
      stakeRow(17, "stakeAdded", BOB, 164_776_189_363n, { netuid: 15, alpha: 27_732_213_286_640n, fee: 25_000n }),
      stakeRow(18, "stakeTransferred", ALICE, 164_776_189_363n, { netuid: 15 }),
    ]);
    expect(events).toEqual([
      {
        kind: "moveStake",
        coldkey: ALICE,
        stakeKey: "15",
        amount: 164_776_214_363n,
        alpha: 27_732_221_385_332n,
        toColdkey: BOB,
        toStakeKey: "15",
        toAmount: 164_776_189_363n,
        toAlpha: 27_732_213_286_640n,
      },
    ]);
    expect(stats).toEqual({ stakesMatched: 0, moves: 1, stakesUnmatched: 0 });
  });

  it("StakeSwapped: a root to subnet swap moves the principal between buckets (block 5,700,253)", () => {
    const { events } = map([
      withdraw(12, BOB, 163_926n),
      stakeRow(13, "stakeRemoved", ALICE, 2_999_975_000n, { netuid: 0, alpha: 3_000_000_000n, fee: 25_000n }),
      stakeRow(14, "stakeAdded", ALICE, 2_999_950_000n, { netuid: 14, alpha: 29_291_930_273n, fee: 25_000n }),
      stakeRow(15, "stakeSwapped", ALICE, 2_999_950_000n, { netuid: 0 }),
    ]);
    expect(events).toEqual([
      { kind: "dispose", coldkey: BOB, amount: 163_926n },
      {
        kind: "moveStake",
        coldkey: ALICE,
        stakeKey: "0",
        amount: 2_999_975_000n,
        toColdkey: ALICE,
        toStakeKey: "14",
        toAmount: 2_999_950_000n,
        toAlpha: 29_291_930_273n,
      },
    ]);
  });

  it("unstake-all into root: several Removed and one Added split the arrival pro rata (block 5,701,746)", () => {
    const { events, stats } = map([
      stakeRow(144, "stakeRemoved", ALICE, 300n, { netuid: 37, alpha: 3_000n, fee: 1n }),
      stakeRow(145, "stakeRemoved", ALICE, 0n, { netuid: 37, alpha: 0n, fee: 0n }),
      deposit(146, ALICE, 0n),
      stakeRow(147, "stakeRemoved", ALICE, 100n, { netuid: 44, alpha: 500n, fee: 1n }),
      stakeRow(156, "stakeAdded", ALICE, 396n, { netuid: 0, alpha: 396n, fee: 0n }),
    ]);
    expect(events).toEqual([
      { kind: "moveStake", coldkey: ALICE, stakeKey: "37", amount: 300n, alpha: 3_000n, toColdkey: ALICE, toStakeKey: "0", toAmount: 297n },
      { kind: "moveStake", coldkey: ALICE, stakeKey: "44", amount: 100n, alpha: 500n, toColdkey: ALICE, toStakeKey: "0", toAmount: 99n },
    ]);
    expect(stats).toEqual({ stakesMatched: 0, moves: 2, stakesUnmatched: 0 });
  });

  it("a Removed with only a move marker takes the marker's destination (block 5,800,225)", () => {
    const { events, stats } = map([
      stakeRow(56, "stakeRemoved", ALICE, 503_421n, { netuid: 19, alpha: 15_263_059n, fee: 25_000n }),
      { ...stakeRow(57, "stakeMoved", ALICE, 478_421n, { netuid: 19 }), destNetuid: 19 } as ChainCostBasisRow,
      { ...stakeRow(58, "stakeTransferred", ALICE, 9n, { netuid: 4 }), destColdkey: BOB, destNetuid: 4 } as ChainCostBasisRow,
    ]);
    expect(events).toEqual([
      {
        kind: "moveStake",
        coldkey: ALICE,
        stakeKey: "19",
        amount: 503_421n,
        alpha: 15_263_059n,
        toColdkey: ALICE,
        toStakeKey: "19",
        toAmount: 478_421n,
      },
    ]);
    expect(stats).toEqual({ stakesMatched: 0, moves: 1, stakesUnmatched: 0 });
  });

  it("one Removed into several Added splits the source pro rata", () => {
    const { events } = map([
      stakeRow(1, "stakeRemoved", ALICE, 100n, { netuid: 5, alpha: 1_000n, fee: 1n }),
      stakeRow(2, "stakeAdded", ALICE, 30n, { netuid: 6, alpha: 7n, fee: 1n }),
      stakeRow(3, "stakeAdded", ALICE, 60n, { netuid: 7, alpha: 9n, fee: 1n }),
    ]);
    expect(events.map((e) => (e.kind === "moveStake" ? [e.amount, e.alpha, e.toStakeKey, e.toAmount] : e.kind))).toEqual([
      [33n, 333n, "6", 30n],
      [67n, 667n, "7", 60n],
    ]);
  });

  it("fee paid from stake: a Removed of the fee, deposited to the author, is an unstake then a disposal (block 8,100,188)", () => {
    const { events, stats } = map([
      deposit(50, AUTHOR, 0n),
      stakeRow(51, "stakeRemoved", ALICE, 689_040n, { netuid: 7, alpha: 142_963_005n, fee: 0n }),
      deposit(52, AUTHOR, 689_040n),
    ]);
    expect(events).toEqual([
      { kind: "acquire", coldkey: AUTHOR, amount: 689_040n, priceCents: PRICE },
      { kind: "unstake", coldkey: ALICE, stakeKey: "7", amount: 689_040n, priceCents: PRICE, alpha: 142_963_005n },
      { kind: "dispose", coldkey: ALICE, amount: 689_040n },
    ]);
    expect(stats).toEqual({ stakesMatched: 1, moves: 0, stakesUnmatched: 0 });
  });

  it("fee paid from stake, later runtimes: the fee leaves the pool as a Transfer to the author (block 8,300,018)", () => {
    const { events, stats } = map([
      transfer(442, SUBNET_POOL, AUTHOR, 1_480_163n),
      stakeRow(444, "stakeRemoved", ALICE, 1_480_163n, { netuid: 44, alpha: 36_044_854n, fee: 0n }),
    ]);
    expect(stats).toEqual({ stakesMatched: 1, moves: 0, stakesUnmatched: 0 });
    expect(events).toEqual([
      { kind: "dispose", coldkey: SUBNET_POOL, amount: 1_480_163n },
      { kind: "emission", coldkey: AUTHOR, amount: 1_480_163n, priceCents: PRICE },
      { kind: "unstake", coldkey: ALICE, stakeKey: "44", amount: 1_480_163n, priceCents: PRICE, alpha: 36_044_854n },
      { kind: "dispose", coldkey: ALICE, amount: 1_480_163n },
    ]);
  });

  it("fee paid from stake, ~8.9M on: the fee is a Withdraw from the pool account (block 8,900,010)", () => {
    const { events, stats } = map([
      stakeRow(224, "stakeRemoved", ALICE, 1_258_726n, { netuid: 15, alpha: 36_876_507n, fee: 0n }),
      withdraw(225, SUBNET_POOL, 1_258_726n),
    ]);
    expect(stats).toEqual({ stakesMatched: 1, moves: 0, stakesUnmatched: 0 });
    expect(events).toEqual([
      { kind: "unstake", coldkey: ALICE, stakeKey: "15", amount: 1_258_726n, priceCents: PRICE, alpha: 36_876_507n },
      { kind: "dispose", coldkey: ALICE, amount: 1_258_726n },
      { kind: "dispose", coldkey: SUBNET_POOL, amount: 1_258_726n },
    ]);
  });

  it("subnet 24 keeping about half: the one larger pool Transfer is the leg, the excess a disposal (block 9,550,018)", () => {
    const { events, stats } = map([
      transfer(1, ALICE, SUBNET_POOL, 100_000_000n),
      transfer(2, SUBNET_POOL, AUTHOR, 50_354n),
      stakeRow(3, "stakeAdded", ALICE, 50_000_762n, { netuid: 24, alpha: 4_794_788_170n, fee: 50_354n }),
    ]);
    expect(stats).toEqual({ stakesMatched: 1, moves: 0, stakesUnmatched: 0 });
    expect(events.filter((e) => e.coldkey === ALICE)).toEqual([
      { kind: "stake", coldkey: ALICE, stakeKey: "24", amount: 50_000_762n, alpha: 4_794_788_170n },
      { kind: "dispose", coldkey: ALICE, amount: 49_999_238n },
    ]);
  });

  it("fee paid from stake next to a real unstake: each Removed takes its own deposit (block 8,100,125)", () => {
    const { events, stats } = map([
      stakeRow(32, "stakeRemoved", ALICE, 915_128n, { netuid: 0, alpha: 915_128n, fee: 0n }),
      stakeRow(34, "stakeRemoved", ALICE, 104_485_934n, { netuid: 0, alpha: 104_485_934n, fee: 0n }),
      deposit(35, ALICE, 104_485_934n),
      deposit(36, AUTHOR, 915_128n),
    ]);
    expect(stats).toEqual({ stakesMatched: 2, moves: 0, stakesUnmatched: 0 });
    expect(events.filter((e) => e.kind === "unstake").map((e) => e.amount)).toEqual([915_128n, 104_485_934n]);
    expect(events.find((e) => e.kind === "dispose")).toEqual({ kind: "dispose", coldkey: ALICE, amount: 915_128n });
  });

  it("a lone StakeAdded with no leg and no partner is skipped and counted", () => {
    const { events, stats } = map([stakeRow(1, "stakeAdded", ALICE, 5n, { netuid: 1, alpha: 5n })]);
    expect(events).toEqual([]);
    expect(stats.stakesUnmatched).toBe(1);
  });
});

describe("blockCostBasisEvents: plain flows", () => {
  it("a transfer between holders is a disposal and an acquisition at the block price", () => {
    expect(map([transfer(1, ALICE, BOB, 7n)]).events).toEqual([
      { kind: "dispose", coldkey: ALICE, amount: 7n },
      { kind: "acquire", coldkey: BOB, amount: 7n, priceCents: PRICE },
    ]);
  });

  it("a deposit outside any extrinsic is an emission", () => {
    expect(map([deposit(0, ALICE, 160_000_000n, null)]).events).toEqual([
      { kind: "emission", coldkey: ALICE, amount: 160_000_000n, priceCents: PRICE },
    ]);
  });

  it("a fee withdrawn and fully refunded leaves nothing", () => {
    expect(map([withdraw(1, ALICE, 100n), deposit(2, ALICE, 100n)]).events).toEqual([]);
  });
});

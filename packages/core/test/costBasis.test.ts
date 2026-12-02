import { describe, expect, it } from "vitest";
import {
  averageBasisCents,
  foldCostBasis,
  holding,
  supplyInProfit,
  type CostBasisEvent,
  type CostBasisState,
  type EmissionBasisRule,
} from "../src/costBasis/costBasis.js";
import { reconstructBalances } from "../src/balances/reconstruct.js";
import { asBlockNumber, asColdkey, asRao, asUsdCents, type Coldkey } from "../src/types/brands.js";
import type { BalanceEvent } from "../src/types/chain.js";

const TAO = 1_000_000_000n;
const ALICE = asColdkey("5Alice");
const BOB = asColdkey("5Bob");
const VALIDATOR = "5Hot|0";

const usd = (dollars: number) => asUsdCents(dollars * 100);
const acquire = (coldkey: Coldkey, tao: bigint, dollars: number): CostBasisEvent => ({
  kind: "acquire",
  coldkey,
  amount: asRao(tao * TAO),
  priceCents: usd(dollars),
});
const emission = (coldkey: Coldkey, tao: bigint, dollars: number): CostBasisEvent => ({
  kind: "emission",
  coldkey,
  amount: asRao(tao * TAO),
  priceCents: usd(dollars),
});
const dispose = (coldkey: Coldkey, tao: bigint): CostBasisEvent => ({ kind: "dispose", coldkey, amount: asRao(tao * TAO) });
const stake = (coldkey: Coldkey, tao: bigint, alpha?: bigint): CostBasisEvent => ({
  kind: "stake",
  coldkey,
  stakeKey: VALIDATOR,
  amount: asRao(tao * TAO),
  ...(alpha !== undefined ? { alpha } : {}),
});
const unstake = (coldkey: Coldkey, tao: bigint, dollars: number, alpha?: bigint): CostBasisEvent => ({
  kind: "unstake",
  coldkey,
  stakeKey: VALIDATOR,
  amount: asRao(tao * TAO),
  priceCents: usd(dollars),
  ...(alpha !== undefined ? { alpha } : {}),
});
const move = (
  coldkey: Coldkey,
  tao: bigint,
  to: { coldkey: Coldkey; stakeKey: string; tao: bigint; alpha?: bigint },
  alpha?: bigint,
): CostBasisEvent => ({
  kind: "moveStake",
  coldkey,
  stakeKey: VALIDATOR,
  amount: asRao(tao * TAO),
  ...(alpha !== undefined ? { alpha } : {}),
  toColdkey: to.coldkey,
  toStakeKey: to.stakeKey,
  toAmount: asRao(to.tao * TAO),
  ...(to.alpha !== undefined ? { toAlpha: to.alpha } : {}),
});

const fold = (events: CostBasisEvent[], rule: EmissionBasisRule = "market", initial?: CostBasisState) =>
  foldCostBasis(events, rule, initial);

describe("cost basis: acquisitions and disposals", () => {
  it("marks an acquisition at its price, and is in profit only strictly above it", () => {
    const state = fold([acquire(ALICE, 2n, 100)]);
    expect(averageBasisCents(state.get(ALICE)!)).toBe(10_000n);
    expect(supplyInProfit(state, usd(101))).toEqual({ inProfit: asRao(2n * TAO), total: asRao(2n * TAO) });
    expect(supplyInProfit(state, usd(100)).inProfit).toBe(asRao(0n));
    expect(supplyInProfit(state, usd(99)).inProfit).toBe(asRao(0n));
  });

  it("weights the average by amount", () => {
    const state = fold([acquire(ALICE, 1n, 100), acquire(ALICE, 3n, 300)]);
    expect(averageBasisCents(state.get(ALICE)!)).toBe(25_000n);
  });

  it("a disposal leaves the average basis of what remains unchanged", () => {
    const state = fold([acquire(ALICE, 2n, 100), acquire(ALICE, 2n, 300), dispose(ALICE, 3n)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(1n * TAO));
    expect(averageBasisCents(position)).toBe(20_000n);
  });

  it("drops a coldkey that has disposed of everything out of the supply", () => {
    const state = fold([acquire(ALICE, 1n, 100), acquire(BOB, 1n, 500), dispose(ALICE, 1n)]);
    expect(supplyInProfit(state, usd(200))).toEqual({ inProfit: asRao(0n), total: asRao(1n * TAO) });
  });

  it("gives a negative balance no cost, and refills the hole before new TAO carries cost", () => {
    const state = fold([acquire(ALICE, 1n, 100), dispose(ALICE, 2n), acquire(ALICE, 3n, 50)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(2n * TAO));
    // Only the 2 TAO above zero carry cost: 2 x $50.
    expect(averageBasisCents(position)).toBe(5_000n);
  });

  it("does not count a negative balance in the supply", () => {
    const state = fold([dispose(ALICE, 1n), acquire(BOB, 1n, 10)]);
    expect(supplyInProfit(state, usd(20)).total).toBe(asRao(1n * TAO));
  });
});

describe("cost basis: emission rule", () => {
  it("market: emissions enter at the day's price", () => {
    const state = fold([emission(ALICE, 1n, 300)], "market");
    expect(supplyInProfit(state, usd(200)).inProfit).toBe(asRao(0n));
  });

  it("zero: emissions enter at no cost and are always in profit", () => {
    const state = fold([emission(ALICE, 1n, 300)], "zero");
    expect(averageBasisCents(state.get(ALICE)!)).toBe(0n);
    expect(supplyInProfit(state, usd(1)).inProfit).toBe(asRao(1n * TAO));
  });

  it("acquisitions are unaffected by the emission rule", () => {
    for (const rule of ["market", "zero"] as const) {
      expect(averageBasisCents(fold([acquire(ALICE, 1n, 300)], rule).get(ALICE)!)).toBe(30_000n);
    }
  });
});

describe("cost basis: staking carries basis", () => {
  it("staked principal stays in the supply at its original basis", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(0n));
    expect(supplyInProfit(state, usd(150))).toEqual({ inProfit: asRao(10n * TAO), total: asRao(10n * TAO) });
    expect(averageBasisCents(position)).toBe(10_000n);
  });

  it("unstaking returns the principal at its carried basis, not at the unstake-day price", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n), unstake(ALICE, 10n, 400)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(10n * TAO));
    expect(position.stakes.size).toBe(0);
    expect(averageBasisCents(position)).toBe(10_000n);
  });

  it("principal-first: TAO returned beyond the principal is a reward, at the emission rule", () => {
    const events = [acquire(ALICE, 10n, 100), stake(ALICE, 10n), unstake(ALICE, 12n, 400)];
    // market: 10 x $100 + 2 x $400 = $1,800 over 12 TAO = $150.
    expect(averageBasisCents(fold(events, "market").get(ALICE)!)).toBe(15_000n);
    // zero: $1,000 over 12 TAO = $83.333...
    expect(averageBasisCents(fold(events, "zero").get(ALICE)!)).toBe(8_333n);
  });

  it("principal-first: a partial unstake returns principal pro rata and leaves the rest staked", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n), unstake(ALICE, 4n, 400)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(4n * TAO));
    expect(position.stakes.get(VALIDATOR)!.principal).toBe(asRao(6n * TAO));
    expect(averageBasisCents(position)).toBe(10_000n);
  });

  it("an unstake with no tracked principal is all reward (stake that predates the history)", () => {
    const state = fold([unstake(ALICE, 2n, 300)], "zero");
    expect(state.get(ALICE)!.liquid).toBe(asRao(2n * TAO));
    expect(averageBasisCents(state.get(ALICE)!)).toBe(0n);
  });

  it("alpha: getting less TAO back than was staked keeps the cost, raising the basis", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n, 50n), unstake(ALICE, 8n, 90, 50n)]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(8n * TAO));
    expect(position.stakes.size).toBe(0);
    // $1,000 of cost on 8 TAO = $125, so not in profit at the $120 spot.
    expect(averageBasisCents(position)).toBe(12_500n);
    expect(supplyInProfit(state, usd(120)).inProfit).toBe(asRao(0n));
  });

  it("alpha: unstaking half the alpha takes half the position; TAO beyond that principal is a reward", () => {
    const state = fold(
      [acquire(ALICE, 10n, 100), stake(ALICE, 10n, 100n), unstake(ALICE, 6n, 200, 50n)],
      "market",
    );
    const position = state.get(ALICE)!;
    expect(position.stakes.get(VALIDATOR)).toEqual({ principal: asRao(5n * TAO), cost: 5n * TAO * 10_000n, alpha: 50n });
    // Liquid: 5 TAO at $100 carried + 1 TAO reward at $200 = $700 / 6.
    expect(position.liquid).toBe(asRao(6n * TAO));
    expect(averageBasisCents({ ...position, stakes: new Map() })).toBe(11_666n);
  });

  it("alpha: more alpha out than tracked (accrued rewards) is clamped to the whole position", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n, 100n), unstake(ALICE, 13n, 100, 150n)]);
    expect(state.get(ALICE)!.stakes.size).toBe(0);
    expect(state.get(ALICE)!.liquid).toBe(asRao(13n * TAO));
  });

  it("alpha: falls back to principal-first when the position tracks no alpha", () => {
    const state = fold([acquire(ALICE, 10n, 100), stake(ALICE, 10n), unstake(ALICE, 4n, 400, 999n)]);
    expect(state.get(ALICE)!.stakes.get(VALIDATOR)!.principal).toBe(asRao(6n * TAO));
  });

  it("rejects negative alpha", () => {
    expect(() => fold([acquire(ALICE, 1n, 1), stake(ALICE, 1n, 5n), unstake(ALICE, 1n, 1, -1n)])).toThrow(RangeError);
  });
});

describe("cost basis: stake moves", () => {
  it("a move between subnets carries principal and cost, and leaves liquid alone", () => {
    const state = fold([
      acquire(ALICE, 10n, 100),
      stake(ALICE, 10n, 100n),
      move(ALICE, 10n, { coldkey: ALICE, stakeKey: "14", tao: 10n, alpha: 300n }, 100n),
    ]);
    const position = state.get(ALICE)!;
    expect(position.liquid).toBe(asRao(0n));
    expect([...position.stakes.keys()]).toEqual(["14"]);
    expect(position.stakes.get("14")).toEqual({ principal: asRao(10n * TAO), cost: 10n * TAO * 10_000n, alpha: 300n });
  });

  it("a transfer to another coldkey moves the basis with it", () => {
    const state = fold([
      acquire(ALICE, 10n, 100),
      stake(ALICE, 10n),
      move(ALICE, 4n, { coldkey: BOB, stakeKey: VALIDATOR, tao: 4n }),
      unstake(BOB, 4n, 900),
    ]);
    expect(state.get(ALICE)!.stakes.get(VALIDATOR)!.principal).toBe(asRao(6n * TAO));
    expect(averageBasisCents(state.get(ALICE)!)).toBe(10_000n);
    // Bob's 4 TAO come out at Alice's $100, not at the $900 unstake price.
    expect(state.get(BOB)!.liquid).toBe(asRao(4n * TAO));
    expect(averageBasisCents(state.get(BOB)!)).toBe(10_000n);
  });

  it("fewer TAO arriving than left keeps the cost on fewer TAO", () => {
    const state = fold([
      acquire(ALICE, 10n, 100),
      stake(ALICE, 10n),
      move(ALICE, 10n, { coldkey: ALICE, stakeKey: "7", tao: 8n }),
    ]);
    expect(averageBasisCents(state.get(ALICE)!)).toBe(12_500n);
  });

  it("moving stake with no tracked principal moves nothing", () => {
    const state = fold([move(ALICE, 3n, { coldkey: BOB, stakeKey: "1", tao: 3n })]);
    expect(holding(state.get(ALICE)!)).toBe(0n);
    expect(holding(state.get(BOB)!)).toBe(0n);
  });
});

describe("cost basis: folding", () => {
  it("does not mutate the initial state", () => {
    const initial = fold([acquire(ALICE, 1n, 100)]);
    const before = initial.get(ALICE);
    fold([dispose(ALICE, 1n), stake(ALICE, 1n)], "market", initial);
    expect(initial.get(ALICE)).toBe(before);
    expect(initial.get(ALICE)!.liquid).toBe(asRao(1n * TAO));
  });

  it("keeps liquid balance identical to the balance fold for the equivalent deposit/withdraw events", () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const keys = [ALICE, BOB, asColdkey("5Carol")];
    const events: CostBasisEvent[] = [];
    const balanceEvents: BalanceEvent[] = [];
    for (let i = 0; i < 2_000; i++) {
      const coldkey = keys[rand(keys.length)]!;
      const amount = BigInt(rand(1_000) + 1) * 1_000_000n;
      const kind = ["acquire", "emission", "dispose", "stake", "unstake"][rand(5)]!;
      const base = { blockNumber: asBlockNumber(i), eventIndex: 0, coldkey, amount: asRao(amount) };
      if (kind === "acquire" || kind === "emission") {
        events.push({ kind, coldkey, amount: asRao(amount), priceCents: asUsdCents(rand(50_000) + 1) });
        balanceEvents.push({ ...base, kind: "deposit" });
      } else if (kind === "dispose" || kind === "stake") {
        events.push(kind === "dispose" ? { kind, coldkey, amount: asRao(amount) } : { kind, coldkey, amount: asRao(amount), stakeKey: VALIDATOR });
        balanceEvents.push({ ...base, kind: "withdraw" });
      } else {
        events.push({ kind: "unstake", coldkey, stakeKey: VALIDATOR, amount: asRao(amount), priceCents: asUsdCents(rand(50_000) + 1) });
        balanceEvents.push({ ...base, kind: "deposit" });
      }
    }
    const state = fold(events, "market");
    const balances = reconstructBalances(balanceEvents);
    for (const coldkey of keys) {
      expect(state.get(coldkey)?.liquid ?? 0n).toBe(balances.get(coldkey) ?? 0n);
      const position = state.get(coldkey);
      if (position) {
        expect(position.liquidCost >= 0n).toBe(true);
        for (const s of position.stakes.values()) expect(s.cost >= 0n && s.principal > 0n).toBe(true);
      }
    }
  });
});

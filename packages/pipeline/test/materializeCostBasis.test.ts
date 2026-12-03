import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import { MinutePrices, materializeCostBasis, type MaterializeCostBasisOptions } from "../src/costBasis/materializeCostBasis.js";
import { silverDir } from "../src/paths.js";

const REGISTRY_PATH = join(import.meta.dirname, "..", "..", "..", "data", "meta", "metrics_registry.yaml");
const TAO = 1_000_000_000n;
const DAY = 86_400_000;
const DAY1 = Date.UTC(2024, 3, 11);
const DAY0 = DAY1 - DAY;
const DAY2 = DAY1 + DAY;
const DAY3 = DAY2 + DAY;
const DAY4 = DAY3 + DAY;
const DAY5 = DAY4 + DAY;
const ALICE = "5Alice";
const BOB = "5Bob";
const CAROL = "5Carol";
const POOL = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";

type Transfer = { block: number; ei: number; ts: number; from: string; to: string; amount: bigint; ext: number };
type Balance = { block: number; ei: number; ts: number; kind: "deposit" | "withdraw"; coldkey: string; amount: bigint; ext: number };
type Stake = {
  block: number;
  ei: number;
  ts: number;
  kind: "stakeAdded" | "stakeRemoved";
  coldkey: string | null;
  netuid: number | null;
  amount: bigint;
  alpha: bigint | null;
  ext: number;
};

interface Fixture {
  /** [timestamp, USD] composite minutes. */
  minutes: Array<[number, number]>;
  genesis: Array<[string, bigint]>;
  transfers: Transfer[];
  balances: Balance[];
  stakes: Stake[];
}

/**
 * Six days. Days 0-2 are the original Phase 4.2 case; days 3-5 add a dTAO
 * stake with alpha, a partial alpha unstake and more transfers, so
 * checkpoints land right after stake activity.
 */
function fixture(): Fixture {
  return {
    // $100 all of day 1; day 2 opens at $200 and closes at $150; later days one price each.
    minutes: [
      [DAY1, 100],
      [DAY2, 200],
      [DAY2 + 86_340_000, 150],
      [DAY3, 120],
      [DAY4, 130],
      [DAY5, 90],
    ],
    genesis: [[ALICE, 10n * TAO]],
    transfers: [
      { block: 1, ei: 3, ts: DAY0 + 60_000, from: ALICE, to: BOB, amount: 1n * TAO, ext: 1 },
      { block: 2, ei: 3, ts: DAY1 + 60_000, from: ALICE, to: BOB, amount: 3n * TAO, ext: 1 },
      { block: 3, ei: 5, ts: DAY2 + 60_000, from: ALICE, to: CAROL, amount: 1n * TAO, ext: 2 },
      { block: 3, ei: 7, ts: DAY2 + 60_000, from: ALICE, to: POOL, amount: 1n * TAO, ext: 3 },
      { block: 4, ei: 5, ts: DAY3 + 60_000, from: CAROL, to: BOB, amount: TAO / 2n, ext: 2 },
      { block: 5, ei: 5, ts: DAY4 + 60_000, from: ALICE, to: CAROL, amount: 1n * TAO, ext: 2 },
      { block: 6, ei: 3, ts: DAY5 + 60_000, from: BOB, to: CAROL, amount: TAO / 4n, ext: 1 },
    ],
    balances: [
      // Bob stakes his 4 TAO pre-dTAO style: a Withdraw plus a nameless StakeAdded.
      { block: 3, ei: 1, ts: DAY2 + 60_000, kind: "withdraw", coldkey: BOB, amount: 4n * TAO, ext: 1 },
      // Alice stakes 2 TAO into subnet 3 (dTAO: the event names her and the alpha).
      { block: 4, ei: 1, ts: DAY3 + 60_000, kind: "withdraw", coldkey: ALICE, amount: 2n * TAO, ext: 1 },
      // ... and takes half the alpha back out for 1.5 TAO.
      { block: 5, ei: 2, ts: DAY4 + 60_000, kind: "deposit", coldkey: ALICE, amount: (3n * TAO) / 2n, ext: 1 },
    ],
    stakes: [
      { block: 3, ei: 2, ts: DAY2 + 60_000, kind: "stakeAdded", coldkey: null, netuid: null, amount: 4n * TAO, alpha: null, ext: 1 },
      { block: 4, ei: 2, ts: DAY3 + 60_000, kind: "stakeAdded", coldkey: ALICE, netuid: 3, amount: 2n * TAO, alpha: 8n * TAO, ext: 1 },
      { block: 5, ei: 1, ts: DAY4 + 60_000, kind: "stakeRemoved", coldkey: ALICE, netuid: 3, amount: (3n * TAO) / 2n, alpha: 4n * TAO, ext: 1 },
    ],
  };
}

/** `f` cut to blocks <= `maxBlock` (and prices up to that block's day). */
function upTo(f: Fixture, maxBlock: number): Fixture {
  const lastTs = Math.max(...f.transfers.filter((t) => t.block <= maxBlock).map((t) => t.ts));
  const lastDayEnd = Math.floor(lastTs / DAY) * DAY + DAY;
  return {
    minutes: f.minutes.filter(([ts]) => ts < lastDayEnd),
    genesis: f.genesis,
    transfers: f.transfers.filter((t) => t.block <= maxBlock),
    balances: f.balances.filter((b) => b.block <= maxBlock),
    stakes: f.stakes.filter((s) => s.block <= maxBlock),
  };
}

const str = (v: string | null) => (v === null ? "NULL::VARCHAR" : `'${v}'`);
const int = (v: number | null) => (v === null ? "NULL::INTEGER" : `${v}::INTEGER`);

async function writeSilver(f: Fixture): Promise<void> {
  const dir = silverDir();
  mkdirSync(dir, { recursive: true });
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  // `types` gives an empty table its column types (a typed NULL row, filtered out).
  const copy = async (rows: string[], columns: string, file: string, types: string) =>
    c.run(
      `COPY (SELECT * FROM (VALUES ${rows.length ? rows.join(",") : types}) t(${columns})${rows.length ? "" : " WHERE false"})
       TO '${dir}/${file}' (FORMAT PARQUET);`,
    );

  await copy(
    f.minutes.map(([ts, usd]) => `(${ts}::BIGINT, 'kraken', 'TAOUSD', ${usd}::DOUBLE, 1.0::DOUBLE)`),
    "timestamp_ms, venue, pair, close, quote_volume",
    "ohlcv_1m.parquet",
    "(NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::DOUBLE, NULL::DOUBLE)",
  );
  await copy(
    f.genesis.map(([k, v]) => `(0::BIGINT, NULL::BIGINT, '${k}', ${v}::BIGINT, 0::BIGINT)`),
    "block_number, timestamp_ms, coldkey, free_rao, reserved_rao",
    "account_snapshots.parquet",
    "(NULL::BIGINT, NULL::BIGINT, NULL::VARCHAR, NULL::BIGINT, NULL::BIGINT)",
  );
  await copy(
    f.transfers.map(
      (t) =>
        `(${t.block}::BIGINT, ${t.ei}::INTEGER, ${t.ts}::BIGINT, '${t.from}', '${t.to}', ${t.amount}::BIGINT, ${t.ext}::INTEGER, 'ApplyExtrinsic')`,
    ),
    "block_number, event_index, timestamp_ms, from_coldkey, to_coldkey, amount_rao, extrinsic_index, phase",
    "transfers.parquet",
    "(NULL::BIGINT, NULL::INTEGER, NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::BIGINT, NULL::INTEGER, NULL::VARCHAR)",
  );
  await copy(
    f.balances.map(
      (b) =>
        `(${b.block}::BIGINT, ${b.ei}::INTEGER, ${b.ts}::BIGINT, '${b.kind}', '${b.coldkey}', ${b.amount}::BIGINT, ${b.ext}::INTEGER, 'ApplyExtrinsic')`,
    ),
    "block_number, event_index, timestamp_ms, kind, coldkey, amount_rao, extrinsic_index, phase",
    "balance_events.parquet",
    "(NULL::BIGINT, NULL::INTEGER, NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::BIGINT, NULL::INTEGER, NULL::VARCHAR)",
  );
  await copy(
    f.stakes.map(
      (s) =>
        `(${s.block}::BIGINT, ${s.ei}::INTEGER, ${s.ts}::BIGINT, '${s.kind}', ${str(s.coldkey)}, '5Hot', ${int(s.netuid)},
          ${s.amount}::BIGINT, ${s.alpha === null ? "NULL::UBIGINT" : `${s.alpha}::UBIGINT`}, NULL::BIGINT, NULL::VARCHAR,
          NULL::VARCHAR, NULL::INTEGER, ${s.ext}::INTEGER, 'ApplyExtrinsic')`,
    ),
    "block_number, event_index, timestamp_ms, kind, coldkey, hotkey, netuid, amount_rao, alpha_amount, fee_rao, dest_coldkey, dest_hotkey, dest_netuid, extrinsic_index, phase",
    "stake_events.parquet",
    "(NULL::BIGINT, NULL::INTEGER, NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::VARCHAR, NULL::INTEGER, NULL::BIGINT, NULL::UBIGINT, NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::INTEGER, NULL::INTEGER, NULL::VARCHAR)",
  );
  c.closeSync();
  instance.closeSync();
}

async function readOutput(): Promise<unknown[][]> {
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  const rows = await (await c.run(
    `SELECT timestamp_ms, spot_cents, in_profit_rao, total_rao, holders, stakers FROM read_parquet('${silverDir()}/cost_basis_daily.parquet') ORDER BY 1`,
  )).getRows();
  c.closeSync();
  instance.closeSync();
  return rows;
}

const run = (opts: MaterializeCostBasisOptions = {}) => materializeCostBasis({ registryPath: REGISTRY_PATH, ...opts });

describe("materializeCostBasis", () => {
  let tempRoot: string;
  let prevDataRoot: string | undefined;
  const stateDir = () => `${silverDir()}/cost_basis_state`;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "tao-cost-basis-"));
    prevDataRoot = process.env.DATA_ROOT;
    process.env.DATA_ROOT = join(tempRoot, "data");
  });

  afterEach(() => {
    process.env.DATA_ROOT = prevDataRoot;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("folds genesis, transfers and staking into a daily row per day, and checkpoints the last complete day", async () => {
    await writeSilver(upTo(fixture(), 3));
    const result = await run();
    expect(result).toMatchObject({ mode: "full", reason: "no checkpoint", fromBlock: 1, toBlock: 3, checkpoint: { block: 2, day: DAY1 } });
    expect(result?.stats).toMatchObject({ stakesMatched: 1, stakesUnmatched: 0, genesisAccounts: 1 });

    expect(await readOutput()).toEqual([
      // Day 0 is before the first composite close: counts and supply, but no spot and no in-profit figure.
      [BigInt(DAY0), null, null, 10n * TAO, 2, 0],
      // Day 1 closes at $100: Alice (6) and Bob (4) both hold at $100, which is not below spot.
      [BigInt(DAY1), 10_000, 0n, 10n * TAO, 2, 0],
      // Day 2 closes at $150. Alice 4 @ $100 and Bob 4 staked @ $100 are in profit;
      // Carol 1 @ $200 (the minute price when she received it) is not. The pool is excluded.
      // Bob is the one staker.
      [BigInt(DAY2), 15_000, 8n * TAO, 9n * TAO, 3, 1],
    ]);
  });

  it("resumes from each new checkpoint, including right after dTAO stake activity, matching a fold from genesis", async () => {
    const f = fixture();
    await writeSilver(upTo(f, 3));
    await run();

    await writeSilver(upTo(f, 5));
    const second = await run({ verify: true });
    expect(second).toMatchObject({ mode: "resumed", reason: null, fromBlock: 3, checkpoint: { block: 4, day: DAY3 }, verified: true });

    // This resume loads Alice's subnet-3 position (principal, cost, alpha) from the checkpoint.
    await writeSilver(f);
    const third = await run({ verify: true });
    expect(third).toMatchObject({ mode: "resumed", fromBlock: 5, checkpoint: { block: 5, day: DAY4 }, verified: true });
    expect(third?.stats).toMatchObject({ stakesMatched: 3, stakesUnmatched: 0, genesisAccounts: 1 });

    const resumedOutput = await readOutput();
    expect(resumedOutput).toHaveLength(6);
    // Alice holds stake on day 3 (Bob too); she still has half on days 4 and 5.
    expect(resumedOutput.map((r) => r[5])).toEqual([0, 0, 1, 2, 2, 2]);
    expect((await run({ full: true }))?.mode).toBe("full");
    expect(await readOutput()).toEqual(resumedOutput);
  });

  it("resumes with no new blocks, refolds only the last day, and leaves the checkpoint alone", async () => {
    await writeSilver(upTo(fixture(), 3));
    await run();
    const before = await readOutput();
    const savedAt = JSON.parse(readFileSync(`${stateDir()}/meta.json`, "utf-8")).savedAt;

    expect(await run()).toMatchObject({ mode: "resumed", fromBlock: 3, toBlock: 3, checkpoint: { block: 2, day: DAY1 } });
    expect(await readOutput()).toEqual(before);
    expect(JSON.parse(readFileSync(`${stateDir()}/meta.json`, "utf-8")).savedAt).toBe(savedAt);
  });

  it("keeps resuming when only prices after the checkpoint change", async () => {
    const f = upTo(fixture(), 3);
    await writeSilver(f);
    await run();
    f.minutes.push([DAY2 + 3_600_000, 175]);
    await writeSilver(f);
    expect(await run({ verify: true })).toMatchObject({ mode: "resumed", verified: true });
  });

  it("can stop early and resume to the end of silver, matching a fold from genesis", async () => {
    await writeSilver(fixture());
    expect(await run({ untilBlock: 3 })).toMatchObject({ mode: "full", toBlock: 3, rowCount: 3, checkpoint: { block: 2, day: DAY1 } });
    expect(await run({ verify: true })).toMatchObject({
      mode: "resumed",
      fromBlock: 3,
      toBlock: 6,
      rowCount: 6,
      checkpoint: { block: 5, day: DAY4 },
      verified: true,
    });
  });

  const invalidations: Array<[string, (f: Fixture) => void, string]> = [
    ["a silver row before the checkpoint changes", (f) => void (f.transfers[0]!.amount = 2n * TAO), "silver rows up to the checkpoint changed"],
    ["a silver row is added before the checkpoint", (f) => void f.transfers.push({ ...f.transfers[0]!, ei: 9 }), "silver rows up to the checkpoint changed"],
    ["a price before the checkpoint changes", (f) => void (f.minutes[0]![1] = 110), "prices up to the checkpoint changed"],
    ["a price is backfilled before the checkpoint", (f) => void f.minutes.push([DAY1 + 3_600_000, 105]), "prices up to the checkpoint changed"],
    ["a genesis balance changes", (f) => void (f.genesis[0]![1] = 11n * TAO), "the genesis balances changed"],
  ];

  it.each(invalidations)("folds from genesis when %s", async (_, change, reason) => {
    const f = fixture();
    await writeSilver(upTo(f, 3));
    await run();
    const changed = upTo(f, 3);
    change(changed);
    await writeSilver(changed);
    expect(await run({ verify: true })).toMatchObject({ mode: "full", reason, verified: true });
  });

  it("folds from genesis when silver now ends before the checkpoint", async () => {
    await writeSilver(upTo(fixture(), 3));
    await run();
    // Chain silver shrinks; prices stay as they were.
    await writeSilver({ ...upTo(fixture(), 1), minutes: upTo(fixture(), 3).minutes });
    expect(await run()).toMatchObject({ mode: "full", reason: "silver now ends at block 1, before the checkpoint (2)" });
  });

  it("folds from genesis when the fold's parameters change", async () => {
    await writeSilver(upTo(fixture(), 3));
    await run();
    const registry = join(tempRoot, "registry.yaml");
    const original = readFileSync(REGISTRY_PATH, "utf-8");
    expect(original).toContain("emission_basis: market");
    writeFileSync(registry, original.replace("emission_basis: market", "emission_basis: zero"));
    expect(await materializeCostBasis({ registryPath: registry })).toMatchObject({
      mode: "full",
      reason: "the fold's code or parameters changed",
    });
  });

  it("folds from genesis when asked to", async () => {
    await writeSilver(upTo(fixture(), 3));
    await run();
    expect(await run({ full: true })).toMatchObject({ mode: "full", reason: "forced" });
  });

  it("treats an interrupted save or an unreadable checkpoint as no checkpoint", async () => {
    await writeSilver(upTo(fixture(), 3));
    await run();
    // A save that died before swapping in: a half-written sibling, and the real one gone.
    mkdirSync(`${stateDir()}.tmp-dead`, { recursive: true });
    writeFileSync(`${stateDir()}.tmp-dead/positions.parquet`, "half");
    rmSync(stateDir(), { recursive: true });
    expect(await run()).toMatchObject({ mode: "full", reason: "no checkpoint" });
    expect(readdirSync(silverDir()).filter((n) => n.includes(".tmp-") || n.includes(".old-"))).toEqual([]);

    writeFileSync(`${stateDir()}/meta.json`, "{ not json");
    expect(await run()).toMatchObject({ mode: "full", reason: "no checkpoint" });
    expect(existsSync(`${stateDir()}/meta.json`)).toBe(true);
  });

  it("does nothing without chain silver", async () => {
    expect(await run()).toBeNull();
  });
});

describe("MinutePrices", () => {
  const prices = new MinutePrices(Float64Array.from([100, 200, 300]), Int32Array.from([1, 2, 3]));

  it("uses the last minute at or before the timestamp", () => {
    expect([prices.at(200), prices.at(299), prices.at(5_000)]).toEqual([2, 2, 3]);
  });

  it("uses the first minute for anything earlier, or with no timestamp", () => {
    expect([prices.at(5), prices.at(null)]).toEqual([1, 1]);
  });
});

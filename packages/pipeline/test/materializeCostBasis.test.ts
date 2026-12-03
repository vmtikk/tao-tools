import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import { MinutePrices, materializeCostBasis } from "../src/costBasis/materializeCostBasis.js";
import { silverDir } from "../src/paths.js";

const REGISTRY_PATH = join(import.meta.dirname, "..", "..", "..", "data", "meta", "metrics_registry.yaml");
const TAO = 1_000_000_000n;
const DAY1 = Date.UTC(2024, 3, 11);
const DAY0 = DAY1 - 86_400_000;
const DAY2 = DAY1 + 86_400_000;
const ALICE = "5Alice";
const BOB = "5Bob";
const CAROL = "5Carol";
const POOL = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";

async function writeSilver(): Promise<void> {
  const dir = silverDir();
  mkdirSync(dir, { recursive: true });
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  const copy = async (select: string, file: string) =>
    c.run(`COPY (${select}) TO '${dir}/${file}' (FORMAT PARQUET);`);

  // Composite: $100 all of day 1; day 2 opens at $200 and closes at $150.
  await copy(
    `SELECT * FROM (VALUES
       (${DAY1}::BIGINT, 'kraken', 'TAOUSD', 100.0::DOUBLE, 1.0::DOUBLE),
       (${DAY2}::BIGINT, 'kraken', 'TAOUSD', 200.0::DOUBLE, 1.0::DOUBLE),
       (${DAY2 + 86_340_000}::BIGINT, 'kraken', 'TAOUSD', 150.0::DOUBLE, 1.0::DOUBLE)
     ) t(timestamp_ms, venue, pair, close, quote_volume)`,
    "ohlcv_1m.parquet",
  );
  await copy(
    `SELECT * FROM (VALUES (0::BIGINT, NULL::BIGINT, '${ALICE}', ${10n * TAO}::BIGINT, 0::BIGINT))
       t(block_number, timestamp_ms, coldkey, free_rao, reserved_rao)`,
    "account_snapshots.parquet",
  );
  await copy(
    `SELECT * FROM (VALUES
       (1::BIGINT, 3::INTEGER, ${DAY0 + 60_000}::BIGINT, '${ALICE}', '${BOB}', ${1n * TAO}::BIGINT, 1::INTEGER, 'ApplyExtrinsic'),
       (2::BIGINT, 3::INTEGER, ${DAY1 + 60_000}::BIGINT, '${ALICE}', '${BOB}', ${3n * TAO}::BIGINT, 1::INTEGER, 'ApplyExtrinsic'),
       (3::BIGINT, 5::INTEGER, ${DAY2 + 60_000}::BIGINT, '${ALICE}', '${CAROL}', ${1n * TAO}::BIGINT, 2::INTEGER, 'ApplyExtrinsic'),
       (3::BIGINT, 7::INTEGER, ${DAY2 + 60_000}::BIGINT, '${ALICE}', '${POOL}', ${1n * TAO}::BIGINT, 3::INTEGER, 'ApplyExtrinsic')
     ) t(block_number, event_index, timestamp_ms, from_coldkey, to_coldkey, amount_rao, extrinsic_index, phase)`,
    "transfers.parquet",
  );
  // Bob stakes his 4 TAO pre-dTAO style: a Withdraw plus a nameless StakeAdded.
  await copy(
    `SELECT * FROM (VALUES
       (3::BIGINT, 1::INTEGER, ${DAY2 + 60_000}::BIGINT, 'withdraw', '${BOB}', ${4n * TAO}::BIGINT, 1::INTEGER, 'ApplyExtrinsic')
     ) t(block_number, event_index, timestamp_ms, kind, coldkey, amount_rao, extrinsic_index, phase)`,
    "balance_events.parquet",
  );
  await copy(
    `SELECT * FROM (VALUES
       (3::BIGINT, 2::INTEGER, ${DAY2 + 60_000}::BIGINT, 'stakeAdded', NULL::VARCHAR, '5Hot', NULL::INTEGER,
        ${4n * TAO}::BIGINT, NULL::UBIGINT, NULL::BIGINT, NULL::VARCHAR, NULL::VARCHAR, NULL::INTEGER, 1::INTEGER, 'ApplyExtrinsic')
     ) t(block_number, event_index, timestamp_ms, kind, coldkey, hotkey, netuid, amount_rao, alpha_amount, fee_rao,
         dest_coldkey, dest_hotkey, dest_netuid, extrinsic_index, phase)`,
    "stake_events.parquet",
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

describe("materializeCostBasis", () => {
  let tempRoot: string;
  let prevDataRoot: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "tao-cost-basis-"));
    prevDataRoot = process.env.DATA_ROOT;
    process.env.DATA_ROOT = join(tempRoot, "data");
  });

  afterEach(() => {
    process.env.DATA_ROOT = prevDataRoot;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("folds genesis, transfers and staking into a daily supply-in-profit row per priced day", async () => {
    await writeSilver();
    const result = await materializeCostBasis({ registryPath: REGISTRY_PATH });
    expect(result?.skipped).toBe(false);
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

  it("skips the rebuild when inputs and parameters are unchanged", async () => {
    await writeSilver();
    await materializeCostBasis({ registryPath: REGISTRY_PATH });
    expect((await materializeCostBasis({ registryPath: REGISTRY_PATH }))?.skipped).toBe(true);
    expect((await materializeCostBasis({ registryPath: REGISTRY_PATH, force: true }))?.skipped).toBe(false);
  });

  it("does nothing without chain silver", async () => {
    expect(await materializeCostBasis({ registryPath: REGISTRY_PATH })).toBeNull();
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

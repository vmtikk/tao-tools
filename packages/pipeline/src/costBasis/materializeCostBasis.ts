import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  applyCostBasisEventTo,
  asColdkey,
  asRao,
  asUsdCents,
  blockCostBasisEvents,
  emptyMappingStats,
  palletIdOf,
  supplyInProfit,
  type BlockMappingStats,
  type ChainCostBasisRow,
  type Coldkey,
  type CostBasisPosition,
  type EmissionBasisRule,
  type EventPhaseName,
  type MetricEntry,
  type StakeEventKind,
  type UsdCents,
} from "@tao-tools/core";
import { withDuckDb } from "../duckdb/session.js";
import { silverDir } from "../paths.js";
import { loadRegistry } from "../registry/loader.js";

/**
 * silver chain tables + silver_ohlcv_1m -> silver/cost_basis_daily.parquet
 * (tao-analytics-plan.md §7.3, Phase 4.2): one row per UTC day with the TAO
 * held in profit at that day's close, out of all TAO held.
 *
 * Why this isn't registry SQL: a weighted-average basis is a sequential fold
 * with per-coldkey stake buckets, moves between coldkeys and alpha shares,
 * which SQL window functions can't express. So the fold runs here, over
 * `@tao-tools/core`'s pure mapper and reducer, and `supply_in_profit_daily`'s
 * registry SQL reads this table. The parameters still live in that registry
 * entry, and are read from it here, so the two can't drift.
 *
 * Prices: every inflow is marked at the 1-minute composite (the registry's
 * own `price_composite_usd` SQL) at or before its block's timestamp, or the
 * first composite minute for anything earlier (`genesis_basis:
 * first_available_price`, `price_source: existing`). Each day's spot is that
 * day's close (`price_composite_usd_daily`'s SQL). Days without a close still
 * get a row, with no spot and no in-profit figure, because the same fold
 * also counts stakers (`wallet_count_staked`), which needs no price.
 */

const METRIC = "supply_in_profit_daily";
const DAY_MS = 86_400_000;
/**
 * Bumped when this module's logic changes, so a cached output from older
 * code is rebuilt even though its inputs are unchanged.
 */
const LOGIC_VERSION = 4;

/** Blocks per silver read. Later history holds ~200 pallet sweep transfers per block. */
const DEFAULT_BLOCKS_PER_READ = 5_000;

/**
 * One UTC day at its close. Every day with a block gets a row, so the counts
 * cover all of chain history. `spotCents` and `inProfitRao` are NULL on days
 * with no composite close (everything before 2024-04-11).
 */
export interface CostBasisDailyRow {
  timestampMs: number;
  spotCents: number | null;
  inProfitRao: bigint | null;
  totalRao: bigint;
  /** Coldkeys holding anything: positive free balance or staked principal. */
  holders: number;
  /** Coldkeys with staked principal > 0 in any subnet (wallet_count_staked, §7.1 series 2). */
  stakers: number;
}

export interface MaterializeCostBasisResult {
  destination: string;
  rowCount: number;
  skipped: boolean;
  stats: BlockMappingStats & { events: number; genesisAccounts: number };
}

export interface MaterializeCostBasisOptions {
  registryPath?: string;
  blocksPerRead?: number;
  /** Rebuild even if inputs and parameters are unchanged. */
  force?: boolean;
  onProgress?: (p: { block: number; maxBlock: number; elapsedMs: number; coldkeys: number }) => void;
}

const SILVER_INPUTS = ["transfers.parquet", "balance_events.parquet", "stake_events.parquet", "account_snapshots.parquet", "ohlcv_1m.parquet"];

function sqlPath(path: string): string {
  return path.replace(/'/g, "''");
}

function emissionRuleOf(entry: MetricEntry): EmissionBasisRule {
  const rule = entry.params.emission_basis;
  if (rule !== "market" && rule !== "zero") {
    throw new Error(`${METRIC}.params.emission_basis must be "market" or "zero", got ${String(rule)}`);
  }
  return rule;
}

function fingerprint(entry: MetricEntry, priceSql: string[]): string {
  const parts = [
    `logic=${LOGIC_VERSION}`,
    `version=${entry.version}`,
    `params=${JSON.stringify(entry.params)}`,
    `prices=${createHash("sha256").update(priceSql.join("\n")).digest("hex").slice(0, 16)}`,
  ];
  for (const file of SILVER_INPUTS) {
    const path = `${silverDir()}/${file}`;
    if (!existsSync(path)) {
      parts.push(`${file}:absent`);
      continue;
    }
    const stat = statSync(path);
    parts.push(`${file}:${stat.size}:${Math.round(stat.mtimeMs)}`);
  }
  return parts.join("|");
}

/** Sorted 1-minute composite prices, looked up at or before a timestamp. */
export class MinutePrices {
  constructor(
    private readonly timestamps: Float64Array,
    private readonly cents: Int32Array,
  ) {
    if (timestamps.length === 0) throw new Error("No composite prices: run the OHLCV silver step first");
  }

  at(timestampMs: number | null): UsdCents {
    const ts = this.timestamps;
    if (timestampMs === null || timestampMs < ts[0]!) return asUsdCents(this.cents[0]!);
    let lo = 0;
    let hi = ts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ts[mid]! <= timestampMs) lo = mid;
      else hi = mid - 1;
    }
    return asUsdCents(this.cents[lo]!);
  }
}

function toCents(value: unknown): number {
  return Math.round(Number(value) * 100);
}

async function loadPrices(
  connection: DuckDBConnection,
  minuteEntry: MetricEntry,
  dailyEntry: MetricEntry,
): Promise<{ minutes: MinutePrices; dailyClose: Map<number, number> }> {
  await connection.run(
    `CREATE OR REPLACE VIEW silver_ohlcv_1m AS SELECT * FROM read_parquet('${sqlPath(silverDir())}/ohlcv_1m.parquet');`,
  );
  await connection.run(`CREATE OR REPLACE TABLE ${minuteEntry.name} AS ${minuteEntry.sql};`);
  const minuteRows = await (await connection.run(
    `SELECT timestamp_ms, value FROM ${minuteEntry.name} WHERE value IS NOT NULL ORDER BY timestamp_ms;`,
  )).getRows();
  const timestamps = new Float64Array(minuteRows.length);
  const cents = new Int32Array(minuteRows.length);
  minuteRows.forEach((row, i) => {
    timestamps[i] = Number(row[0]);
    cents[i] = toCents(row[1]);
  });
  const dailyRows = await (await connection.run(`SELECT timestamp_ms, value FROM (${dailyEntry.sql});`)).getRows();
  const dailyClose = new Map<number, number>();
  for (const row of dailyRows) if (row[1] !== null) dailyClose.set(Number(row[0]), toCents(row[1]));
  return { minutes: new MinutePrices(timestamps, cents), dailyClose };
}

/**
 * One block range of every chain silver row, as mapper rows plus each
 * block's timestamp, in block order.
 */
function rangeQuery(from: number, to: number): string {
  const dir = sqlPath(silverDir());
  const where = `block_number BETWEEN ${from} AND ${to}`;
  return `
    SELECT block_number, event_index, timestamp_ms, extrinsic_index, phase,
           'transfer' AS src, from_coldkey AS a, to_coldkey AS b, NULL AS kind, amount_rao,
           NULL::INTEGER AS netuid, NULL::UBIGINT AS alpha, NULL::BIGINT AS fee,
           NULL::VARCHAR AS dest_coldkey, NULL::INTEGER AS dest_netuid
    FROM read_parquet('${dir}/transfers.parquet') WHERE ${where}
    UNION ALL
    SELECT block_number, event_index, timestamp_ms, extrinsic_index, phase,
           'balance', coldkey, NULL, kind, amount_rao, NULL, NULL, NULL, NULL, NULL
    FROM read_parquet('${dir}/balance_events.parquet') WHERE ${where}
    UNION ALL
    SELECT block_number, event_index, timestamp_ms, extrinsic_index, phase,
           'stake', coldkey, NULL, kind, amount_rao, netuid, alpha_amount, fee_rao, dest_coldkey, dest_netuid
    FROM read_parquet('${dir}/stake_events.parquet') WHERE ${where}
    ORDER BY block_number, event_index;`;
}

function toRow(r: unknown[]): ChainCostBasisRow {
  const base = {
    eventIndex: Number(r[1]),
    extrinsicIndex: r[3] === null ? null : Number(r[3]),
    phase: (r[4] as EventPhaseName | null) ?? null,
  };
  const amount = asRao(BigInt(r[9] as bigint));
  switch (r[5]) {
    case "transfer":
      return { ...base, source: "transfer", from: asColdkey(String(r[6])), to: asColdkey(String(r[7])), amount };
    case "balance":
      return { ...base, source: "balance", kind: r[8] as "deposit" | "withdraw", coldkey: asColdkey(String(r[6])), amount };
    default:
      return {
        ...base,
        source: "stake",
        kind: r[8] as StakeEventKind,
        coldkey: r[6] === null ? null : asColdkey(String(r[6])),
        netuid: r[10] === null ? null : Number(r[10]),
        amount,
        alpha: r[11] === null ? null : BigInt(r[11] as bigint),
        fee: r[12] === null ? null : asRao(BigInt(r[12] as bigint)),
        destColdkey: r[13] === null ? null : asColdkey(String(r[13])),
        destNetuid: r[14] === null ? null : Number(r[14]),
      };
  }
}

export async function materializeCostBasis(opts: MaterializeCostBasisOptions = {}): Promise<MaterializeCostBasisResult | null> {
  const registry = loadRegistry(opts.registryPath);
  const entry = registry.find((e) => e.name === METRIC);
  if (!entry) return null;
  const minuteEntry = registry.find((e) => e.name === "price_composite_usd");
  const dailyEntry = registry.find((e) => e.name === "price_composite_usd_daily");
  if (!minuteEntry || !dailyEntry) throw new Error(`${METRIC} needs price_composite_usd and price_composite_usd_daily in the registry`);
  for (const file of ["transfers.parquet", "balance_events.parquet", "stake_events.parquet", "ohlcv_1m.parquet"]) {
    if (!existsSync(`${silverDir()}/${file}`)) return null;
  }

  const rule = emissionRuleOf(entry);
  const destination = `${silverDir()}/cost_basis_daily.parquet`;
  const metaPath = `${silverDir()}/cost_basis_daily.fingerprint`;
  const print = fingerprint(entry, [minuteEntry.sql, dailyEntry.sql]);
  const stats = { ...emptyMappingStats(), events: 0, genesisAccounts: 0 };
  if (!opts.force && existsSync(destination) && existsSync(metaPath) && readFileSync(metaPath, "utf-8") === print) {
    return { destination, rowCount: -1, skipped: true, stats };
  }

  const blocksPerRead = opts.blocksPerRead ?? DEFAULT_BLOCKS_PER_READ;
  const startedAt = Date.now();

  const rows = await withDuckDb(async (connection) => {
    await connection.run("SET threads=4;");
    const { minutes, dailyClose } = await loadPrices(connection, minuteEntry, dailyEntry);

    const state = new Map<Coldkey, CostBasisPosition>();
    const palletCache = new Map<string, boolean>();
    const isPallet = (coldkey: Coldkey): boolean => {
      let hit = palletCache.get(coldkey);
      if (hit === undefined) {
        hit = palletIdOf(coldkey) !== null;
        palletCache.set(coldkey, hit);
      }
      return hit;
    };

    // Genesis balances (block 0): never credited by any event, so seeded as
    // acquisitions at the first available price (genesis_basis).
    const snapshotsPath = `${silverDir()}/account_snapshots.parquet`;
    if (existsSync(snapshotsPath)) {
      const genesis = await (await connection.run(
        `SELECT coldkey, free_rao + reserved_rao FROM read_parquet('${sqlPath(snapshotsPath)}')
         WHERE block_number = 0 AND free_rao + reserved_rao > 0 ORDER BY coldkey;`,
      )).getRows();
      const firstPrice = minutes.at(null);
      for (const [coldkey, total] of genesis) {
        applyCostBasisEventTo(
          state,
          { kind: "acquire", coldkey: asColdkey(String(coldkey)), amount: asRao(BigInt(total as bigint)), priceCents: firstPrice },
          rule,
        );
        stats.genesisAccounts++;
      }
    }

    const bounds = await (await connection.run(
      `SELECT MIN(block_number), MAX(block_number) FROM read_parquet('${sqlPath(silverDir())}/transfers.parquet');`,
    )).getRows();
    const minBlock = Number(bounds[0]?.[0] ?? 0);
    const maxBlock = Number(bounds[0]?.[1] ?? -1);

    const out: CostBasisDailyRow[] = [];
    let currentDay: number | null = null;
    const closeDay = (day: number): void => {
      const spot = dailyClose.get(day) ?? null;
      // Total supply doesn't depend on the price; in-profit does, so it is
      // only kept on priced days.
      const { inProfit, total } = supplyInProfit(state, asUsdCents(spot ?? 0), isPallet);
      let holders = 0;
      let stakers = 0;
      for (const [coldkey, p] of state) {
        if (isPallet(coldkey)) continue;
        // The reducer deletes a stake position once its principal reaches
        // zero, so a non-empty map means principal > 0 somewhere.
        const staked = p.stakes.size > 0;
        if (staked) stakers++;
        if (staked || p.liquid > 0n) holders++;
      }
      out.push({
        timestampMs: day,
        spotCents: spot,
        inProfitRao: spot === null ? null : inProfit,
        totalRao: total,
        holders,
        stakers,
      });
    };

    for (let from = minBlock; from <= maxBlock; from += blocksPerRead) {
      const to = Math.min(from + blocksPerRead - 1, maxBlock);
      const raw = await (await connection.run(rangeQuery(from, to))).getRows();
      let i = 0;
      while (i < raw.length) {
        const block = raw[i]![0];
        const timestampMs = raw[i]![2] === null ? null : Number(raw[i]![2]);
        const blockRows: ChainCostBasisRow[] = [];
        while (i < raw.length && raw[i]![0] === block) blockRows.push(toRow(raw[i++]!));

        if (timestampMs !== null) {
          const day = Math.floor(timestampMs / DAY_MS) * DAY_MS;
          if (currentDay !== null && day > currentDay) closeDay(currentDay);
          if (currentDay === null || day > currentDay) currentDay = day;
        }
        const events = blockCostBasisEvents(blockRows, minutes.at(timestampMs), stats, palletCache);
        for (const event of events) applyCostBasisEventTo(state, event, rule);
        stats.events += events.length;
      }
      opts.onProgress?.({ block: to, maxBlock, elapsedMs: Date.now() - startedAt, coldkeys: state.size });
    }
    if (currentDay !== null) closeDay(currentDay);

    await connection.run(
      `CREATE OR REPLACE TABLE cost_basis_daily (timestamp_ms BIGINT, spot_cents INTEGER, in_profit_rao BIGINT, total_rao BIGINT, holders INTEGER, stakers INTEGER);`,
    );
    for (let k = 0; k < out.length; k += 1_000) {
      const values = out
        .slice(k, k + 1_000)
        .map(
          (r) =>
            `(${r.timestampMs}, ${r.spotCents ?? "NULL"}, ${r.inProfitRao ?? "NULL"}, ${r.totalRao}, ${r.holders}, ${r.stakers})`,
        )
        .join(",");
      await connection.run(`INSERT INTO cost_basis_daily VALUES ${values};`);
    }
    await connection.run(
      `COPY (SELECT * FROM cost_basis_daily ORDER BY timestamp_ms) TO '${sqlPath(destination)}' (FORMAT PARQUET);`,
    );
    return out;
  });

  writeFileSync(metaPath, print);
  return { destination, rowCount: rows.length, skipped: false, stats };
}

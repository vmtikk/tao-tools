import { createHash } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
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
import {
  addDigests,
  loadCheckpoint,
  readCheckpointMeta,
  saveCheckpoint,
  writeDailyRows,
  CHECKPOINT_FORMAT,
  type Checkpoint,
  type CheckpointMeta,
  type CostBasisDailyRow,
  type FoldStats,
  type SilverDigest,
} from "./checkpoint.js";

export type { CostBasisDailyRow } from "./checkpoint.js";

/**
 * silver chain tables + silver_ohlcv_1m -> silver/cost_basis_daily.parquet
 * (tao-analytics-plan.md §7.3, Phase 4.2): one row per UTC day with the TAO
 * held in profit at that day's close, out of all TAO held, plus the holder
 * and staker counts.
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
 *
 * Incremental: a full fold is ~80 min at 9.6M blocks, so each run saves the
 * state at the end of the last complete day (see ./checkpoint.ts) and the
 * next run resumes from there when nothing before it has changed. The
 * output is rebuilt from the checkpoint's rows plus the new ones on every
 * run, so it never depends on an earlier output file.
 */

const METRIC = "supply_in_profit_daily";
const DAY_MS = 86_400_000;
/**
 * Bumped when this module's or the mapper's/reducer's logic changes, so a
 * checkpoint from older code is discarded and the fold restarts.
 */
const LOGIC_VERSION = 4;

/** Blocks per silver read. Later history holds ~200 pallet sweep transfers per block. */
const DEFAULT_BLOCKS_PER_READ = 5_000;

export interface MaterializeCostBasisResult {
  destination: string;
  rowCount: number;
  /** `resumed`: folded only the blocks after a valid checkpoint. */
  mode: "full" | "resumed";
  /** Why a full fold ran, or null when resumed. */
  reason: string | null;
  /** Blocks folded in this run. */
  fromBlock: number;
  toBlock: number;
  /** The checkpoint left on disk after the run, if any. */
  checkpoint: { block: number; day: number } | null;
  stats: FoldStats;
  /** Set when `verify` was requested: a fold from genesis matched the output exactly. */
  verified?: boolean;
}

export interface MaterializeCostBasisOptions {
  registryPath?: string;
  blocksPerRead?: number;
  /** Ignore any checkpoint and fold from genesis. */
  full?: boolean;
  /**
   * After the run, also fold from genesis in memory and require the exact
   * same rows and statistics. Throws on any difference. Costs a full fold.
   */
  verify?: boolean;
  /**
   * Fold only up to this block, as if silver ended there. For checking
   * resumes against real data: stop weeks back, then resume to the tip.
   */
  untilBlock?: number;
  onProgress?: (p: { block: number; maxBlock: number; elapsedMs: number; coldkeys: number }) => void;
}

const REQUIRED_SILVER = ["transfers.parquet", "balance_events.parquet", "stake_events.parquet", "ohlcv_1m.parquet"];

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

/** Everything about the code and parameters a checkpoint depends on, other than its inputs. */
function configOf(entry: MetricEntry, priceSql: string[]): string {
  return [
    `logic=${LOGIC_VERSION}`,
    `version=${entry.version}`,
    `params=${JSON.stringify(entry.params)}`,
    `prices=${createHash("sha256").update(priceSql.join("\n")).digest("hex").slice(0, 16)}`,
  ].join("|");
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

  /**
   * Feeds every minute before `endMs` (timestamps and the cents the fold
   * uses, not the raw floats) into `hash`: all a fold up to `endMs` could
   * have read, the first minute (the genesis basis) included.
   */
  hashBefore(endMs: number, hash: ReturnType<typeof createHash>): void {
    let n = 0;
    while (n < this.timestamps.length && this.timestamps[n]! < endMs) n++;
    hash.update(Buffer.from(this.timestamps.buffer, this.timestamps.byteOffset, n * 8));
    hash.update(Buffer.from(this.cents.buffer, this.cents.byteOffset, n * 4));
  }
}

interface Prices {
  minutes: MinutePrices;
  dailyClose: Map<number, number>;
}

/** Digest of the prices a fold through the close of `day` could have used. */
function priceDigest(prices: Prices, day: number): string {
  const hash = createHash("sha256");
  prices.minutes.hashBefore(day + DAY_MS, hash);
  const closes = [...prices.dailyClose].filter(([d]) => d <= day).sort((a, b) => a[0] - b[0]);
  hash.update(JSON.stringify(closes));
  return hash.digest("hex");
}

function toCents(value: unknown): number {
  return Math.round(Number(value) * 100);
}

async function loadPrices(connection: DuckDBConnection, minuteEntry: MetricEntry, dailyEntry: MetricEntry): Promise<Prices> {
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

/** Every chain silver row the fold reads in `where`, as mapper columns, unordered. */
function silverRowsQuery(where: string): string {
  const dir = sqlPath(silverDir());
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
    FROM read_parquet('${dir}/stake_events.parquet') WHERE ${where}`;
}

/**
 * Digest of exactly the silver rows the fold reads for blocks in
 * [from, to]: every column it uses, hashed per row and summed, so it is
 * order-independent and adds up across ranges.
 */
async function silverDigest(connection: DuckDBConnection, from: number, to: number): Promise<SilverDigest> {
  if (to < from) return { count: 0n, hashSum: 0n };
  const rows = await (await connection.run(
    `SELECT count(*), COALESCE(sum(hash(block_number, event_index, timestamp_ms, extrinsic_index, phase, src, a, b, kind,
            amount_rao, netuid, alpha, fee, dest_coldkey, dest_netuid)), 0)
     FROM (${silverRowsQuery(`block_number BETWEEN ${from} AND ${to}`)});`,
  )).getRows();
  return { count: BigInt(rows[0]![0] as bigint), hashSum: BigInt(rows[0]![1] as bigint) };
}

const GENESIS_QUERY = (path: string) =>
  `SELECT coldkey, free_rao + reserved_rao FROM read_parquet('${sqlPath(path)}')
   WHERE block_number = 0 AND free_rao + reserved_rao > 0 ORDER BY coldkey`;

async function genesisDigest(connection: DuckDBConnection): Promise<string> {
  const path = `${silverDir()}/account_snapshots.parquet`;
  if (!existsSync(path)) return "none";
  const rows = await (await connection.run(
    `SELECT count(*), COALESCE(sum(hash(coldkey, total)), 0) FROM (${GENESIS_QUERY(path)}) t(coldkey, total);`,
  )).getRows();
  return `${String(rows[0]![0])}:${String(rows[0]![1])}`;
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

interface FoldContext {
  connection: DuckDBConnection;
  prices: Prices;
  rule: EmissionBasisRule;
  blocksPerRead: number;
  onProgress?: MaterializeCostBasisOptions["onProgress"];
}

interface FoldStart {
  state: Map<Coldkey, CostBasisPosition>;
  rows: CostBasisDailyRow[];
  stats: FoldStats;
  fromBlock: number;
  /** The day whose row `rows` already ends with (a checkpoint's), or null from genesis. */
  closedDay: number | null;
}

interface FoldResult {
  rows: CostBasisDailyRow[];
  stats: FoldStats;
  /** State at the end of the last complete day folded, if this run reached a new one. */
  checkpoint: { state: Map<Coldkey, CostBasisPosition>; rows: CostBasisDailyRow[]; block: number; day: number; stats: FoldStats } | null;
}

/**
 * Folds blocks [start.fromBlock, maxBlock] onto `start`. `lastDay` is the UTC
 * day of `maxBlock`, the one day that may be incomplete: on entering it, the
 * state at the close of the day before is captured as the checkpoint. The
 * reducer never mutates a position in place (it replaces them), so a
 * shallow copy of the map is a true snapshot.
 */
async function fold(ctx: FoldContext, start: FoldStart, maxBlock: number, lastDay: number): Promise<FoldResult> {
  const { connection, prices, rule } = ctx;
  const startedAt = Date.now();
  const state = start.state;
  const out = start.rows;
  const stats = start.stats;
  const palletCache = new Map<string, boolean>();
  const isPallet = (coldkey: Coldkey): boolean => {
    let hit = palletCache.get(coldkey);
    if (hit === undefined) {
      hit = palletIdOf(coldkey) !== null;
      palletCache.set(coldkey, hit);
    }
    return hit;
  };

  const closeDay = (day: number): void => {
    const spot = prices.dailyClose.get(day) ?? null;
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
    out.push({ timestampMs: day, spotCents: spot, inProfitRao: spot === null ? null : inProfit, totalRao: total, holders, stakers });
  };

  let checkpoint: FoldResult["checkpoint"] = null;
  let currentDay: number | null = start.closedDay;
  let currentClosed = start.closedDay !== null;
  let lastFolded = start.fromBlock - 1;

  for (let from = start.fromBlock; from <= maxBlock; from += ctx.blocksPerRead) {
    const to = Math.min(from + ctx.blocksPerRead - 1, maxBlock);
    const raw = await (await connection.run(
      `${silverRowsQuery(`block_number BETWEEN ${from} AND ${to}`)} ORDER BY block_number, event_index;`,
    )).getRows();
    let i = 0;
    while (i < raw.length) {
      const block = raw[i]![0];
      const timestampMs = raw[i]![2] === null ? null : Number(raw[i]![2]);
      const blockRows: ChainCostBasisRow[] = [];
      while (i < raw.length && raw[i]![0] === block) blockRows.push(toRow(raw[i++]!));

      if (timestampMs !== null) {
        const day = Math.floor(timestampMs / DAY_MS) * DAY_MS;
        if (currentDay === null) {
          currentDay = day;
        } else if (day > currentDay) {
          if (!currentClosed) closeDay(currentDay);
          if (day === lastDay) {
            checkpoint = { state: new Map(state), rows: out.slice(), block: lastFolded, day: currentDay, stats: { ...stats } };
          }
          currentDay = day;
          currentClosed = false;
        }
      }
      const events = blockCostBasisEvents(blockRows, prices.minutes.at(timestampMs), stats, palletCache);
      for (const event of events) applyCostBasisEventTo(state, event, rule);
      stats.events += events.length;
      lastFolded = Number(block);
    }
    ctx.onProgress?.({ block: to, maxBlock, elapsedMs: Date.now() - startedAt, coldkeys: state.size });
  }
  if (currentDay !== null && !currentClosed) closeDay(currentDay);
  return { rows: out, stats, checkpoint };
}

/** A fold from genesis: the genesis balances seeded, then every block. */
async function genesisStart(connection: DuckDBConnection, prices: Prices, rule: EmissionBasisRule, minBlock: number): Promise<FoldStart> {
  const state = new Map<Coldkey, CostBasisPosition>();
  const stats: FoldStats = { ...emptyMappingStats(), events: 0, genesisAccounts: 0 };
  // Genesis balances (block 0): never credited by any event, so seeded as
  // acquisitions at the first available price (genesis_basis).
  const snapshotsPath = `${silverDir()}/account_snapshots.parquet`;
  if (existsSync(snapshotsPath)) {
    const genesis = await (await connection.run(`${GENESIS_QUERY(snapshotsPath)};`)).getRows();
    const firstPrice = prices.minutes.at(null);
    for (const [coldkey, total] of genesis) {
      applyCostBasisEventTo(
        state,
        { kind: "acquire", coldkey: asColdkey(String(coldkey)), amount: asRao(BigInt(total as bigint)), priceCents: firstPrice },
        rule,
      );
      stats.genesisAccounts++;
    }
  }
  return { state, rows: [], stats, fromBlock: minBlock, closedDay: null };
}

/**
 * Why `meta` can't be resumed from, or null if it can. Checks in order of
 * cost, and the silver digest last (it scans every silver row up to the
 * checkpoint).
 */
async function invalidReason(
  connection: DuckDBConnection,
  meta: CheckpointMeta,
  config: string,
  prices: Prices,
  maxBlock: number,
): Promise<string | null> {
  if (meta.config !== config) return "the fold's code or parameters changed";
  if (meta.block > maxBlock) return `silver now ends at block ${maxBlock}, before the checkpoint (${meta.block})`;
  if (priceDigest(prices, meta.day) !== meta.prices) return "prices up to the checkpoint changed";
  if ((await genesisDigest(connection)) !== meta.silver.genesis) return "the genesis balances changed";
  const silver = await silverDigest(connection, 0, meta.block);
  if (silver.count.toString() !== meta.silver.count || silver.hashSum.toString() !== meta.silver.hashSum) {
    return "silver rows up to the checkpoint changed";
  }
  return null;
}

function rowsEqual(a: readonly CostBasisDailyRow[], b: readonly CostBasisDailyRow[]): string | null {
  if (a.length !== b.length) return `${a.length} rows vs ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.timestampMs !== y.timestampMs ||
      x.spotCents !== y.spotCents ||
      x.inProfitRao !== y.inProfitRao ||
      x.totalRao !== y.totalRao ||
      x.holders !== y.holders ||
      x.stakers !== y.stakers
    ) {
      const show = (r: CostBasisDailyRow) => JSON.stringify(r, (_, v) => (typeof v === "bigint" ? v.toString() : v));
      return `row ${i} differs: ${show(x)} vs ${show(y)}`;
    }
  }
  return null;
}

export async function materializeCostBasis(opts: MaterializeCostBasisOptions = {}): Promise<MaterializeCostBasisResult | null> {
  const registry = loadRegistry(opts.registryPath);
  const entry = registry.find((e) => e.name === METRIC);
  if (!entry) return null;
  const minuteEntry = registry.find((e) => e.name === "price_composite_usd");
  const dailyEntry = registry.find((e) => e.name === "price_composite_usd_daily");
  if (!minuteEntry || !dailyEntry) throw new Error(`${METRIC} needs price_composite_usd and price_composite_usd_daily in the registry`);
  for (const file of REQUIRED_SILVER) {
    if (!existsSync(`${silverDir()}/${file}`)) return null;
  }

  const rule = emissionRuleOf(entry);
  const config = configOf(entry, [minuteEntry.sql, dailyEntry.sql]);
  const destination = `${silverDir()}/cost_basis_daily.parquet`;
  const checkpointDir = `${silverDir()}/cost_basis_state`;
  // The mtime fingerprint used before checkpoints; its job is the checkpoint's now.
  rmSync(`${silverDir()}/cost_basis_daily.fingerprint`, { force: true });

  return withDuckDb(async (connection) => {
    await connection.run("SET threads=4;");
    const prices = await loadPrices(connection, minuteEntry, dailyEntry);
    const bounds = await (await connection.run(
      `SELECT MIN(block_number), MAX(block_number) FROM read_parquet('${sqlPath(silverDir())}/transfers.parquet');`,
    )).getRows();
    const minBlock = Number(bounds[0]?.[0] ?? 0);
    const maxBlock = Math.min(Number(bounds[0]?.[1] ?? -1), opts.untilBlock ?? Number.POSITIVE_INFINITY);
    // The day of the last block folded: the one day that may be incomplete.
    // Block timestamps only increase, so the latest at or before maxBlock is it.
    const lastTs = await (await connection.run(
      `SELECT MAX(timestamp_ms) FROM read_parquet('${sqlPath(silverDir())}/transfers.parquet') WHERE block_number <= ${maxBlock};`,
    )).getRows();
    const lastDay = lastTs[0]?.[0] == null ? Number.POSITIVE_INFINITY : Math.floor(Number(lastTs[0][0]) / DAY_MS) * DAY_MS;

    // Resume from the checkpoint if it is still valid.
    let start: FoldStart | null = null;
    let reason: string | null = null;
    let previous: Checkpoint | null = null;
    const meta = opts.full ? null : readCheckpointMeta(checkpointDir);
    if (opts.full) reason = "forced";
    else if (!meta) reason = "no checkpoint";
    else {
      reason = await invalidReason(connection, meta, config, prices, maxBlock);
      if (reason === null) {
        previous = await loadCheckpoint(connection, checkpointDir, meta);
        start = {
          state: previous.state,
          rows: previous.rows,
          stats: { ...meta.stats },
          fromBlock: meta.block + 1,
          closedDay: meta.day,
        };
      }
    }
    start ??= await genesisStart(connection, prices, rule, minBlock);
    const fromBlock = start.fromBlock;

    const ctx: FoldContext = { connection, prices, rule, blocksPerRead: opts.blocksPerRead ?? DEFAULT_BLOCKS_PER_READ, onProgress: opts.onProgress };
    const result = await fold(ctx, start, maxBlock, lastDay);

    const tmp = `${destination}.tmp`;
    await writeDailyRows(connection, result.rows, tmp);
    renameSync(tmp, destination);

    let kept: { block: number; day: number } | null = previous ? { block: previous.meta.block, day: previous.meta.day } : null;
    // A resumed run whose first new block already opens the last day captures
    // the previous checkpoint again; it is still on disk, so leave it.
    if (result.checkpoint && result.checkpoint.block !== previous?.meta.block) {
      const cp = result.checkpoint;
      // Digests add up across ranges: extend the previous checkpoint's by the
      // blocks folded since, rather than rescanning from genesis.
      const base: SilverDigest = previous
        ? { count: BigInt(previous.meta.silver.count), hashSum: BigInt(previous.meta.silver.hashSum) }
        : { count: 0n, hashSum: 0n };
      const silver = addDigests(base, await silverDigest(connection, previous ? previous.meta.block + 1 : 0, cp.block));
      await saveCheckpoint(connection, checkpointDir, {
        meta: {
          format: CHECKPOINT_FORMAT,
          config,
          block: cp.block,
          day: cp.day,
          silver: { count: silver.count.toString(), hashSum: silver.hashSum.toString(), genesis: await genesisDigest(connection) },
          prices: priceDigest(prices, cp.day),
          stats: cp.stats,
          savedAt: new Date().toISOString(),
        },
        state: cp.state,
        rows: cp.rows,
      });
      kept = { block: cp.block, day: cp.day };
    }

    let verified: boolean | undefined;
    if (opts.verify) {
      const fresh = await fold(ctx, await genesisStart(connection, prices, rule, minBlock), maxBlock, lastDay);
      const diff = rowsEqual(result.rows, fresh.rows);
      if (diff) throw new Error(`Cost-basis verification failed: the ${start.closedDay === null ? "full" : "resumed"} run and a fold from genesis differ (${diff})`);
      if (JSON.stringify(result.stats) !== JSON.stringify(fresh.stats)) {
        throw new Error(`Cost-basis verification failed: statistics differ (${JSON.stringify(result.stats)} vs ${JSON.stringify(fresh.stats)})`);
      }
      verified = true;
    }

    return {
      destination,
      rowCount: result.rows.length,
      mode: start.closedDay === null ? "full" : "resumed",
      reason: start.closedDay === null ? reason : null,
      fromBlock,
      toBlock: maxBlock,
      checkpoint: kept,
      stats: result.stats,
      verified,
    } satisfies MaterializeCostBasisResult;
  });
}

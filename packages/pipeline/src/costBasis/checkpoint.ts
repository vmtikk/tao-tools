import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  asColdkey,
  asRao,
  type BlockMappingStats,
  type Coldkey,
  type CostBasisPosition,
  type StakePosition,
} from "@tao-tools/core";

/**
 * The saved state of the cost-basis fold at the end of one UTC day, so the
 * next run folds only the blocks after it instead of all of chain history.
 *
 * A checkpoint is only valid while everything that went into it is
 * unchanged, so it carries what is needed to tell:
 * - `config`: the fold's logic version, the registry entry's version and
 *   parameters, and the price SQL. Compared as a string.
 * - `silver`: a digest of every silver row the fold read up to `block`
 *   (count + sum of row hashes, plus the genesis seed). Recomputed from
 *   silver on every resume, so a rebuilt or repaired silver below the
 *   checkpoint is caught.
 * - `prices`: a digest of the minute prices and daily closes the fold could
 *   have used up to the end of `day`. A price backfill into that range is
 *   caught.
 * Any difference, or anything unreadable, means a fold from genesis. The
 * checkpoint never decides it is "probably fine".
 *
 * On disk it is a directory, swapped in whole with renames so a crash
 * can't leave a half-written one: `meta.json` (written last), and the
 * positions, stake positions and daily rows up to `day` as Parquet. Costs
 * are cent·rao and exceed int64, hence HUGEINT.
 */

export const CHECKPOINT_FORMAT = 1;

export type FoldStats = BlockMappingStats & { events: number; genesisAccounts: number };

/** One UTC day at its close, as in silver/cost_basis_daily.parquet. */
export interface CostBasisDailyRow {
  timestampMs: number;
  /** NULL on days with no composite close (everything before 2024-04-11). */
  spotCents: number | null;
  /** NULL exactly when `spotCents` is. */
  inProfitRao: bigint | null;
  totalRao: bigint;
  /** Coldkeys holding anything: positive free balance or staked principal. */
  holders: number;
  /** Coldkeys with staked principal > 0 in any subnet (wallet_count_staked, §7.1 series 2). */
  stakers: number;
}

/** Order-independent digest of a set of silver rows. Additive across disjoint block ranges. */
export interface SilverDigest {
  count: bigint;
  hashSum: bigint;
}

export interface CheckpointMeta {
  format: number;
  config: string;
  /** Last block folded into the state: the last block of `day`. */
  block: number;
  /** UTC day (ms) whose close is the last of `rows`. */
  day: number;
  silver: { count: string; hashSum: string; genesis: string };
  prices: string;
  stats: FoldStats;
  savedAt: string;
}

export interface Checkpoint {
  meta: CheckpointMeta;
  state: Map<Coldkey, CostBasisPosition>;
  rows: CostBasisDailyRow[];
}

function sqlPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/'/g, "''");
}

export function addDigests(a: SilverDigest, b: SilverDigest): SilverDigest {
  return { count: a.count + b.count, hashSum: a.hashSum + b.hashSum };
}

/** Removes leftovers of an interrupted save (temporary and replaced directories). */
function cleanLeftovers(dir: string): void {
  const parent = dir.replace(/[\\/][^\\/]+$/, "");
  const base = dir.slice(parent.length + 1);
  if (!existsSync(parent)) return;
  for (const name of readdirSync(parent)) {
    if (name.startsWith(`${base}.tmp-`) || name.startsWith(`${base}.old-`)) {
      rmSync(`${parent}/${name}`, { recursive: true, force: true });
    }
  }
}

export async function writeDailyRows(connection: DuckDBConnection, rows: readonly CostBasisDailyRow[], path: string): Promise<void> {
  await connection.run(
    `CREATE OR REPLACE TEMP TABLE cb_rows (timestamp_ms BIGINT, spot_cents INTEGER, in_profit_rao BIGINT, total_rao BIGINT, holders INTEGER, stakers INTEGER);`,
  );
  const a = await connection.createAppender("cb_rows");
  for (const r of rows) {
    a.appendBigInt(BigInt(r.timestampMs));
    if (r.spotCents === null) a.appendNull();
    else a.appendInteger(r.spotCents);
    if (r.inProfitRao === null) a.appendNull();
    else a.appendBigInt(r.inProfitRao);
    a.appendBigInt(r.totalRao);
    a.appendInteger(r.holders);
    a.appendInteger(r.stakers);
    a.endRow();
  }
  a.closeSync();
  await connection.run(`COPY (SELECT * FROM cb_rows ORDER BY timestamp_ms) TO '${sqlPath(path)}' (FORMAT PARQUET);`);
  await connection.run("DROP TABLE cb_rows;");
}

async function readDailyRows(connection: DuckDBConnection, path: string): Promise<CostBasisDailyRow[]> {
  const raw = await (await connection.run(
    `SELECT timestamp_ms, spot_cents, in_profit_rao, total_rao, holders, stakers FROM read_parquet('${sqlPath(path)}') ORDER BY timestamp_ms;`,
  )).getRows();
  return raw.map((r) => ({
    timestampMs: Number(r[0]),
    spotCents: r[1] === null ? null : Number(r[1]),
    inProfitRao: r[2] === null ? null : BigInt(r[2] as bigint),
    totalRao: BigInt(r[3] as bigint),
    holders: Number(r[4]),
    stakers: Number(r[5]),
  }));
}

/**
 * Writes `checkpoint` as `dir`, replacing any checkpoint there. Everything
 * is written into a fresh sibling directory first, `meta.json` last, and
 * only then swapped in, so `dir` is always either the old checkpoint, the
 * new one, or absent (which just means a fold from genesis next time).
 */
export async function saveCheckpoint(connection: DuckDBConnection, dir: string, checkpoint: Checkpoint): Promise<void> {
  cleanLeftovers(dir);
  const tmp = `${dir}.tmp-${randomUUID()}`;
  mkdirSync(tmp, { recursive: true });

  await connection.run("CREATE OR REPLACE TEMP TABLE cb_positions (coldkey VARCHAR, liquid BIGINT, liquid_cost HUGEINT);");
  await connection.run(
    "CREATE OR REPLACE TEMP TABLE cb_stakes (coldkey VARCHAR, stake_key VARCHAR, principal BIGINT, cost HUGEINT, alpha HUGEINT);",
  );
  const positions = await connection.createAppender("cb_positions");
  const stakes = await connection.createAppender("cb_stakes");
  for (const [coldkey, p] of checkpoint.state) {
    positions.appendVarchar(coldkey);
    positions.appendBigInt(p.liquid);
    positions.appendHugeInt(p.liquidCost);
    positions.endRow();
    for (const [key, s] of p.stakes) {
      stakes.appendVarchar(coldkey);
      stakes.appendVarchar(key);
      stakes.appendBigInt(s.principal);
      stakes.appendHugeInt(s.cost);
      stakes.appendHugeInt(s.alpha);
      stakes.endRow();
    }
  }
  positions.closeSync();
  stakes.closeSync();
  await connection.run(`COPY cb_positions TO '${sqlPath(`${tmp}/positions.parquet`)}' (FORMAT PARQUET);`);
  await connection.run(`COPY cb_stakes TO '${sqlPath(`${tmp}/stakes.parquet`)}' (FORMAT PARQUET);`);
  await connection.run("DROP TABLE cb_positions; DROP TABLE cb_stakes;");
  await writeDailyRows(connection, checkpoint.rows, `${tmp}/rows.parquet`);
  writeFileSync(`${tmp}/meta.json`, JSON.stringify(checkpoint.meta, null, 2));

  const old = `${dir}.old-${randomUUID()}`;
  if (existsSync(dir)) renameSync(dir, old);
  renameSync(tmp, dir);
  rmSync(old, { recursive: true, force: true });
}

/** Reads only `meta.json`, or null if there is no complete checkpoint. */
export function readCheckpointMeta(dir: string): CheckpointMeta | null {
  cleanLeftovers(dir);
  const path = `${dir}/meta.json`;
  if (!existsSync(path)) return null;
  try {
    const meta = JSON.parse(readFileSync(path, "utf-8")) as CheckpointMeta;
    return meta.format === CHECKPOINT_FORMAT ? meta : null;
  } catch {
    return null;
  }
}

/** Loads the state and rows behind `meta`, which the caller has already validated. */
export async function loadCheckpoint(connection: DuckDBConnection, dir: string, meta: CheckpointMeta): Promise<Checkpoint> {
  const state = new Map<Coldkey, CostBasisPosition>();
  const stakesBy = new Map<string, Map<string, StakePosition>>();
  const stakeRows = await (await connection.run(
    `SELECT coldkey, stake_key, principal, cost, alpha FROM read_parquet('${sqlPath(`${dir}/stakes.parquet`)}');`,
  )).getRows();
  for (const r of stakeRows) {
    const coldkey = String(r[0]);
    let m = stakesBy.get(coldkey);
    if (!m) stakesBy.set(coldkey, (m = new Map()));
    m.set(String(r[1]), { principal: asRao(BigInt(r[2] as bigint)), cost: BigInt(r[3] as bigint), alpha: BigInt(r[4] as bigint) });
  }
  const positionRows = await (await connection.run(
    `SELECT coldkey, liquid, liquid_cost FROM read_parquet('${sqlPath(`${dir}/positions.parquet`)}');`,
  )).getRows();
  for (const r of positionRows) {
    const coldkey = String(r[0]);
    state.set(asColdkey(coldkey), {
      liquid: asRao(BigInt(r[1] as bigint)),
      liquidCost: BigInt(r[2] as bigint),
      stakes: stakesBy.get(coldkey) ?? new Map(),
    });
  }
  return { meta, state, rows: await readDailyRows(connection, `${dir}/rows.parquet`) };
}

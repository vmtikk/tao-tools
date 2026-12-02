import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  asUsdCents,
  blockCostBasisEvents,
  emptyMappingStats,
  type ChainCostBasisRow,
} from "@tao-tools/core";
import { buildRegistry, decodeChainEventsForBlock } from "../src/chain/decodeEvents.js";

/**
 * Contract test for Phase 4.2's silver -> cost-basis mapping on every real
 * block recorded from bronze: decode exactly as silver does, then map. Each
 * stake event must find its free-balance leg or its move partner. An
 * unmatched one would mean a runtime's staking shape the mapper doesn't know.
 */
const fixtureDir = join(import.meta.dirname, "..", "..", "..", "fixtures", "chain");
const read = (name: string) => JSON.parse(readFileSync(join(fixtureDir, name), "utf-8"));
const blocks = {
  ...(read("blocks-stake-events.json") as Record<string, { blockNumber: number; eventsHex: string }>),
  ...(read("blocks-dtao-stake-events.json") as Record<string, { blockNumber: number; eventsHex: string; specVersion: number }>),
};
const registries = new Map<number, ReturnType<typeof buildRegistry>>();

function rowsFor(key: string): ChainCostBasisRow[] {
  const block = blocks[key]! as { blockNumber: number; eventsHex: string; specVersion?: number };
  const spec = block.specVersion ?? 101;
  if (!registries.has(spec)) registries.set(spec, buildRegistry(read(`metadata-specVersion${spec}.json`).metadataHex));
  const decoded = decodeChainEventsForBlock(registries.get(spec)!, block.eventsHex, block.blockNumber);
  const where = (eventIndex: number) => {
    const phase = decoded.phases[eventIndex]!;
    return { eventIndex, extrinsicIndex: phase.extrinsicIndex, phase: phase.phase };
  };
  const rows: ChainCostBasisRow[] = [];
  for (const e of decoded.balanceEvents) {
    rows.push(
      e.kind === "transfer"
        ? { ...where(e.eventIndex), source: "transfer", from: e.from, to: e.to, amount: e.amount }
        : { ...where(e.eventIndex), source: "balance", kind: e.kind, coldkey: e.coldkey, amount: e.amount },
    );
  }
  for (const e of decoded.stakeEvents) {
    rows.push({
      ...where(e.eventIndex),
      source: "stake",
      kind: e.kind,
      coldkey: e.coldkey,
      netuid: e.netuid,
      amount: e.amount,
      alpha: e.alpha,
      fee: e.fee,
      destColdkey: e.destColdkey,
      destNetuid: e.destNetuid,
    });
  }
  return rows;
}

describe("cost-basis mapping of real blocks (contract)", () => {
  it.each(Object.keys(blocks))("%s: every stake event finds its leg or move partner", (key) => {
    const stats = emptyMappingStats();
    const events = blockCostBasisEvents(rowsFor(key), asUsdCents(10_000), stats);
    expect(stats.stakesUnmatched).toBe(0);
    expect(stats.stakesMatched + stats.moves).toBeGreaterThan(0);
    // No staking leg leaks through as a sale or a purchase at market.
    const staked = events.filter((e) => e.kind === "stake" || e.kind === "unstake" || e.kind === "moveStake");
    expect(staked.length).toBe(stats.stakesMatched + stats.moves);
  });
});

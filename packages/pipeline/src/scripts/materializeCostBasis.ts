import { loadEnvFile } from "@tao-tools/ingest";
import { materializeCostBasis } from "../costBasis/materializeCostBasis.js";

/**
 * Standalone run of the supply-in-profit cost-basis fold (Phase 4.2).
 * `pipeline:materialize` runs the same step and skips it when nothing
 * changed; this always rebuilds. Needs a large heap at full chain scale:
 * NODE_OPTIONS=--max-old-space-size=4096.
 */
async function main(): Promise<void> {
  loadEnvFile();
  const result = await materializeCostBasis({
    force: true,
    onProgress: ({ block, maxBlock, elapsedMs, coldkeys }) => {
      if (Math.floor(block / 100_000) === Math.floor((block - 5_000) / 100_000) && block !== maxBlock) return;
      console.log(
        `  block ${block}/${maxBlock} (${((block / maxBlock) * 100).toFixed(1)}%), ${coldkeys} coldkeys, ` +
          `${(elapsedMs / 1000).toFixed(0)}s, heap ${(process.memoryUsage().heapUsed / 2 ** 20).toFixed(0)}MB`,
      );
    },
  });
  if (!result) {
    console.log("Cost basis: no supply_in_profit_daily registry entry or no chain silver yet, nothing to do");
    return;
  }
  console.log(`Cost basis: ${result.rowCount} days -> ${result.destination}`);
  console.log(`  ${JSON.stringify(result.stats)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

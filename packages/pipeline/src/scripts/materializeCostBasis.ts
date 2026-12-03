import { loadEnvFile } from "@tao-tools/ingest";
import { materializeCostBasis } from "../costBasis/materializeCostBasis.js";

/**
 * Standalone run of the supply-in-profit cost-basis fold (Phase 4.2), the
 * same step `pipeline:materialize` runs, but printing the mapping
 * statistics. Resumes from the saved checkpoint when it is still valid.
 *
 *   --full    ignore the checkpoint and fold from genesis (~80 min at 9.6M blocks)
 *   --verify  after the run, fold from genesis in memory too and fail unless
 *             the output is identical (a full fold's time on top)
 *   --until-block N  fold only up to block N, as if silver ended there (to
 *             leave a checkpoint weeks back and test a resume on real data)
 *
 * Needs a large heap at full chain scale: NODE_OPTIONS=--max-old-space-size=4096.
 */
async function main(): Promise<void> {
  loadEnvFile();
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const until = argv.indexOf("--until-block");
  const result = await materializeCostBasis({
    full: args.has("--full"),
    verify: args.has("--verify"),
    untilBlock: until >= 0 ? Number(argv[until + 1]) : undefined,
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
  const how = result.mode === "resumed" ? "resumed from the checkpoint" : `full fold (${result.reason})`;
  console.log(`Cost basis: ${how}, blocks ${result.fromBlock}-${result.toBlock}; ${result.rowCount} days -> ${result.destination}`);
  if (result.checkpoint) {
    console.log(`  checkpoint: block ${result.checkpoint.block}, day ${new Date(result.checkpoint.day).toISOString().slice(0, 10)}`);
  }
  console.log(`  ${JSON.stringify(result.stats)}`);
  if (result.verified) console.log("  verified: identical to a fold from genesis");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

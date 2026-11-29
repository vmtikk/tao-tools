import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asColdkey, asHotkey, asRao } from "@tao-tools/core";
import { buildRegistry, decodeBalanceEventsForBlock, decodeChainEventsForBlock, decodeTimestamp } from "../src/chain/decodeEvents.js";

/**
 * Tier 3 (tao-analytics-plan.md §5): recorded real Blockmachine responses
 * (blocks 1 and 999, mainnet, captured 2026-08-26 — see fixtures/chain/),
 * replayed offline. This is what caught a real bug during development:
 * `registry.createType('u64', hexString)` silently interprets a hex *string*
 * as a numeric literal to construct rather than SCALE bytes to decode,
 * returning a wildly wrong timestamp instead of throwing — a fixture-based
 * regression test is the only thing that would have caught that reliably.
 *
 * Transfer/Deposit/Withdraw field extraction itself is unit-tested in
 * `packages/core/test/normalize.test.ts` against already-decoded plain data;
 * this file covers the SCALE-decode integration those tests deliberately
 * skip (real metadata, real bytes, real `@polkadot/types` codecs).
 */
describe("decodeEvents (contract — recorded real Blockmachine responses)", () => {
  const metadataFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "metadata-specVersion101.json"), "utf-8"),
  ) as { specVersion: number; blockHash: string; metadataHex: string };
  const blocksFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "blocks-1-and-999.json"), "utf-8"),
  ) as {
    block1: { blockNumber: number; eventsHex: string; timestampHex: string };
    block999: { blockNumber: number; eventsHex: string; timestampHex: string };
  };

  it("decodes block 1 (genesis) to zero balance events without throwing", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const events = decodeBalanceEventsForBlock(registry, blocksFixture.block1.eventsHex, blocksFixture.block1.blockNumber);
    expect(events).toEqual([]);
  });

  it("decodes block 1's real timestamp correctly (regression guard for the hex-string-vs-bytes bug)", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const ts = decodeTimestamp(registry, blocksFixture.block1.timestampHex);
    // 2023-03-20T18:48:00.009Z — verified independently by hand-decoding the
    // raw little-endian bytes outside @polkadot/types entirely.
    expect(ts).toBe(1679338080009);
  });

  it("decodes a real block with 17 non-balances events to zero balance events (correctly filtered, not silently broken)", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const events = decodeBalanceEventsForBlock(registry, blocksFixture.block999.eventsHex, blocksFixture.block999.blockNumber);
    expect(events).toEqual([]);
  });

  it("treats the bronze null-events sentinel (0x00) as zero events", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    expect(decodeBalanceEventsForBlock(registry, "0x00", 1)).toEqual([]);
  });

  it("decodeTimestamp returns null for a null storage read", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    expect(decodeTimestamp(registry, null)).toBeNull();
  });
});

/**
 * Real `DustLost` event (mainnet block 9809, spec_version 107, captured
 * 2026-09-11 from bronze already in R2 — see fixtures/chain/block-9809-
 * dustlost.json). Found while investigating a real `chain:reconcile-
 * checkpoints` mismatch: a coldkey the fold reconstructed at balance 1 rao,
 * versus a real on-chain balance of 0 — this block is why. Three balances
 * events touch the same coldkey in order: `Withdraw(143)` (a fee), then
 * `DustLost(1)` (the runtime reaping the account once its balance dropped
 * below the existential deposit), then `Transfer(9,999,568)` out. Before
 * `DustLost` was decoded, the fold only saw the withdraw and the transfer;
 * decoding `DustLost` too is what makes the reconstructed balance land on
 * exactly 0, matching the real chain.
 */
describe("decodeChainEventsForBlock — DustLost (contract — recorded real Blockmachine/bronze response)", () => {
  const metadataFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "metadata-specVersion107.json"), "utf-8"),
  ) as { metadataHex: string };
  const blockFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "block-9809-dustlost.json"), "utf-8"),
  ) as { block9809: { blockNumber: number; eventsHex: string } };

  it("decodes DustLost as a withdraw-shaped balance event, in the right position among the block's other balance events", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const events = decodeBalanceEventsForBlock(
      registry,
      blockFixture.block9809.eventsHex,
      blockFixture.block9809.blockNumber,
    );

    const coldkey = "5DaVTUeVE2uHcVJrw25zprundjWmh1csd1j61BjUaogEYarr";
    const touching = events.filter((e) => (e.kind === "withdraw" ? e.coldkey === coldkey : e.kind === "transfer" && e.from === coldkey));

    expect(touching.map((e) => ({ kind: e.kind, amount: e.amount }))).toEqual([
      { kind: "withdraw", amount: asRao(143n) }, // the fee
      { kind: "withdraw", amount: asRao(1n) }, // DustLost, normalized to a withdraw
      { kind: "transfer", amount: asRao(9_999_568n) },
    ]);
  });
});

/**
 * Real pre-dTAO StakeAdded/StakeRemoved events (mainnet blocks 90 and 795,
 * spec_version 101, captured 2026-08-27 from bronze already in R2 — see
 * fixtures/chain/blocks-stake-events.json). No live RPC needed to record
 * these: bronze already holds every block's full System.Events blob
 * unparsed (§10), so pulling a real fixture is a local/R2 read, not a
 * Blockmachine call.
 */
describe("decodeChainEventsForBlock — stake events (contract — recorded real Blockmachine responses)", () => {
  const metadataFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "metadata-specVersion101.json"), "utf-8"),
  ) as { metadataHex: string };
  const stakeFixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "..", "fixtures", "chain", "blocks-stake-events.json"), "utf-8"),
  ) as {
    block90StakeAdded: { blockNumber: number; eventsHex: string };
    block795StakeRemoved: { blockNumber: number; eventsHex: string };
  };

  it("decodes a real StakeAdded event, keyed by hotkey", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const { stakeEvents } = decodeChainEventsForBlock(
      registry,
      stakeFixture.block90StakeAdded.eventsHex,
      stakeFixture.block90StakeAdded.blockNumber,
    );
    expect(stakeEvents).toEqual([
      {
        kind: "stakeAdded",
        blockNumber: 90,
        eventIndex: expect.any(Number),
        hotkey: asHotkey("5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3"),
        amount: asRao(999_999_000n),
        coldkey: null,
        netuid: null,
        alpha: null,
        fee: null,
        destColdkey: null,
        destHotkey: null,
        destNetuid: null,
      },
    ]);
  });

  it("decodes a real StakeRemoved event, keyed by hotkey", () => {
    const registry = buildRegistry(metadataFixture.metadataHex);
    const { stakeEvents } = decodeChainEventsForBlock(
      registry,
      stakeFixture.block795StakeRemoved.eventsHex,
      stakeFixture.block795StakeRemoved.blockNumber,
    );
    expect(stakeEvents).toEqual([
      {
        kind: "stakeRemoved",
        blockNumber: 795,
        eventIndex: expect.any(Number),
        hotkey: asHotkey("5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3"),
        amount: asRao(11_999_998_100n),
        coldkey: null,
        netuid: null,
        alpha: null,
        fee: null,
        destColdkey: null,
        destHotkey: null,
        destNetuid: null,
      },
    ]);
  });
});

/**
 * dTAO-era stake events (Phase 4.0): real blocks recorded from bronze
 * 2026-11-29 (fixtures/chain/blocks-dtao-stake-events.json, specs 273 and
 * 443). Expected values are @polkadot/types' own `toJSON()` of the same
 * records, not this decoder's output.
 */
describe("decodeChainEventsForBlock — dTAO stake events and event phases (contract)", () => {
  const fixtureDir = join(import.meta.dirname, "..", "..", "..", "fixtures", "chain");
  const read = (name: string) => JSON.parse(readFileSync(join(fixtureDir, name), "utf-8"));
  const blocks = read("blocks-dtao-stake-events.json") as Record<string, { blockNumber: number; eventsHex: string; specVersion: number }>;
  const registries = new Map<number, ReturnType<typeof buildRegistry>>();
  const decode = (key: string) => {
    const b = blocks[key]!;
    if (!registries.has(b.specVersion)) {
      registries.set(b.specVersion, buildRegistry(read(`metadata-specVersion${b.specVersion}.json`).metadataHex));
    }
    return decodeChainEventsForBlock(registries.get(b.specVersion)!, b.eventsHex, b.blockNumber);
  };

  it("decodes a 6-field StakeAdded with its coldkey, alpha, netuid, fee, and extrinsic index", () => {
    const { stakeEvents, phases } = decode("block5700017");
    expect(stakeEvents).toEqual([
      {
        kind: "stakeAdded",
        blockNumber: 5700017,
        eventIndex: 16,
        coldkey: asColdkey("5CcH9xVPJY2Nc9Wovft6Lr2qoQzefEEJfqgVhSrXdAx2ixGr"),
        hotkey: asHotkey("5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3"),
        netuid: 85,
        amount: asRao(49_950_000n),
        alpha: 3_158_997_560n,
        fee: asRao(50_000n),
        destColdkey: null,
        destHotkey: null,
        destNetuid: null,
      },
    ]);
    expect(phases[16]).toEqual({ phase: "ApplyExtrinsic", extrinsicIndex: 6 });
  });

  it("decodes StakeMoved alongside the StakeRemoved + StakeAdded pair it summarises, all in one extrinsic", () => {
    const { stakeEvents, phases } = decode("block5700073");
    expect(stakeEvents.map((e) => [e.eventIndex, e.kind])).toEqual([
      [15, "stakeAdded"],
      [23, "stakeAdded"],
      [30, "stakeRemoved"],
      [31, "stakeAdded"],
      [32, "stakeMoved"],
      [36, "stakeAdded"],
    ]);
    expect(stakeEvents.find((e) => e.kind === "stakeMoved")).toMatchObject({
      coldkey: asColdkey("5FxVj93y3cqhtKrjzUviDkLcCiABMUivoUN6kbN2xAm56u6M"),
      hotkey: asHotkey("5EWqMYJM1aRdsAg6ceTFPc3b5vJH29J7rkdNHhNvuHo5tJQj"),
      netuid: 107,
      destHotkey: asHotkey("5Ea9VTMYG72UwxVHgjhq8FWS9n7eSaCuPZ1rfAvUYy5j8orM"),
      destNetuid: 107,
      amount: asRao(41_755_344n),
    });
    expect([30, 31, 32].map((i) => phases[i]!.extrinsicIndex)).toEqual([10, 10, 10]);
  });

  it("decodes StakeTransferred between two coldkeys", () => {
    const moved = decode("block5700048").stakeEvents.find((e) => e.kind === "stakeTransferred");
    expect(moved).toMatchObject({
      eventIndex: 18,
      coldkey: asColdkey("5DvnZ12ysDg2RcvfzFAQKTevJEPk3N1xWYDVeJwz1BC4oBBs"),
      destColdkey: asColdkey("5FPN6XktsE3hWX7dvSwEB9BZpVSK5mkdfd5rwWfDCCBaucaR"),
      hotkey: asHotkey("5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp"),
      netuid: 15,
      destNetuid: 15,
      amount: asRao(164_776_189_363n),
    });
  });

  it("decodes StakeSwapped between subnets", () => {
    expect(decode("block5700253").stakeEvents.find((e) => e.kind === "stakeSwapped")).toMatchObject({
      eventIndex: 15,
      coldkey: asColdkey("5HiFDVNX4ivCJFt9RvgRCtQKmAPgAXGX8BRgX3XKqfY9fFve"),
      netuid: 0,
      destNetuid: 14,
      amount: asRao(2_999_950_000n),
    });
  });

  it("decodes spec 443's TaoBalance/AlphaBalance-typed StakeAdded", () => {
    expect(decode("block8800023").stakeEvents).toEqual([
      expect.objectContaining({
        kind: "stakeAdded",
        eventIndex: 145,
        coldkey: asColdkey("5Dy7AnAEXvMAHF1iyMikAErXRSFGd1XKyep3kDDWyCSHC1hj"),
        netuid: 0,
        amount: asRao(2_900_000_000n),
        alpha: 2_900_000_000n,
        fee: asRao(0n),
      }),
    ]);
  });

  it("reports a phase for every event: block-initialization deposits have no extrinsic index", () => {
    const { balanceEvents, phases } = decode("block8800001");
    const init = balanceEvents.filter((e) => phases[e.eventIndex]!.phase === "Initialization");
    const inExtrinsic = balanceEvents.filter((e) => phases[e.eventIndex]!.phase === "ApplyExtrinsic");
    expect(init.length).toBeGreaterThan(0);
    expect(init.every((e) => e.kind === "deposit" && phases[e.eventIndex]!.extrinsicIndex === null)).toBe(true);
    expect(inExtrinsic.every((e) => Number.isInteger(phases[e.eventIndex]!.extrinsicIndex))).toBe(true);
  });
});

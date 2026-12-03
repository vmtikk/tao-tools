import { loadGoldExport } from "../lib/loadGoldExport";
import { LiveUsdPriceChart } from "../components/LiveUsdPriceChart";
import { PriceChart } from "../components/PriceChart";
import { VolumeChart } from "../components/VolumeChart";
import { TransferCountChart } from "../components/TransferCountChart";
import { WalletCountChart } from "../components/WalletCountChart";

export default function HomePage() {
  const gold = loadGoldExport();
  const usdSeries = gold.series.find((s) => s.metric === "price_composite_usd_daily");
  const btcSeries = gold.series.find((s) => s.metric === "price_composite_btc_daily");
  const volumeSeries = gold.series.find((s) => s.metric === "volume_usd_daily");
  const transferCountSeries = gold.series.find((s) => s.metric === "transfer_count_daily");
  const protocolTransferCountSeries = gold.series.find((s) => s.metric === "transfer_count_protocol_daily");
  const dustTransferCountSeries = gold.series.find((s) => s.metric === "transfer_count_dust_daily");
  const supplyInProfitSeries = gold.series.find((s) => s.metric === "supply_in_profit_daily");
  // §7.1 order, which is also the colour order: free balance, stake, dust-filtered.
  const walletCountSeries = [
    { metric: "wallet_count_free_balance", label: "Free balance > 0" },
    { metric: "wallet_count_staked", label: "Stake > 0" },
    { metric: "wallet_count_dust_filtered", label: "Free balance > 0.01 TAO" },
  ].map(({ metric, label }) => {
    const found = gold.series.find((s) => s.metric === metric);
    return { label, points: found?.points ?? [], version: found?.version };
  });

  return (
    <main>
      <h1>TAO Analytics</h1>
      <p className="subtitle">Volume-weighted composite prices across every venue polled; trading volume from Binance only (see caveat below).</p>

      <section className="chart-section">
        <h2>TAO / USD</h2>
        <p className="section-subtitle">
          Daily (last 1-minute composite value each UTC day).
          {usdSeries ? ` Metric v${usdSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <LiveUsdPriceChart points={usdSeries?.points ?? []} />
          <p className="caveat">
            Composite across polled venues only (Kraken, Coinbase, and USDT-quoted Binance, OKX,
            MEXC — USDT treated as USD-equivalent) — undercounts vs. aggregators, especially in
            early history (tao-analytics-plan.md §4.1).
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>TAO / BTC (implied)</h2>
        <p className="section-subtitle">
          Daily (last 1-minute value each UTC day).
          {btcSeries ? ` Metric v${btcSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <PriceChart points={btcSeries?.points ?? []} unit="btc" ariaLabel="TAO/BTC implied price line chart" />
          <p className="caveat">
            <strong>Implied, not an observed market price</strong> — no exchange lists a real,
            continuously-tradable TAO/BTC pair. Computed as TAO/USD ÷ BTC/USD, the same way a
            trader would price an illiquid cross by routing through a common quote currency
            (tao-analytics-plan.md §4.1).
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Trading volume (USD)</h2>
        <p className="section-subtitle">
          Daily, in USD. Binance only.
          {volumeSeries ? ` Metric v${volumeSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <VolumeChart points={volumeSeries?.points ?? []} />
          <p className="caveat">
            <strong>Binance only, deliberately</strong> — other polled venues (Coinbase, OKX, MEXC)
            only started trading TAO much later than Binance, so summing them in would make the
            series jump every time a new venue came online rather than reflecting real activity
            change. Undercounts vs. aggregators, but every point is comparable to every other
            (tao-analytics-plan.md §4.1).
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Wallet count</h2>
        <p className="section-subtitle">
          Distinct coldkeys at each UTC day&apos;s close, by three definitions.
          {walletCountSeries.every((s) => s.version !== undefined)
            ? ` Metrics v${walletCountSeries.map((s) => s.version).join(" / v")}.`
            : ""}
        </p>
        <div className="chart-card">
          <WalletCountChart series={walletCountSeries.map(({ label, points }) => ({ label, points }))} />
          <p className="caveat">
            <strong>Coldkeys, never hotkeys</strong>, and three definitions kept apart on purpose: any
            free balance (includes airdrop and dust accounts), free balance above 0.01 TAO, and any
            staked TAO. A wallet can be in more than one line. Stake counts the principal staked through
            stake events, so it slightly undercounts: a coldkey whose only remaining stake is rewards that
            accrued while staked isn&apos;t in it. Protocol (pallet) accounts are excluded from the stake
            line (tao-analytics-plan.md §7.1).
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Supply in profit (estimated cost basis)</h2>
        <p className="section-subtitle">
          Percent of TAO held by coldkeys whose estimated average cost basis is below that day&apos;s close.
          {supplyInProfitSeries ? ` Metric v${supplyInProfitSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <PriceChart
            points={supplyInProfitSeries?.points ?? []}
            unit="percent"
            ariaLabel="Percent of supply in profit line chart"
          />
          <p className="caveat">
            <strong>An estimate, not MVRV.</strong> Bittensor tracks balances, not individual coins, so
            each coldkey gets one running weighted-average basis: TAO received is priced at the composite
            when it arrived, and staked TAO keeps its basis until unstaked. Supply is free balance plus
            staked principal, excluding protocol (pallet) accounts. Everything received before 2024-04-11,
            genesis balances included, is priced at the 2024-04-11 composite, the first we have. Staking
            rewards count once unstaked, at that day&apos;s price (tao-analytics-plan.md §7.3).
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Daily transfers</h2>
        <p className="section-subtitle">
          Daily, decoded from raw chain events, over whatever block range is currently backfilled.
          {transferCountSeries ? ` Metric v${transferCountSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <TransferCountChart points={transferCountSeries?.points ?? []} />
          <p className="caveat">
            <strong>Transfers of more than 0.01 TAO between ordinary accounts.</strong> Dust transfers
            (0.01 TAO or less) are charted separately below, since dust campaigns would otherwise dominate
            this chart. Transfers touching a pallet-derived account (e.g. subtensor&apos;s own subnet
            accounts) are in the protocol chart. The 0.01 TAO cutoff is fixed, so its USD value moves with
            the price.
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Daily dust transfers</h2>
        <p className="section-subtitle">
          User transfers of 0.01 TAO or less.
          {dustTransferCountSeries ? ` Metric v${dustTransferCountSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <TransferCountChart points={dustTransferCountSeries?.points ?? []} />
          <p className="caveat">
            Mostly bot-driven campaigns, not ordinary activity — e.g. 1.62M transfers of 1-10 rao into two
            vanity addresses in March-May 2024, peaking at 691K on a single day.
          </p>
        </div>
      </section>

      <section className="chart-section">
        <h2>Daily protocol transfers</h2>
        <p className="section-subtitle">
          Transfers with a pallet-derived account on either side.
          {protocolTransferCountSeries ? ` Metric v${protocolTransferCountSeries.version}.` : ""}
        </p>
        <div className="chart-card">
          <TransferCountChart points={protocolTransferCountSeries?.points ?? []} />
          <p className="caveat">
            Internal protocol movements, not user activity. Near zero until subtensor runtime 411
            (block 8,283,784, May 2026), which began sweeping each subnet&apos;s account into the main
            subtensor account roughly 200 times a block.
          </p>
        </div>
      </section>
    </main>
  );
}

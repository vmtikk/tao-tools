"use client";

import { useMemo, useState } from "react";
import type { GoldSeriesPoint } from "@tao-tools/core";
import { niceTicks } from "../lib/niceTicks";
import { arrayMax, arrayMin } from "../lib/arrayExtent";
import { formatCount, formatDay } from "../lib/format";

const WIDTH = 960;
const HEIGHT = 360;
const MARGIN = { top: 16, right: 64, bottom: 28, left: 8 };
/** Minimum vertical gap between the direct end labels, so they never overlap. */
const LABEL_GAP = 14;

export interface WalletCountSeries {
  /** Legend and tooltip name. */
  label: string;
  points: GoldSeriesPoint[];
}

/**
 * Wallet count, the three §7.1 definitions on one value axis (all are
 * counts of coldkeys, so one scale is honest). Series keep their categorical
 * slot by position: callers pass them in §7.1 order (free balance, stake,
 * dust-filtered) and the colours never move.
 */
export function WalletCountChart({ series }: { series: WalletCountSeries[] }) {
  const [hoverTs, setHoverTs] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  const model = useMemo(() => {
    const plotLeft = MARGIN.left;
    const plotRight = WIDTH - MARGIN.right;
    const plotTop = MARGIN.top;
    const plotBottom = HEIGHT - MARGIN.bottom;

    const all = series.flatMap((s) => s.points);
    const xs = all.map((p) => p.timestampMs);
    const xMin = arrayMin(xs);
    const xMax = arrayMax(xs);
    const yMax = Math.max(arrayMax(all.map((p) => p.value)), 0);
    const yTicks = niceTicks(0, yMax || 1, 4);
    const yTop = yTicks.at(-1)!;

    const xScale = (t: number) =>
      xMax === xMin ? (plotLeft + plotRight) / 2 : plotLeft + ((t - xMin) / (xMax - xMin)) * (plotRight - plotLeft);
    const yScale = (v: number) => plotBottom - (v / (yTop || 1)) * (plotBottom - plotTop);

    const paths = series.map((s) =>
      s.points.map((p, i) => `${i === 0 ? "M" : "L"} ${xScale(p.timestampMs)} ${yScale(p.value)}`).join(" "),
    );
    const byDay = series.map((s) => new Map<number, number>(s.points.map((p) => [Number(p.timestampMs), p.value])));
    const days: number[] = [...new Set(xs.map(Number))].sort((a, b) => a - b);

    // Direct end labels, pushed apart top-down so close lines stay readable.
    const ends = series
      .map((s, slot) => ({ slot, last: s.points.at(-1) }))
      .filter((e): e is { slot: number; last: GoldSeriesPoint } => e.last !== undefined)
      .map((e) => ({ ...e, y: yScale(e.last.value) }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) {
      ends[i]!.y = Math.max(ends[i]!.y, ends[i - 1]!.y + LABEL_GAP);
    }

    return { plotLeft, plotRight, plotTop, plotBottom, xScale, yScale, yTicks, paths, byDay, days, ends };
  }, [series]);

  if (model.days.length === 0) {
    return <p className="chart-empty">No wallet counts yet — run the chain silver steps and <code>pnpm pipeline:materialize</code>.</p>;
  }

  const { plotLeft, plotRight, plotTop, plotBottom, xScale, yScale, yTicks, paths, byDay, days, ends } = model;

  function handleMove(e: React.MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * WIDTH;
    // Days are evenly spaced and sorted, so a binary search on x is exact enough.
    let lo = 0;
    let hi = days.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xScale(days[mid]!) < px) lo = mid + 1;
      else hi = mid;
    }
    const prev = days[Math.max(0, lo - 1)]!;
    const cur = days[lo]!;
    setHoverTs(Math.abs(xScale(prev) - px) < Math.abs(xScale(cur) - px) ? prev : cur);
  }

  return (
    <div className="chart-root">
      <ul className="legend">
        {series.map((s, slot) => (
          <li key={s.label} className="legend-item">
            <span className={`legend-swatch series-fill-${slot + 1}`} aria-hidden="true" />
            {s.label}
          </li>
        ))}
      </ul>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`Wallet count line chart: ${series.map((s) => s.label).join(", ")}`}
        onMouseMove={handleMove}
        onMouseLeave={() => setHoverTs(null)}
      >
        {yTicks.map((tick) => (
          <g key={tick}>
            <line x1={plotLeft} x2={plotRight} y1={yScale(tick)} y2={yScale(tick)} className="gridline" />
            <text x={plotRight + 8} y={yScale(tick)} dy="0.32em" className="axis-label">
              {formatCount(tick)}
            </text>
          </g>
        ))}

        <line x1={plotLeft} x2={plotRight} y1={plotBottom} y2={plotBottom} className="baseline" />

        {paths.map((d, slot) => (
          <path
            key={series[slot]!.label}
            d={d}
            className={`multi-line series-stroke-${slot + 1}`}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

        {ends.map((e) => (
          <g key={e.slot}>
            <circle
              cx={xScale(e.last.timestampMs)}
              cy={yScale(e.last.value)}
              r={4}
              className={`multi-dot series-fill-${e.slot + 1}`}
            />
            <text x={xScale(e.last.timestampMs) - 8} y={e.y} dy="0.32em" className="end-label" textAnchor="end">
              {formatCount(e.last.value)}
            </text>
          </g>
        ))}

        {hoverTs !== null && (
          <g>
            <line x1={xScale(hoverTs)} x2={xScale(hoverTs)} y1={plotTop} y2={plotBottom} className="crosshair" />
            {byDay.map((m, slot) => {
              const v = m.get(hoverTs);
              return v === undefined ? null : (
                <circle
                  key={slot}
                  cx={xScale(hoverTs)}
                  cy={yScale(v)}
                  r={4}
                  className={`multi-dot series-fill-${slot + 1}`}
                />
              );
            })}
          </g>
        )}
      </svg>

      {hoverTs !== null && (
        <div className="tooltip" style={{ left: `${(xScale(hoverTs) / WIDTH) * 100}%` }}>
          <div className="tooltip-time">{formatDay(hoverTs)}</div>
          {series.map((s, slot) => {
            const v = byDay[slot]!.get(hoverTs);
            return (
              <div key={s.label} className="tooltip-row">
                <span className={`tooltip-swatch series-fill-${slot + 1}`} aria-hidden="true" />
                {s.label}
                <strong>{v === undefined ? "—" : formatCount(v)}</strong>
              </div>
            );
          })}
        </div>
      )}

      <button type="button" className="table-toggle" onClick={() => setShowTable((v) => !v)}>
        {showTable ? "Hide table view" : "View as table"}
      </button>

      {showTable && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Day</th>
                {series.map((s) => (
                  <th key={s.label}>{s.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((day) => (
                <tr key={day}>
                  <td>{formatDay(day)}</td>
                  {byDay.map((m, slot) => {
                    const v = m.get(day);
                    return <td key={slot}>{v === undefined ? "—" : formatCount(v)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

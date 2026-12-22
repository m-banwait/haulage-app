import type { ReactNode } from "react";
import Link from "next/link";
import { formatShortDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";

/**
 * v1.1 · Overview figures (UI06, UI-PREVIEW page 1): money stat tiles with a 13-week trend, and the
 * fleet split. Colours are the validated series pair (--series-1 invoiced/own, --series-2
 * received/brokered); every value is also written out or in the weekly table below the chart.
 */

export interface SparkPoint {
  start: string;
  end: string;
  value: number;
}

const SW = 130;
const SH = 32;

/** Rounded at the data end, square at the baseline. */
function barPath(x: number, w: number, y0: number, y1: number, r: number): string {
  const up = y1 < y0;
  const h = Math.abs(y1 - y0);
  const rr = Math.min(r, h / 2, w / 2);
  if (up) {
    return `M${x},${y0} V${y1 + rr} Q${x},${y1} ${x + rr},${y1} H${x + w - rr} Q${x + w},${y1} ${x + w},${y1 + rr} V${y0} Z`;
  }
  return `M${x},${y0} V${y1 - rr} Q${x},${y1} ${x + rr},${y1} H${x + w - rr} Q${x + w},${y1} ${x + w},${y1 - rr} V${y0} Z`;
}

/** 13 weekly bars: earlier weeks in a light step of the series hue, the latest week in full. */
export function Sparkline({ points, series, label }: { points: SparkPoint[]; series: 1 | 2; label: string }) {
  if (points.length === 0) return null;
  const values = points.map((p) => p.value);
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const y = (v: number) => 1 + (SH - 2) * (1 - (v - lo) / span);
  const base = y(0);
  const band = SW / points.length;
  const w = Math.max(2, band - 2);
  const last = points[points.length - 1]!;
  const peak = Math.max(...values);
  return (
    <svg
      className={`spark spark-${series}`}
      viewBox={`0 0 ${SW} ${SH}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${label}: latest week ${formatCents(last.value)}, highest week ${formatCents(peak)}`}
    >
      {points.map((p, i) =>
        p.value === 0 ? null : (
          <path
            key={p.start}
            className={i === points.length - 1 ? "spark-now" : "spark-past"}
            d={barPath(i * band + (band - w) / 2, w, base, y(p.value), 2)}
          >
            <title>{`${formatShortDate(p.start)}–${formatShortDate(p.end)}: ${formatCents(p.value)}`}</title>
          </path>
        ),
      )}
      <line x1={0} x2={SW} y1={base} y2={base} className="spark-base" />
    </svg>
  );
}

/** A KPI tile with an optional trend under the value. */
export function MoneyTile({
  label,
  value,
  note,
  href,
  trend,
  trendNote,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  href: string;
  trend?: ReactNode;
  trendNote?: string;
}) {
  return (
    <Link href={href} className="card stat money-tile">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note ? <span className="stat-note">{note}</span> : null}
      {trend ? (
        <span className="money-trend">
          {trend}
          {trendNote ? <span className="meta">{trendNote}</span> : null}
        </span>
      ) : null}
    </Link>
  );
}

/** One whole split into its parts: a thin bar, with the names and figures listed beneath it. */
export function SplitBar({
  parts,
  label,
}: {
  parts: Array<{ key: string; name: string; value: number; series: 1 | 2; href: string }>;
  label: string;
}) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const share = (v: number) => (total === 0 ? 0 : Math.round((v / total) * 100));
  return (
    <div className="split">
      <div
        className="split-bar"
        role="img"
        aria-label={`${label}: ${parts.map((p) => `${p.name} ${p.value} (${share(p.value)}%)`).join(", ")}`}
      >
        {total === 0 ? (
          <span className="split-empty" />
        ) : (
          parts
            .filter((p) => p.value > 0)
            .map((p) => (
              <span
                key={p.key}
                className={`split-part split-${p.series}`}
                style={{ flexGrow: p.value }}
                title={`${p.name}: ${p.value} (${share(p.value)}%)`}
              />
            ))
        )}
      </div>
      <ul className="split-list">
        {parts.map((p) => (
          <li key={p.key}>
            <span className={`split-swatch split-${p.series}`} aria-hidden />
            <Link href={p.href}>{p.name}</Link>
            <span className="split-figure">
              <strong>{p.value}</strong> <span className="meta">{share(p.value)}%</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

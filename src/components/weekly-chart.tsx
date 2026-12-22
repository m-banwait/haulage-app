import { formatShortDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";

/**
 * UI06 · Invoiced (with tax, less credit notes) and received (less reversals) per week, for the 13
 * weeks ending at the cutoff. Two lines on one CAD axis; the second series has square markers so
 * it never relies on colour. Each week is one focusable link (to that week's invoices) whose hover
 * and focus show the same tooltip; the table under the chart lists every plotted value.
 */

export interface WeekPoint {
  start: string;
  end: string;
  invoiced: number;
  received: number;
}

const W = 900;
const H = 280;
const M = { top: 20, right: 110, bottom: 40, left: 70 };
const PW = W - M.left - M.right;
const PH = H - M.top - M.bottom;

function ticks(min: number, max: number): number[] {
  const lo = Math.min(0, min);
  const hi = Math.max(lo + 100, max);
  const raw = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const start = Math.floor(lo / step) * step;
  const out: number[] = [];
  for (let v = start; v < hi + step; v += step) {
    out.push(v);
    if (v >= hi) break;
  }
  return out;
}

function axisMoney(cents: number): string {
  const d = cents / 100;
  const a = Math.abs(d);
  const sign = d < 0 ? "−" : "";
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(1)}M`;
  if (a >= 10_000) return `${sign}$${(a / 1000).toFixed(a % 1000 === 0 ? 0 : 1)}K`;
  return `${sign}$${new Intl.NumberFormat("en-CA", { maximumFractionDigits: 0 }).format(a)}`;
}

export function WeeklyChart({ points, title }: { points: WeekPoint[]; title: string }) {
  const values = points.flatMap((p) => [p.invoiced, p.received]);
  const t = ticks(Math.min(0, ...values), Math.max(0, ...values));
  const lo = t[0]!;
  const hi = t[t.length - 1]!;
  const y = (v: number) => M.top + PH - ((v - lo) / (hi - lo)) * PH;
  const band = PW / Math.max(1, points.length);
  const x = (i: number) => M.left + band * i + band / 2;
  const path = (key: "invoiced" | "received") =>
    points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
  const last = points[points.length - 1];
  const e1 = last ? y(last.invoiced) : 0;
  const e2 = last ? y(last.received) : 0;
  const showEnds = last && Math.abs(e1 - e2) >= 16;

  return (
    <figure className="viz weekly-chart" aria-labelledby="weekly-title">
      <figcaption className="viz-head">
        <span id="weekly-title" className="viz-title">
          {title}
        </span>
        <span className="viz-legend" aria-hidden>
          <span className="viz-key">
            <svg width="22" height="10" viewBox="0 0 22 10">
              <line x1="1" y1="5" x2="21" y2="5" className="viz-line-1" />
              <circle cx="11" cy="5" r="4" className="viz-dot-1" />
            </svg>
            Invoiced
          </span>
          <span className="viz-key">
            <svg width="22" height="10" viewBox="0 0 22 10">
              <line x1="1" y1="5" x2="21" y2="5" className="viz-line-2" />
              <rect x="7" y="1" width="8" height="8" rx="1.5" className="viz-dot-2" />
            </svg>
            Received
          </span>
        </span>
      </figcaption>
      <div className="viz-scroll">
        <svg
          className="viz-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="group"
          aria-label={`${title}. Each week is a link to its invoices; the table below lists the same figures.`}
        >
          {t.map((v) => (
            <g key={v} aria-hidden>
              <line
                x1={M.left}
                x2={M.left + PW}
                y1={y(v)}
                y2={y(v)}
                className={v === 0 ? "viz-base" : "viz-grid"}
              />
              <text x={M.left - 10} y={y(v)} dy="0.32em" textAnchor="end" className="viz-tick">
                {axisMoney(v)}
              </text>
            </g>
          ))}
          {points.map((p, i) =>
            i % 2 === (points.length - 1) % 2 ? (
              <text
                key={p.start}
                x={x(i)}
                y={H - M.bottom + 20}
                textAnchor="middle"
                className="viz-tick"
                aria-hidden
              >
                {formatShortDate(p.end)}
              </text>
            ) : null,
          )}
          <path d={path("invoiced")} className="viz-line-1" aria-hidden />
          <path d={path("received")} className="viz-line-2" aria-hidden />
          {points.map((p, i) => (
            <g key={p.start} aria-hidden>
              <circle cx={x(i)} cy={y(p.invoiced)} r="4" className="viz-dot-1" />
              <rect x={x(i) - 4} y={y(p.received) - 4} width="8" height="8" rx="1.5" className="viz-dot-2" />
            </g>
          ))}
          {showEnds && last ? (
            <g aria-hidden>
              <text x={M.left + PW + 12} y={e1} dy="0.32em" className="viz-end">
                Invoiced
              </text>
              <text x={M.left + PW + 12} y={e2} dy="0.32em" className="viz-end">
                Received
              </text>
            </g>
          ) : null}
          {points.map((p, i) => {
            const left = x(i) > M.left + PW / 2;
            const bx = left ? x(i) - 12 - 200 : x(i) + 12;
            return (
              <a
                key={p.start}
                href={`/invoices?view=issued&from=${p.start}&to=${p.end}`}
                className="viz-hit"
                aria-label={`Week ${formatShortDate(p.start)} to ${formatShortDate(p.end)}: invoiced ${formatCents(p.invoiced)}, received ${formatCents(p.received)}. Open that week's invoices.`}
              >
                <rect x={M.left + band * i} y={M.top} width={band} height={PH} className="viz-band" />
                <g className="viz-tip">
                  <line x1={x(i)} x2={x(i)} y1={M.top} y2={M.top + PH} className="viz-cross" />
                  <rect x={bx} y={M.top + 4} width="200" height="68" rx="8" className="viz-tip-box" />
                  <text x={bx + 12} y={M.top + 24} className="viz-tip-title">
                    {formatShortDate(p.start)} – {formatShortDate(p.end)}
                  </text>
                  <text x={bx + 12} y={M.top + 42} className="viz-tip-text">
                    Invoiced {formatCents(p.invoiced)}
                  </text>
                  <text x={bx + 12} y={M.top + 58} className="viz-tip-text">
                    Received {formatCents(p.received)}
                  </text>
                </g>
              </a>
            );
          })}
        </svg>
      </div>
      <details className="viz-table">
        <summary>Show as a table</summary>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col">Week</th>
                <th scope="col" className="num">
                  Invoiced
                </th>
                <th scope="col" className="num">
                  Received
                </th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.start}>
                  <th scope="row" style={{ textAlign: "left", fontWeight: 500 }}>
                    <a href={`/invoices?view=issued&from=${p.start}&to=${p.end}`}>
                      {formatShortDate(p.start)} – {formatShortDate(p.end)}
                    </a>
                  </th>
                  <td className="num">{formatCents(p.invoiced)}</td>
                  <td className="num">
                    <a href={`/receipts?from=${p.start}&to=${p.end}`}>{formatCents(p.received)}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

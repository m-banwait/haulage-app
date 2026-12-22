import { formatCents } from "@/lib/money";

/**
 * UI05 · GST/HST charged (line 105) and credits claimed (line 108) per reporting period. Two
 * lines on one CAD axis; the second series has square markers so it never relies on colour. Each
 * period is one focusable link whose hover and focus show the same tooltip. The periods table on
 * the same page lists every plotted value (the chart's table view). With `recorded`, the series
 * are the amounts recorded in the app (return preparation off), so return line numbers are left out.
 */

export interface TaxChartPoint {
  id: string;
  label: string;
  charged: number;
  credits: number;
}

const W = 900;
const H = 300;
const M = { top: 20, right: 124, bottom: 40, left: 70 };
const PW = W - M.left - M.right;
const PH = H - M.top - M.bottom;

/** Clean tick values covering [min, max] in cents. */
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
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(a % 1_000_000 === 0 ? 0 : 1)}M`;
  if (a >= 10_000) return `${sign}$${(a / 1000).toFixed(a % 1000 === 0 ? 0 : 1)}K`;
  return `${sign}$${new Intl.NumberFormat("en-CA", { maximumFractionDigits: 0 }).format(a)}`;
}

export function TaxChart({
  points,
  title,
  openLabel = "Open the return.",
  recorded = false,
}: {
  points: TaxChartPoint[];
  title: string;
  openLabel?: string;
  recorded?: boolean;
}) {
  const chargedKey = recorded ? "GST/HST charged" : "GST/HST charged (line 105)";
  const creditsKey = recorded ? "Input tax credits" : "Credits claimed (line 108)";
  const creditsName = recorded ? "input tax credits" : "credits claimed";
  const values = points.flatMap((p) => [p.charged, p.credits]);
  const t = ticks(Math.min(0, ...values), Math.max(0, ...values));
  const lo = t[0]!;
  const hi = t[t.length - 1]!;
  const y = (v: number) => M.top + PH - ((v - lo) / (hi - lo)) * PH;
  const band = PW / Math.max(1, points.length);
  const x = (i: number) => M.left + band * i + band / 2;
  const path = (key: "charged" | "credits") =>
    points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
  const last = points[points.length - 1];
  const endY1 = last ? y(last.charged) : 0;
  const endY2 = last ? y(last.credits) : 0;
  // End labels only when they sit well apart; otherwise the legend and tooltip carry identity.
  const showEnds = last && Math.abs(endY1 - endY2) >= 16;
  const labelEvery = points.length > 8 ? 2 : 1;

  return (
    <figure className="viz" aria-labelledby="viz-title">
      <figcaption className="viz-head">
        <span id="viz-title" className="viz-title">
          {title}
        </span>
        <span className="viz-legend" aria-hidden>
          <span className="viz-key">
            <svg width="22" height="10" viewBox="0 0 22 10">
              <line x1="1" y1="5" x2="21" y2="5" className="viz-line-1" />
              <circle cx="11" cy="5" r="4" className="viz-dot-1" />
            </svg>
            {chargedKey}
          </span>
          <span className="viz-key">
            <svg width="22" height="10" viewBox="0 0 22 10">
              <line x1="1" y1="5" x2="21" y2="5" className="viz-line-2" />
              <rect x="7" y="1" width="8" height="8" rx="1.5" className="viz-dot-2" />
            </svg>
            {creditsKey}
          </span>
        </span>
      </figcaption>
      <div className="viz-scroll">
        <svg
          className="viz-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="group"
          aria-label={`${title}. Each period is a link; the table below lists the same figures.`}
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
            i % labelEvery === (points.length - 1) % labelEvery ? (
              <text
                key={p.id}
                x={x(i)}
                y={H - M.bottom + 20}
                textAnchor="middle"
                className="viz-tick"
                aria-hidden
              >
                {p.label}
              </text>
            ) : null,
          )}
          <path d={path("charged")} className="viz-line-1" aria-hidden />
          <path d={path("credits")} className="viz-line-2" aria-hidden />
          {points.map((p, i) => (
            <g key={p.id} aria-hidden>
              <circle cx={x(i)} cy={y(p.charged)} r="4" className="viz-dot-1" />
              <rect x={x(i) - 4} y={y(p.credits) - 4} width="8" height="8" rx="1.5" className="viz-dot-2" />
            </g>
          ))}
          {showEnds && last ? (
            <g aria-hidden>
              <text x={M.left + PW + 12} y={endY1} dy="0.32em" className="viz-end">
                {axisMoney(last.charged)} charged
              </text>
              <text x={M.left + PW + 12} y={endY2} dy="0.32em" className="viz-end">
                {axisMoney(last.credits)} credits
              </text>
            </g>
          ) : null}
          {points.map((p, i) => {
            const net = p.charged - p.credits;
            const left = x(i) > M.left + PW / 2;
            const bx = left ? x(i) - 12 - 196 : x(i) + 12;
            return (
              <a
                key={p.id}
                href={`/gst-hst/${p.id}`}
                className="viz-hit"
                aria-label={`${p.label}: GST/HST charged ${formatCents(p.charged)}, ${creditsName} ${formatCents(p.credits)}, net tax ${formatCents(net)}. ${openLabel}`}
              >
                <rect x={M.left + band * i} y={M.top} width={band} height={PH} className="viz-band" />
                <g className="viz-tip">
                  <line x1={x(i)} x2={x(i)} y1={M.top} y2={M.top + PH} className="viz-cross" />
                  <rect x={bx} y={M.top + 4} width="196" height="84" rx="8" className="viz-tip-box" />
                  <text x={bx + 12} y={M.top + 24} className="viz-tip-title">
                    {p.label}
                  </text>
                  <text x={bx + 12} y={M.top + 42} className="viz-tip-text">
                    Charged {formatCents(p.charged)}
                  </text>
                  <text x={bx + 12} y={M.top + 58} className="viz-tip-text">
                    Credits {formatCents(p.credits)}
                  </text>
                  <text x={bx + 12} y={M.top + 74} className="viz-tip-text">
                    Net tax {formatCents(net)}
                  </text>
                </g>
              </a>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}

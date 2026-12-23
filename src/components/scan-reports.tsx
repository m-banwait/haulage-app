import Link from "next/link";
import { formatUsd, SCAN_STATUS_LABEL, scanMetrics, type ScanStatus } from "@/domain/scans";
import { FIELD_LABEL } from "@/domain/scanReading";
import { isIsoDate, monthRange, todayIn } from "@/lib/dates";
import { Dash, Stat } from "@/components/ui";
import type { Ctx } from "@/server/context";

function pct(n: number, of: number): string {
  return of === 0 ? "—" : `${Math.round((n / of) * 100)}%`;
}

/** C03 · Scanning: what was read, how often the readers agreed, what people changed, and the cost. */
export async function ScanReports({ ctx, params }: { ctx: Ctx; params: Record<string, string | undefined> }) {
  const month = monthRange(todayIn(ctx.timezone).slice(0, 7));
  const from = isIsoDate(params.from) ? params.from! : month.start;
  const to = isIsoDate(params.to) ? params.to! : month.end;
  const m = await scanMetrics(ctx, { from, to });
  const totalScans = Object.values(m.scans).reduce((a, b) => a + b, 0);
  return (
    <div className="stack">
      <form
        className="card filters filters-compact"
        method="get"
        action="/reports"
        aria-label="Scanning period"
      >
        <input type="hidden" name="tab" value="scanning" />
        <div className="field">
          <label htmlFor="s-from">Uploaded from</label>
          <input id="s-from" type="date" name="from" defaultValue={from} />
        </div>
        <div className="field">
          <label htmlFor="s-to">to</label>
          <input id="s-to" type="date" name="to" defaultValue={to} />
        </div>
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
        </div>
      </form>

      <div className="grid grid-4">
        <Stat
          label="Scans"
          value={totalScans}
          note={`${m.pages} page${m.pages === 1 ? "" : "s"}`}
          href="/scans?view=all"
        />
        <Stat
          label="Tickets read"
          value={m.ticketsRead}
          note={`${pct(m.ticketsBoth, m.ticketsRead)} found by both readers · ${m.ticketsByHand} split by hand`}
        />
        <Stat
          label="Suggestions kept at approval"
          value={pct(m.approved.kept, m.approved.checked)}
          note={`${m.approved.tickets} approved ticket${m.approved.tickets === 1 ? "" : "s"} from readings`}
        />
        <Stat
          label="Estimated reading cost"
          value={formatUsd(m.costMicroUsd)}
          note={`${m.tokens.input.toLocaleString("en-CA")} tokens in · ${m.tokens.output.toLocaleString("en-CA")} out`}
        />
      </div>

      <div className="grid grid-2">
        <section className="card flush" aria-labelledby="sr-status-h">
          <div className="card-header">
            <h2 id="sr-status-h">Scans by status</h2>
          </div>
          <table className="dense">
            <tbody>
              {(Object.keys(SCAN_STATUS_LABEL) as ScanStatus[]).map((s) => (
                <tr key={s}>
                  <td>{SCAN_STATUS_LABEL[s]}</td>
                  <td className="num">{m.scans[s] || <Dash />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="card flush" aria-labelledby="sr-calls-h">
          <div className="card-header">
            <h2 id="sr-calls-h">Reader calls</h2>
          </div>
          <table className="dense">
            <tbody>
              <tr>
                <td>Calls (two per page group)</td>
                <td className="num">{m.calls.total}</td>
              </tr>
              <tr>
                <td>Answered</td>
                <td className="num">
                  {m.calls.ok} <span className="meta">({pct(m.calls.ok, m.calls.total)})</span>
                </td>
              </tr>
              <tr>
                <td>Timed out</td>
                <td className="num">{m.calls.timeout || <Dash />}</td>
              </tr>
              <tr>
                <td>Service errors</td>
                <td className="num">{m.calls.failed || <Dash />}</td>
              </tr>
              <tr>
                <td>Declined</td>
                <td className="num">{m.calls.refused || <Dash />}</td>
              </tr>
              <tr>
                <td>Answer not usable</td>
                <td className="num">{m.calls.invalid || <Dash />}</td>
              </tr>
              <tr>
                <td>Average time per answered call</td>
                <td className="num">{m.calls.avgSeconds === null ? <Dash /> : `${m.calls.avgSeconds} s`}</td>
              </tr>
              <tr>
                <td>Scans retried · gave up (split by hand)</td>
                <td className="num">
                  {m.jobs.retried} · {m.jobs.dead}
                </td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>

      <section className="card flush" aria-labelledby="sr-fields-h">
        <div className="card-header">
          <h2 id="sr-fields-h">How the two readers compared, by field</h2>
        </div>
        {m.fieldStatus.length === 0 ? (
          <p className="card-note small">No tickets were read in this period.</p>
        ) : (
          <div className="table-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col" className="num">
                    Same
                  </th>
                  <th scope="col" className="num">
                    Unclear
                  </th>
                  <th scope="col" className="num">
                    One reader only
                  </th>
                  <th scope="col" className="num">
                    Differ
                  </th>
                  <th scope="col" className="num">
                    Blank
                  </th>
                </tr>
              </thead>
              <tbody>
                {m.fieldStatus.map((f) => (
                  <tr key={f.field}>
                    <td>{FIELD_LABEL[f.field] ?? f.field}</td>
                    <td className="num">{f.agreed}</td>
                    <td className="num">{f.unclear || <Dash />}</td>
                    <td className="num">{f.one_reader || <Dash />}</td>
                    <td className="num">{f.conflict || <Dash />}</td>
                    <td className="num">{f.blank || <Dash />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card flush" aria-labelledby="sr-kept-h">
        <div className="card-header">
          <h2 id="sr-kept-h">Suggestions people changed before approval</h2>
        </div>
        {m.approved.tickets === 0 ? (
          <p className="card-note small">No ticket read in this period has been approved yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col" className="num">
                    Suggested
                  </th>
                  <th scope="col" className="num">
                    Kept
                  </th>
                  <th scope="col" className="num">
                    Changed
                  </th>
                </tr>
              </thead>
              <tbody>
                {m.approved.byField.map((f) => (
                  <tr key={f.field}>
                    <td>{f.field}</td>
                    <td className="num">{f.suggested}</td>
                    <td className="num">{f.kept}</td>
                    <td className="num">{f.suggested - f.kept || <Dash />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="card-note meta">
          Compares what the reading filled in with the approved version of each ticket. Fields left empty for
          a person to read are not counted. Costs are estimates from token counts in US dollars; the Anthropic
          invoice is final. <Link href="/scans?view=all">All scans</Link>
        </p>
      </section>
    </div>
  );
}

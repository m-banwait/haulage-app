import { CheckCircle2, Circle, XCircle } from "lucide-react";
import Link from "next/link";
import {
  checklistVisibilityAction,
  dailyReconciliationAction,
  goLiveAction,
  setCutoverAction,
  setOwnerAction,
  signOffAction,
} from "@/app/actions/launch";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import {
  dailyFigures,
  launchPage,
  OWNER_AREA_LABEL,
  SIGNOFF_GROUP_LABEL,
  type SignoffGroup,
  type SignoffState,
} from "@/domain/launch";
import { openingStatus } from "@/domain/openingBalances";
import { formatDate, formatDateTime, isIsoDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Launch" };

function StateIcon({ state }: { state: "done" | "todo" | "blocked" }) {
  const Icon = state === "done" ? CheckCircle2 : state === "blocked" ? XCircle : Circle;
  const label = state === "done" ? "Done" : state === "blocked" ? "Not yet" : "Open";
  return (
    <span className={`launch-state ${state}`} role="img" aria-label={label}>
      <Icon size={18} aria-hidden />
    </span>
  );
}

function Signoff({ s, tz }: { s: SignoffState; tz: string }) {
  const done = s.outcome !== null;
  return (
    <li>
      <StateIcon state={done ? "done" : "todo"} />
      <div>
        <strong>{s.def.label}</strong>
        {s.def.required ? null : <span className="meta"> · optional</span>}
        {done ? (
          <div className="meta">
            {s.outcome === "not_applicable" ? "Not needed" : "Signed off"} by {s.signed_by_name},{" "}
            {formatDateTime(s.signed_at, tz)}
            {s.note ? ` — ${s.note}` : ""}
          </div>
        ) : null}
      </div>
      <div />
      <div className="launch-detail stack" style={{ gap: 8 }}>
        <p className="small muted">{s.def.detail}</p>
        {done ? (
          <ActionForm action={signOffAction} className="row" aria-label={`Reopen: ${s.def.label}`}>
            <input type="hidden" name="item" value={s.def.item} />
            <input type="hidden" name="outcome" value="reopened" />
            <TextField name="note" label="Why reopen" maxLength={1000} />
            <SubmitButton variant="secondary" small pendingLabel="Saving…">
              Reopen
            </SubmitButton>
          </ActionForm>
        ) : (
          <ActionForm action={signOffAction} className="row" aria-label={`Sign off: ${s.def.label}`}>
            <input type="hidden" name="item" value={s.def.item} />
            <TextField
              name="note"
              label="Note (what you checked, or why it is not needed)"
              maxLength={1000}
            />
            <SubmitButton name="outcome" value="done" small variant="ok" pendingLabel="Saving…">
              Sign off
            </SubmitButton>
            <SubmitButton
              name="outcome"
              value="not_applicable"
              small
              variant="secondary"
              pendingLabel="Saving…"
            >
              Not needed
            </SubmitButton>
          </ActionForm>
        )}
        {s.history.length > 1 ? (
          <details>
            <summary className="small">History ({s.history.length})</summary>
            <ul className="small">
              {s.history.map((h, i) => (
                <li key={i}>
                  {formatDateTime(h.signed_at, tz)} · {h.signed_by_name} ·{" "}
                  {h.outcome === "done"
                    ? "signed off"
                    : h.outcome === "not_applicable"
                      ? "not needed"
                      : "reopened"}
                  {h.note ? ` — ${h.note}` : ""}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </li>
  );
}

export default async function LaunchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="the launch settings" />;
  const sp = await searchParams;
  const [page, opening] = await Promise.all([launchPage(ctx), openingStatus(ctx)]);
  const figureDate = isIsoDate(sp.date) ? sp.date : page.today;
  const figures = await dailyFigures(ctx, figureDate);
  const { launch } = page;
  const live = launch.status === "live";
  const groups: SignoffGroup[] = ["business", "accountant", "filing", "deployment"];
  const before = page.signoffs.filter((s) => s.def.phase === "before");
  const after = page.signoffs.filter((s) => s.def.phase === "after");

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Launch"
        subtitle="Cutover, opening balances, readiness checks, going live and the daily check after it."
      />
      {page.isDemo ? (
        <Notice tone="info">
          This is the demo company. Use it to rehearse the launch: nothing here affects your real company.
        </Notice>
      ) : null}

      <section className="card stack" aria-labelledby="readiness-h" id="readiness">
        <h2 id="readiness-h">Launch readiness</h2>
        <p className="small muted">
          What the app checks by itself is kept apart from what people must confirm. A green automated check
          never stands in for your own review, your accountant, a filed return or a real deployment.
        </p>
        <div className="grid grid-3 grid-tiles">
          {page.readiness.map((g) => (
            <div key={g.key} className="card" style={{ boxShadow: "none" }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <h3>{g.label}</h3>
                <Badge tone={g.state === "complete" ? "ok" : g.state === "open" ? "warn" : undefined}>
                  {g.done} of {g.total}
                </Badge>
              </div>
              <p className="small muted">{g.note}</p>
            </div>
          ))}
        </div>
      </section>

      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card flush" aria-labelledby="auto-h">
            <div className="card-header">
              <h2 id="auto-h">Automated checks</h2>
              <Badge tone={page.checks.every((c) => c.ok) ? "ok" : "warn"}>
                {page.checks.filter((c) => c.ok).length} of {page.checks.length} pass
              </Badge>
            </div>
            <ul className="launch-list">
              {page.checks.map((c) => (
                <li key={c.key}>
                  <StateIcon state={c.ok ? "done" : c.required ? "blocked" : "todo"} />
                  <div>
                    <strong>{c.label}</strong>
                    {c.required ? null : <span className="meta"> · advice</span>}
                  </div>
                  {c.ok ? <span /> : <Link href={c.href}>Fix</Link>}
                  <p className="launch-detail small muted">{c.detail}</p>
                </li>
              ))}
            </ul>
          </section>

          {groups.map((g) => {
            const items = before.filter((s) => s.def.group === g);
            if (!items.length) return null;
            return (
              <section key={g} className="card flush launch-group" aria-labelledby={`g-${g}`}>
                <div className="card-header">
                  <h2 id={`g-${g}`}>{SIGNOFF_GROUP_LABEL[g]}</h2>
                </div>
                <ul className="launch-list">
                  {items.map((s) => (
                    <Signoff key={s.def.item} s={s} tz={ctx.timezone} />
                  ))}
                </ul>
              </section>
            );
          })}

          {live ? (
            <>
              <section className="card flush" aria-labelledby="first-h">
                <div className="card-header">
                  <h2 id="first-h">After going live</h2>
                </div>
                <ul className="launch-list">
                  {page.firstDocs.map((d) => (
                    <li key={d.kind}>
                      <StateIcon state={d.id ? "done" : "todo"} />
                      <div>
                        <strong>{d.label}</strong>
                        <div className="meta">
                          {d.id && d.href ? (
                            <>
                              <Link href={d.href}>{d.number}</Link> · {formatDateTime(d.at, ctx.timezone)}
                            </>
                          ) : (
                            "None yet."
                          )}
                        </div>
                      </div>
                      <span />
                    </li>
                  ))}
                </ul>
                <ul className="launch-list">
                  {after.map((s) => (
                    <Signoff key={s.def.item} s={s} tz={ctx.timezone} />
                  ))}
                </ul>
              </section>
            </>
          ) : null}

          <section className="card stack" aria-labelledby="daily-h" id="daily">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2 id="daily-h">Daily reconciliation</h2>
              {page.firstPeriod ? (
                <span className="meta">
                  First period: {formatDate(page.firstPeriod.start)} to {formatDate(page.firstPeriod.end)}
                </span>
              ) : null}
            </div>
            <p className="small muted">
              Each figure is worked out two independent ways. They should agree to the cent. Reconcile every
              day through the first GST/HST period after going live; a difference must be explained before
              saving.
            </p>
            <form method="get" className="row" aria-label="Figures for a date">
              <div className="field">
                <label htmlFor="fig-date">Figures as of</label>
                <input id="fig-date" type="date" name="date" defaultValue={figureDate} max={page.today} />
              </div>
              <button className="btn" type="submit">
                Show
              </button>
            </form>
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Daily figures as of {formatDate(figureDate)}</caption>
                <thead>
                  <tr>
                    <th scope="col">Figure</th>
                    <th scope="col" className="num">
                      First way
                    </th>
                    <th scope="col" className="num">
                      Second way
                    </th>
                    <th scope="col" className="num">
                      Difference
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {figures.map((f) => (
                    <tr key={f.key}>
                      <th scope="row" style={{ textAlign: "left", fontWeight: 500 }}>
                        {f.label}
                      </th>
                      <td className="num">
                        {formatCents(f.a)}
                        <div className="meta">{f.aLabel}</div>
                      </td>
                      <td className="num">
                        {formatCents(f.b)}
                        <div className="meta">{f.bLabel}</div>
                      </td>
                      <td className="num">
                        {f.difference === 0 ? (
                          <Badge tone="ok">✓ Agrees</Badge>
                        ) : (
                          <Badge tone="err">{formatCents(f.difference)}</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {launch.cutover_date ? (
              <ActionForm
                action={dailyReconciliationAction}
                className="stack-form"
                aria-label="Save the daily check"
              >
                <input type="hidden" name="check_date" value={figureDate} />
                <TextAreaField
                  name="note"
                  label="Note"
                  hint="Required when a figure does not agree: say what caused it."
                  maxLength={1000}
                  rows={2}
                />
                <div>
                  <SubmitButton>Save the check for {formatDate(figureDate)}</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="small muted">Set the cutover date to start saving daily checks.</p>
            )}
            {live && page.daysToReconcile.length ? (
              <Notice tone="warn">
                Days not yet reconciled in the first period:{" "}
                {page.daysToReconcile.slice(0, 10).map((d, i) => (
                  <span key={d}>
                    {i > 0 ? ", " : ""}
                    <Link href={`/settings/launch?date=${d}#daily`}>{formatDate(d)}</Link>
                  </span>
                ))}
                {page.daysToReconcile.length > 10 ? ` and ${page.daysToReconcile.length - 10} more` : ""}.
              </Notice>
            ) : null}
            {page.reconciliations.length ? (
              <div className="table-wrap">
                <table>
                  <caption className="sr-only">Saved daily checks</caption>
                  <thead>
                    <tr>
                      <th scope="col">Day</th>
                      <th scope="col" className="num">
                        Difference
                      </th>
                      <th scope="col">Note</th>
                      <th scope="col">Saved by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.reconciliations.map((r) => (
                      <tr key={r.id}>
                        <td className="nowrap">{formatDate(r.check_date)}</td>
                        <td className="num">
                          {Number(r.difference_cents) === 0
                            ? "✓ None"
                            : formatCents(Number(r.difference_cents))}
                        </td>
                        <td>{r.note ?? <span className="muted">—</span>}</td>
                        <td className="nowrap">
                          {r.recorded_by_name}, {formatDateTime(r.recorded_at, ctx.timezone)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>
        </div>

        <aside className="stack">
          <section className="card stack" aria-labelledby="live-h">
            <h2 id="live-h">Go live</h2>
            {live ? (
              <>
                <Badge tone="ok">Live</Badge>
                <p className="small">
                  Recorded by {launch.live_by_name} on {formatDateTime(launch.live_at, ctx.timezone)}.
                </p>
                {launch.live_note ? <p className="small muted">{launch.live_note}</p> : null}
              </>
            ) : (
              <>
                <p className="small muted">
                  Going live records who authorized the switch and when. Records are real from the first day:
                  practise in the demo company, not here.
                </p>
                {page.goLiveBlockers.length ? (
                  <div className="stack" style={{ gap: 6 }}>
                    <strong className="small">Still needed:</strong>
                    <ul className="small">
                      {page.goLiveBlockers.map((b) => (
                        <li key={b}>{b}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <Badge tone="ok">✓ Ready to record</Badge>
                )}
                <ActionForm
                  action={goLiveAction}
                  className="stack-form"
                  aria-label="Record go-live"
                  confirm="Record that this company is live? This cannot be undone."
                >
                  <TextAreaField
                    name="note"
                    label="Authorized by"
                    hint="Who approved going live, and on what basis."
                    required
                    rows={2}
                    maxLength={1000}
                  />
                  <div>
                    <SubmitButton disabled={!page.canGoLive}>Record go-live</SubmitButton>
                  </div>
                </ActionForm>
              </>
            )}
          </section>

          <section className="card stack" aria-labelledby="cutover-h" id="cutover">
            <h2 id="cutover-h">Cutover date</h2>
            <p className="small muted">
              The first day the app keeps the records. Anything still open the day before comes in as opening
              balances.
            </p>
            {live || opening.batches > 0 ? (
              <p>
                <strong>{launch.cutover_date ? formatDate(launch.cutover_date) : "Not set"}</strong>
                <br />
                <span className="meta">
                  Fixed: {live ? "the company is live." : "opening balances were posted."}
                </span>
              </p>
            ) : (
              <ActionForm action={setCutoverAction} className="stack-form" aria-label="Cutover date">
                <input type="hidden" name="revision" value={launch.revision} />
                <TextField
                  name="cutover_date"
                  label="Cutover date"
                  type="date"
                  required
                  defaultValue={launch.cutover_date}
                />
                <div>
                  <SubmitButton>Save cutover date</SubmitButton>
                </div>
              </ActionForm>
            )}
          </section>

          <section className="card stack" aria-labelledby="opening-h">
            <h2 id="opening-h">Opening balances</h2>
            <p className="small">
              {opening.batches === 0
                ? "Nothing imported yet."
                : `${opening.tickets} ticket${opening.tickets === 1 ? "" : "s"} in ${opening.batches} batch${opening.batches === 1 ? "" : "es"}; ${opening.unverified} not yet checked.`}
            </p>
            <div>
              <Link className="btn" href="/settings/launch/opening">
                Opening balances
              </Link>
            </div>
            <p className="small muted">
              Customers, drivers, brokers, sites, jobs and rates can be brought in from spreadsheets in{" "}
              <Link href="/settings/imports">Settings → Imports</Link>.
            </p>
          </section>

          <section className="card stack" aria-labelledby="owners-h" id="owners">
            <h2 id="owners-h">Owners</h2>
            <p className="small muted">Who keeps each kind of open item moving after launch.</p>
            {page.owners.map((o) => (
              <ActionForm
                key={o.area}
                action={setOwnerAction}
                className="stack-form"
                aria-label={OWNER_AREA_LABEL[o.area].label}
              >
                <input type="hidden" name="area" value={o.area} />
                <SelectField
                  name="user_id"
                  label={OWNER_AREA_LABEL[o.area].label}
                  hint={OWNER_AREA_LABEL[o.area].detail}
                  defaultValue={o.user_id ?? ""}
                  options={page.members.map((m) => ({ value: m.user_id, label: m.name }))}
                />
                <div>
                  <SubmitButton small variant="secondary">
                    Save
                  </SubmitButton>
                </div>
              </ActionForm>
            ))}
          </section>

          <section className="card stack" aria-labelledby="backup-h">
            <h2 id="backup-h">Backups</h2>
            <p className="small">
              {page.backups.lastBackup
                ? `Last backup ${page.backups.backupAgeHours} hours ago.`
                : "No backup recorded yet."}{" "}
              {page.backups.lastRestoreCheck
                ? `Last restore check ${formatDate(new Date(page.backups.lastRestoreCheck.recorded_at).toISOString().slice(0, 10))}.`
                : "No restore check yet."}
            </p>
            <div>
              <Link className="btn" href="/settings/backups">
                Backups and restore
              </Link>
            </div>
          </section>

          <section className="card stack" aria-labelledby="overview-h">
            <h2 id="overview-h">Overview checklist</h2>
            <p className="small muted">
              {launch.checklist_hidden_at
                ? "Hidden from the Overview."
                : "Shown on the Overview until you hide it."}
            </p>
            <ActionForm action={checklistVisibilityAction} aria-label="Overview checklist">
              <input type="hidden" name="hide" value={launch.checklist_hidden_at ? "0" : "1"} />
              <SubmitButton small variant="secondary">
                {launch.checklist_hidden_at ? "Show it again" : "Hide it"}
              </SubmitButton>
            </ActionForm>
          </section>
        </aside>
      </div>
    </>
  );
}

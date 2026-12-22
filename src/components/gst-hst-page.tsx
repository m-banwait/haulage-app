import Link from "next/link";
import {
  addFrequencyAction,
  addTaxRateAction,
  generatePeriodsAction,
  updatePeriodDueDatesAction,
  updateReturnModeAction,
  updateTaxProfileAction,
} from "@/app/actions/tax";
import { ActionForm, CheckboxField, SelectField, SubmitButton, TextField } from "@/components/forms";
import { Badge, EmptyState, Forbidden, Notice, PageHeader } from "@/components/ui";
import {
  getTaxProfile,
  listFrequencies,
  listPeriods,
  listTaxRates,
  RETURN_MODE_LABEL,
  setupIssues,
} from "@/domain/tax";
import { listActiveMemberNames } from "@/domain/users";
import { addDays, formatDate, todayIn } from "@/lib/dates";
import { keepUntil } from "@/lib/gstReturn";
import { findGaps, fiscalYearEnd } from "@/lib/taxCalendar";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const FREQ_LABEL = { monthly: "Monthly", quarterly: "Quarterly", annual: "Annual" } as const;
const METHOD_LABEL = {
  unconfirmed: "Not confirmed",
  regular: "Regular method",
  quick: "Quick Method",
} as const;

function pct(rate: string) {
  return `${(Number(rate) * 100).toFixed(3).replace(/\.?0+$/, "")}%`;
}

/** Settings → GST/HST (T01): registration, method, frequency, periods and rates. Returns are prepared in GST/HST returns. */
export async function GstHstPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "tax.configure")) return <Forbidden what="GST/HST settings" />;
  const today = todayIn(ctx.timezone);
  const [profile, frequencies, periods, rates, members, issues] = await Promise.all([
    getTaxProfile(ctx),
    listFrequencies(ctx),
    listPeriods(ctx),
    listTaxRates(ctx),
    listActiveMemberNames(ctx),
    setupIssues(ctx),
  ]);
  const taxIssues = issues.filter((i) => i.area === "GST/HST");
  const contractorIssues = issues.filter((i) => i.area === "Drivers" || i.area === "Brokers");
  const currentFreq = frequencies.find(
    (f) => f.effective_from <= today && (!f.effective_to || f.effective_to > today),
  );
  const currentPeriod = periods.find((p) => p.start_date <= today && p.end_date >= today);
  const gaps = findGaps(periods);

  // Suggest the next fiscal year to generate.
  let suggestion: number | null = null;
  if (profile.fiscal_year_end_month && profile.fiscal_year_end_day) {
    const m = profile.fiscal_year_end_month;
    const d = profile.fiscal_year_end_day;
    const after = periods.length ? periods[periods.length - 1]!.end_date : addDays(today, -1);
    const y0 = Number(after.slice(0, 4));
    suggestion = [y0, y0 + 1, y0 + 2].find((y) => fiscalYearEnd(y, m, d) > after) ?? y0 + 1;
  }
  const yearOptions = suggestion ? [suggestion - 1, suggestion, suggestion + 1] : [];

  return (
    <>
      <PageHeader
        title="GST/HST"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Ontario, CAD. HST is recorded when an invoice is issued. Returns are not filed or paid from the app."
        actions={
          <Link className="btn" href="/gst-hst">
            {profile.return_mode === "app" ? "GST/HST returns" : "GST/HST reports"}
          </Link>
        }
      />

      <div className="grid grid-4">
        <div className="card stat">
          <span className="stat-label">GST/HST account</span>
          <span className="stat-value" style={{ fontSize: 20 }}>
            {profile.gst_hst_account ?? "Missing"}
          </span>
          <span className="stat-note">
            {profile.registration_effective_from
              ? `Registered from ${formatDate(profile.registration_effective_from)}`
              : "Registration date missing"}
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">Method</span>
          <span className="stat-value" style={{ fontSize: 20 }}>
            {METHOD_LABEL[profile.method]}
          </span>
          <span className="stat-note">
            {profile.method === "unconfirmed"
              ? "Confirm with the CRA account or your accountant"
              : `Confirmed ${formatDate(profile.method_confirmed_on)}${profile.method_confirmed_by_name ? ` by ${profile.method_confirmed_by_name}` : ""}`}
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">Filing frequency today</span>
          <span className="stat-value" style={{ fontSize: 20 }}>
            {currentFreq ? FREQ_LABEL[currentFreq.frequency] : "None"}
          </span>
          <span className="stat-note">
            {currentFreq
              ? currentFreq.confirmed
                ? "✓ Confirmed"
                : "! Not confirmed — do not guess"
              : "Add the frequency below"}
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">Current reporting period</span>
          <span className="stat-value" style={{ fontSize: 20 }}>
            {currentPeriod
              ? `${formatDate(currentPeriod.start_date)} – ${formatDate(currentPeriod.end_date)}`
              : "None"}
          </span>
          <span className="stat-note">
            {currentPeriod
              ? `File by ${formatDate(currentPeriod.filing_due_date)} · pay by ${formatDate(currentPeriod.payment_due_date)}`
              : "Generate the periods below"}
          </span>
        </div>
      </div>

      {taxIssues.length > 0 ? (
        <Notice tone="warn" title="Missing or unconfirmed GST/HST setup">
          <ul>
            {taxIssues.map((i, n) => (
              <li key={n}>
                {i.severity === "blocker" ? <strong>Needed: </strong> : null}
                {i.message}
              </li>
            ))}
          </ul>
        </Notice>
      ) : (
        <Notice tone="ok">GST/HST settings are complete for today.</Notice>
      )}
      {profile.method === "quick" ? (
        <Notice tone="err" title="Quick Method selected">
          Regular-method results are disabled for this company. Resolve the calculation approach with your
          accountant before launch.
        </Notice>
      ) : null}

      <section className="card" aria-labelledby="mode-h">
        <h2 id="mode-h">Return preparation</h2>
        <p className="meta" style={{ marginTop: 0 }}>
          Now: <strong>{RETURN_MODE_LABEL[profile.return_mode]}</strong>. Either way, HST is recorded on every
          invoice, credit note and advance, input tax credits are recorded on supplier invoices, and both
          registers stay in GST/HST with their CSV exports.
        </p>
        <ActionForm action={updateReturnModeAction} className="stack-form" aria-label="Return preparation">
          <input type="hidden" name="revision" value={profile.revision} />
          <fieldset className="choice-list">
            <legend className="sr-only">Where GST/HST returns are prepared</legend>
            <label className="check">
              <input
                type="radio"
                name="return_mode"
                value="app"
                defaultChecked={profile.return_mode === "app"}
              />
              <span>
                <strong>{RETURN_MODE_LABEL.app}</strong>
                <span className="meta block">
                  Worksheet, outside entries, exceptions, approve and lock, accountant package, and records of
                  the filing and payment.
                </span>
              </span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="return_mode"
                value="external"
                defaultChecked={profile.return_mode === "external"}
              />
              <span>
                <strong>{RETURN_MODE_LABEL.external}</strong>
                <span className="meta block">
                  GST/HST shows sales tax and input tax credits by reporting period, with due dates as
                  reminders. No worksheet, approval, filing or payment records here.
                </span>
              </span>
            </label>
          </fieldset>
          <div className="form-actions">
            <SubmitButton variant="secondary">Save return preparation</SubmitButton>
          </div>
        </ActionForm>
      </section>

      <section className="card" aria-labelledby="profile-h">
        <h2 id="profile-h">Registration and method</h2>
        <ActionForm
          action={updateTaxProfileAction}
          className="stack-form"
          aria-label="GST/HST registration and method"
        >
          <input type="hidden" name="revision" value={profile.revision} />
          <div className="form-grid form-grid-3">
            <TextField
              name="legal_name"
              label="Legal name (as registered)"
              defaultValue={profile.legal_name}
            />
            <TextField name="business_name" label="Business name" defaultValue={profile.business_name} />
            <TextField
              name="gst_hst_account"
              label="GST/HST program account"
              defaultValue={profile.gst_hst_account}
              hint="9 digits, RT and 4 digits, e.g. 123456789RT0001."
            />
            <TextField
              name="registration_effective_from"
              label="Registered from"
              type="date"
              defaultValue={profile.registration_effective_from}
            />
            <TextField
              name="registration_effective_to"
              label="Registered until (if cancelled)"
              type="date"
              defaultValue={profile.registration_effective_to}
            />
            <div className="field">
              <span className="label">Province</span>
              <span>Ontario (13% HST)</span>
            </div>
            <SelectField
              name="method"
              label="Method"
              required
              allowEmpty={false}
              defaultValue={profile.method}
              options={[
                { value: "unconfirmed", label: "Not confirmed yet" },
                { value: "regular", label: "Regular method" },
                { value: "quick", label: "Quick Method" },
              ]}
              hint="Check the CRA business account or ask your accountant. Do not guess."
            />
            <TextField
              name="method_confirmed_on"
              label="Method confirmed on"
              type="date"
              defaultValue={profile.method_confirmed_on}
            />
            <SelectField
              name="filer_type"
              label="Business structure"
              required
              allowEmpty={false}
              defaultValue={profile.filer_type}
              options={[
                { value: "corporation", label: "Corporation" },
                { value: "individual", label: "Sole proprietor or partnership (individual)" },
              ]}
              hint="Changes the annual filing deadline."
            />
            <SelectField
              name="fiscal_year_end_month"
              label="Fiscal year-end month"
              defaultValue={profile.fiscal_year_end_month ? String(profile.fiscal_year_end_month) : ""}
              options={MONTHS.map((m, i) => ({ value: String(i + 1), label: m }))}
              placeholder="Not set"
            />
            <TextField
              name="fiscal_year_end_day"
              label="Fiscal year-end day"
              inputMode="numeric"
              defaultValue={profile.fiscal_year_end_day}
              hint="Usually the last day of the month, e.g. 31."
            />
            <SelectField
              name="reviewer_user_id"
              label="GST/HST reviewer"
              defaultValue={profile.reviewer_user_id}
              options={members.map((m) => ({ value: m.user_id, label: m.name }))}
              placeholder="No reviewer"
            />
            <TextField
              name="retention_years"
              label="Keep tax records for (years)"
              inputMode="numeric"
              defaultValue={profile.retention_years}
              hint="At least 6 years after the end of the fiscal year a period falls in. Longer if your accountant says so."
            />
          </div>
          <div className="form-actions">
            <SubmitButton>Save GST/HST settings</SubmitButton>
          </div>
        </ActionForm>
      </section>

      <section className="card" aria-labelledby="freq-h">
        <h2 id="freq-h">Filing frequency</h2>
        <p className="small muted">
          Dated history. Adding a new frequency ends the open one on the new start date.
        </p>
        {frequencies.length === 0 ? (
          <EmptyState title="No filing frequency recorded">Check the CRA account — do not guess.</EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Frequency</th>
                  <th scope="col">From</th>
                  <th scope="col">Last day</th>
                  <th scope="col">Confirmed</th>
                  <th scope="col">Note · added by</th>
                </tr>
              </thead>
              <tbody>
                {frequencies.map((f) => (
                  <tr key={f.id}>
                    <td>{FREQ_LABEL[f.frequency]}</td>
                    <td className="nowrap">{formatDate(f.effective_from)}</td>
                    <td className="nowrap">
                      {f.effective_to ? formatDate(addDays(f.effective_to, -1)) : "Open"}
                    </td>
                    <td>
                      {f.confirmed ? (
                        <Badge tone="ok">✓ Confirmed</Badge>
                      ) : (
                        <Badge tone="warn">! Not confirmed</Badge>
                      )}
                    </td>
                    <td>
                      {f.note ?? <span className="muted">—</span>}
                      <div className="meta">{f.created_by_name ?? "—"}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <details className="panel">
          <summary>Add a filing frequency</summary>
          <div className="panel-body">
            <ActionForm
              action={addFrequencyAction}
              className="stack-form"
              aria-label="Add a filing frequency"
            >
              <div className="form-grid form-grid-3">
                <SelectField
                  name="frequency"
                  label="Frequency"
                  required
                  options={[
                    { value: "monthly", label: "Monthly" },
                    { value: "quarterly", label: "Quarterly" },
                    { value: "annual", label: "Annual" },
                  ]}
                />
                <TextField name="effective_from" label="Starts on" type="date" required />
                <TextField name="note" label="Note" hint="e.g. Confirmed in CRA My Business Account." />
              </div>
              <CheckboxField name="confirmed" label="Confirmed with the CRA account or the accountant" />
              <div>
                <SubmitButton variant="secondary">Add frequency</SubmitButton>
              </div>
            </ActionForm>
          </div>
        </details>
      </section>

      <section className="card" aria-labelledby="periods-h">
        <div className="card-header">
          <h2 id="periods-h">Reporting periods</h2>
          <span className="meta">
            Calendar dates in Ontario time. Filing and payment deadlines are kept separately.
          </span>
        </div>
        {gaps.length > 0 ? (
          <Notice tone="err" title="Gap between reporting periods">
            <ul>
              {gaps.map((g) => (
                <li key={g.from}>
                  {formatDate(g.from)} to {formatDate(g.to)} is not covered.
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {periods.length === 0 ? (
          <EmptyState title="No reporting periods yet">
            Set the fiscal year-end and filing frequency, then generate the periods.
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Period</th>
                  <th scope="col">Frequency</th>
                  <th scope="col">Filing due</th>
                  <th scope="col">Payment due</th>
                  <th scope="col">Status</th>
                  <th scope="col">Keep records until</th>
                  <th scope="col">Deadlines</th>
                </tr>
              </thead>
              <tbody>
                {periods.map((p) => {
                  const isCurrent = p.start_date <= today && p.end_date >= today;
                  return (
                    <tr key={p.id} className={isCurrent ? "row-selected" : undefined}>
                      <td className="nowrap">
                        {p.start_date <= today ? (
                          <Link href={`/gst-hst/${p.id}`}>
                            {formatDate(p.start_date)} – {formatDate(p.end_date)}
                          </Link>
                        ) : (
                          <>
                            {formatDate(p.start_date)} – {formatDate(p.end_date)}
                          </>
                        )}
                        {isCurrent ? <div className="meta">Current period</div> : null}
                      </td>
                      <td>{FREQ_LABEL[p.frequency]}</td>
                      <td className="nowrap">{formatDate(p.filing_due_date)}</td>
                      <td className="nowrap">{formatDate(p.payment_due_date)}</td>
                      <td>{p.status === "open" ? <Badge>Open</Badge> : <Badge tone="info">Locked</Badge>}</td>
                      <td className="nowrap">
                        {formatDate(
                          keepUntil(
                            p.end_date,
                            profile.fiscal_year_end_month,
                            profile.fiscal_year_end_day,
                            profile.retention_years,
                          ),
                        )}
                      </td>
                      <td>
                        {p.status === "open" ? (
                          <details className="panel">
                            <summary>Change</summary>
                            <div className="panel-body">
                              <ActionForm
                                action={updatePeriodDueDatesAction}
                                className="stack-form"
                                aria-label={`Deadlines for the period ending ${p.end_date}`}
                              >
                                <input type="hidden" name="id" value={p.id} />
                                <TextField
                                  name="filing_due_date"
                                  label="Filing due"
                                  type="date"
                                  required
                                  defaultValue={p.filing_due_date}
                                />
                                <TextField
                                  name="payment_due_date"
                                  label="Payment due"
                                  type="date"
                                  required
                                  defaultValue={p.payment_due_date}
                                />
                                <div>
                                  <SubmitButton variant="secondary" small>
                                    Save deadlines
                                  </SubmitButton>
                                </div>
                              </ActionForm>
                            </div>
                          </details>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {suggestion ? (
          <ActionForm
            action={generatePeriodsAction}
            className="stack-form"
            aria-label="Generate reporting periods"
          >
            <div className="row" style={{ alignItems: "flex-end" }}>
              <SelectField
                name="fiscal_year"
                label="Generate the fiscal year ending"
                allowEmpty={false}
                defaultValue={String(suggestion)}
                options={yearOptions.map((y) => ({
                  value: String(y),
                  label: formatDate(
                    fiscalYearEnd(y, profile.fiscal_year_end_month!, profile.fiscal_year_end_day!),
                  ),
                }))}
              />
              <SubmitButton variant="secondary">Generate periods</SubmitButton>
            </div>
            <p className="meta">
              Uses the filing frequency in effect at the start of that fiscal year. Periods must follow on
              without a gap; overlaps are refused. Deadlines follow the CRA rules (one month after a monthly
              or quarterly period; three months after the year for annual corporations). A deadline on a
              weekend or holiday can be met on the next business day.
            </p>
          </ActionForm>
        ) : (
          <p className="meta">Set the fiscal year-end above to generate periods.</p>
        )}
      </section>

      <section className="card" aria-labelledby="rates-h">
        <h2 id="rates-h">Tax rates</h2>
        <p className="small muted">
          Dated rate schedule. Ordinary taxable Ontario work uses 13% HST; classification of each sale arrives
          with invoicing.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Code</th>
                <th scope="col">Label</th>
                <th scope="col" className="num">
                  Rate
                </th>
                <th scope="col">From</th>
                <th scope="col">Last day</th>
                <th scope="col">Rule version · source</th>
              </tr>
            </thead>
            <tbody>
              {rates.map((r) => (
                <tr key={r.id}>
                  <td>
                    <strong>{r.code}</strong>
                  </td>
                  <td>{r.label}</td>
                  <td className="num">{pct(r.rate)}</td>
                  <td className="nowrap">{formatDate(r.effective_from)}</td>
                  <td className="nowrap">
                    {r.effective_to ? formatDate(addDays(r.effective_to, -1)) : "Open"}
                  </td>
                  <td>
                    {r.rule_version}
                    {r.source_url ? (
                      <div className="meta">
                        <a href={r.source_url} target="_blank" rel="noopener noreferrer">
                          CRA source
                        </a>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details className="panel">
          <summary>Add a rate version</summary>
          <div className="panel-body">
            <ActionForm action={addTaxRateAction} className="stack-form" aria-label="Add a tax rate version">
              <div className="form-grid form-grid-3">
                <TextField name="code" label="Code" required defaultValue="HST-ON" />
                <TextField name="label" label="Label" required defaultValue="Ontario HST 13%" />
                <TextField name="rate_percent" label="Rate (%)" required inputMode="decimal" hint="e.g. 13" />
                <TextField name="effective_from" label="Starts on" type="date" required />
                <TextField name="rule_version" label="Rule version" required hint="e.g. ON-HST-2027-07" />
                <TextField name="source_url" label="Source link" hint="CRA page that announces the rate." />
              </div>
              <div>
                <SubmitButton variant="secondary">Add rate version</SubmitButton>
              </div>
            </ActionForm>
          </div>
        </details>
      </section>

      {contractorIssues.length > 0 ? (
        <section className="card" aria-labelledby="contractors-h">
          <h2 id="contractors-h">Contractor registration to check</h2>
          <p className="small muted">
            The company&apos;s registration does not establish a driver&apos;s or broker&apos;s status. Record
            each one on their page.
          </p>
          <ul className="checklist">
            {contractorIssues.map((i, n) => (
              <li key={n}>
                <Badge tone="warn">{i.area}</Badge> <Link href={i.href}>{i.message}</Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

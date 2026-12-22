import Link from "next/link";
import {
  addOutsideEntryAction,
  approveReturnAction,
  decideOutsideEntryAction,
  importOutsideEntriesAction,
  previewOutsideImportAction,
  reconcileOutsideAction,
  recordFilingAction,
  recordRemittanceAction,
  reviewTaxEventAction,
  unlockReturnAction,
  withdrawRemittanceAction,
} from "@/app/actions/taxReturns";
import { REGISTER_EVENT_LABEL } from "@/domain/billingReports";
import {
  FILING_METHOD_LABEL,
  FILING_METHODS,
  IMPORT_COLUMNS,
  IMPORT_TEMPLATE,
  outsideCompare,
  type CloseIssue,
  type CorrectionLink,
  type ExceptionDetail,
  type OutsideEntry,
  type PurchaseRow,
  type returnRights,
  type SalesRow,
  type UnclaimedDoc,
  type Worksheet,
} from "@/domain/taxReturns";
import { formatDate, formatDateTime } from "@/lib/dates";
import { LINE_LABEL, OUTSIDE_KIND, OUTSIDE_KINDS, type LineKey } from "@/lib/gstReturn";
import { centsToInput, formatCents, formatTaxRate } from "@/lib/money";
import {
  ActionForm,
  CheckboxField,
  FileField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { OutsideImport } from "@/components/outside-import";
import { periodLabel, periodRange } from "@/components/return-status";
import { Badge, Dash, EmptyState, Notice } from "@/components/ui";

type Rights = ReturnType<typeof returnRights>;

const CODE_LABEL: Record<string, string> = {
  "HST-ON": "HST 13% (Ontario)",
  "ZR-FREIGHT": "Zero-rated freight",
  EXEMPT: "Exempt",
};

const EVIDENCE_ACCEPT =
  ".csv,text/csv,application/pdf,image/jpeg,image/png,image/webp,.pdf,.jpg,.jpeg,.png,.webp";

// ---------------------------------------------------------------------------------- Shared bits

function IssueList({ issues, tone }: { issues: CloseIssue[]; tone: "err" | "warn" }) {
  if (!issues.length) return null;
  return (
    <Notice
      tone={tone}
      title={
        tone === "err"
          ? `Before this return can be approved (${issues.length})`
          : `Check before approving (${issues.length})`
      }
    >
      <ul className="issue-list">
        {issues.map((i) => (
          <li key={i.key}>
            {i.message}
            {i.href ? (
              <>
                {" "}
                <Link href={i.href}>{i.linkLabel ?? "Open"}</Link>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

function Money({ cents, strong }: { cents: number; strong?: boolean }) {
  return strong ? <strong>{formatCents(cents)}</strong> : <>{formatCents(cents)}</>;
}

// ---------------------------------------------------------------------------------- Worksheet

const LINE_SOURCE: Partial<Record<LineKey, { tab: string; label: string }>> = {
  "101": { tab: "sales", label: "Sales entries" },
  "103": { tab: "sales", label: "Sales entries" },
  "104": { tab: "outside", label: "Outside entries" },
  "106": { tab: "purchases", label: "Purchase entries" },
  "107": { tab: "outside", label: "Outside entries" },
  "110": { tab: "outside", label: "Outside entries" },
  "111": { tab: "outside", label: "Outside entries" },
  "205": { tab: "outside", label: "Outside entries" },
  "405": { tab: "outside", label: "Outside entries" },
};
const TOTAL_LINES = new Set<LineKey>(["105", "108", "109", "112", "113A", "113B", "113C"]);
const SHOWN_LINES: LineKey[] = [
  "101",
  "103",
  "104",
  "105",
  "106",
  "107",
  "108",
  "109",
  "110",
  "111",
  "112",
  "113A",
  "205",
  "405",
  "113B",
  "113C",
  "114",
  "115",
];

export function WorksheetTab({
  w,
  rights,
  base,
  tz,
}: {
  w: Worksheet;
  rights: Rights;
  base: string;
  tz: string;
}) {
  const { lines, totals, period } = w;
  const open = period.status === "open";
  const outsideKinds = OUTSIDE_KINDS.filter((k) => totals.outside[k].count > 0);
  return (
    <div className="stack" style={{ gap: 18 }}>
      {open ? (
        <>
          <IssueList issues={w.blockers} tone="err" />
          <IssueList issues={w.warnings} tone="warn" />
          {w.blockers.length === 0 ? (
            <Notice tone="ok" title="Ready to approve">
              Nothing blocks this return. Check the lines below, then approve and lock it.
            </Notice>
          ) : null}
        </>
      ) : w.current ? (
        <Notice tone="info" title={`Approved version ${w.current.version}`}>
          Approved by {w.current.approved_by_name} on {formatDateTime(w.current.approved_at, tz)}. These are
          the approved figures; the period is locked, so nothing in it can change.
          {w.current.warnings.length
            ? ` ${w.current.warnings.length} warning(s) were noted at approval.`
            : ""}
        </Notice>
      ) : null}

      <section className="card flush" aria-labelledby="lines-h" id="lines">
        <div className="card-header">
          <h2 id="lines-h">Return lines (regular method)</h2>
          <span className="meta">
            {open ? "Preview — not filed" : `Approved version ${w.current?.version ?? ""}`} · copy these into
            the CRA filing service
          </span>
        </div>
        <div className="table-wrap">
          <table className="lines-table">
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col">Description</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">Supporting entries</th>
              </tr>
            </thead>
            <tbody>
              {SHOWN_LINES.map((k) => {
                const src = LINE_SOURCE[k];
                const total = TOTAL_LINES.has(k);
                return (
                  <tr key={k} className={total ? "line-total" : undefined}>
                    <th scope="row" className="nowrap">
                      {k}
                    </th>
                    <td>{LINE_LABEL[k]}</td>
                    <td className="num nowrap">
                      {k === "101" ? (
                        <>
                          <strong>{formatCents(lines["101_dollars"] * 100).replace(/\.00$/, "")}</strong>
                          <div className="meta">Exact {formatCents(lines["101"])}</div>
                        </>
                      ) : (
                        <Money cents={lines[k]} strong={total || k === "114" || k === "115"} />
                      )}
                    </td>
                    <td>
                      {src ? (
                        <Link href={`${base}?tab=${src.tab}`} scroll={false}>
                          {src.label}
                        </Link>
                      ) : (
                        <span className="meta">Calculated</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="card-note meta">
          Line 101 is reported in whole dollars. Lines 114 and 115: only one of them has an amount.
        </p>
      </section>

      <section className="card flush" aria-labelledby="sources-h">
        <div className="card-header">
          <h2 id="sources-h">Where the figures come from</h2>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Line</th>
                <th scope="col" className="num">
                  Entries
                </th>
                <th scope="col" className="num">
                  Before tax
                </th>
                <th scope="col" className="num">
                  GST/HST
                </th>
              </tr>
            </thead>
            <tbody>
              {totals.salesByType.length === 0 ? (
                <tr>
                  <td>
                    <Link href={`${base}?tab=sales`}>Invoices, credit notes and advances</Link>
                  </td>
                  <td>101, 103</td>
                  <td className="num">0</td>
                  <td className="num">{formatCents(0)}</td>
                  <td className="num">{formatCents(0)}</td>
                </tr>
              ) : (
                totals.salesByType.map((t) => (
                  <tr key={t.event_type}>
                    <td>
                      <Link href={`${base}?tab=sales`}>{REGISTER_EVENT_LABEL[t.event_type]}</Link>
                    </td>
                    <td>101, 103</td>
                    <td className="num">{t.count}</td>
                    <td className="num">{formatCents(t.base)}</td>
                    <td className="num">{formatCents(t.tax)}</td>
                  </tr>
                ))
              )}
              <tr>
                <td>
                  <Link href={`${base}?tab=purchases`}>Input tax credits claimed on supplier invoices</Link>
                  {totals.purchases.reduced ? (
                    <div className="meta">
                      After {formatCents(totals.purchases.reduced)} of supplier credit notes
                    </div>
                  ) : null}
                </td>
                <td>106</td>
                <td className="num">{totals.purchases.count}</td>
                <td className="num">{formatCents(totals.purchases.base)}</td>
                <td className="num">{formatCents(totals.purchases.itc)}</td>
              </tr>
              {outsideKinds.map((k) => (
                <tr key={k}>
                  <td>
                    <Link href={`${base}?tab=outside`}>Outside: {OUTSIDE_KIND[k].label}</Link>
                  </td>
                  <td>{OUTSIDE_KIND[k].line}</td>
                  <td className="num">{totals.outside[k].count}</td>
                  <td className="num">
                    {OUTSIDE_KIND[k].base === "none" ? <Dash /> : formatCents(totals.outside[k].base)}
                  </td>
                  <td className="num">{formatCents(totals.outside[k].tax)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {outsideKinds.length === 0 ? (
          <p className="card-note meta">No accepted outside entries in this period.</p>
        ) : null}
      </section>

      {open ? <ApprovePanel w={w} rights={rights} /> : null}
    </div>
  );
}

function ApprovePanel({ w, rights }: { w: Worksheet; rights: Rights }) {
  const next = (w.versions[0]?.version ?? 0) + 1;
  if (!rights.close) {
    return (
      <Notice tone="plain">A person with the period close permission approves and locks this return.</Notice>
    );
  }
  if (w.blockers.length) {
    return (
      <section className="card" aria-labelledby="approve-h">
        <h2 id="approve-h">Approve and lock</h2>
        <p className="muted">Resolve the items listed at the top of this tab first.</p>
      </section>
    );
  }
  return (
    <section className="card" aria-labelledby="approve-h">
      <ActionForm
        action={approveReturnAction}
        className="stack-form"
        aria-label="Approve and lock this return"
      >
        <h2 id="approve-h">Approve and lock version {next}</h2>
        <p className="muted">
          Approving stores the summary PDF and detail CSV as version {next} and locks the period: invoices,
          credit notes, receipts and supplier invoices dated in it can no longer change its figures. It does
          not file the return with the CRA.
        </p>
        <input type="hidden" name="period_id" value={w.period.id} />
        <input type="hidden" name="fingerprint" value={w.fingerprint} />
        {w.warnings.length ? (
          <p className="warn-text">
            {w.warnings.length} warning{w.warnings.length === 1 ? " is" : "s are"} listed above. They are kept
            with the approved version.
          </p>
        ) : null}
        <TextAreaField name="note" label="Approval note (optional)" rows={2} maxLength={500} />
        <CheckboxField
          name="confirm"
          label={`I reviewed these figures${w.nil ? " (a nil return)" : ""} and approve them for filing.`}
        />
        <div className="form-actions">
          <SubmitButton pendingLabel="Approving…">Approve and lock</SubmitButton>
        </div>
      </ActionForm>
    </section>
  );
}

// ---------------------------------------------------------------------------------- Sales

export function SalesTab({
  w,
  rows,
  all,
  sp,
  base,
}: {
  w: Worksheet;
  rows: SalesRow[];
  all: SalesRow[];
  sp: Record<string, string | undefined>;
  base: string;
}) {
  const customers = [...new Map(all.map((r) => [r.customer_id, r.customer_name])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  );
  const trucks = [
    ...new Map(all.filter((r) => r.truck_id).map((r) => [r.truck_id!, r.unit_number ?? ""])).entries(),
  ].sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true }));
  const jobs = [
    ...new Map(all.filter((r) => r.job_id).map((r) => [r.job_id!, r.job_name ?? ""])).entries(),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  const filtered = Boolean(sp.customer || sp.truck || sp.job);
  const byCode = new Map<string, { base: number; tax: number; count: number }>();
  for (const r of rows) {
    const t = byCode.get(r.tax_code) ?? { base: 0, tax: 0, count: 0 };
    t.base += r.base_cents;
    t.tax += r.tax_cents;
    t.count += 1;
    byCode.set(r.tax_code, t);
  }
  const sum = rows.reduce((s, r) => ({ base: s.base + r.base_cents, tax: s.tax + r.tax_cents }), {
    base: 0,
    tax: 0,
  });
  return (
    <div className="stack" style={{ gap: 18 }}>
      <form className="card filters" method="get" action={base} aria-label="Filter sales entries">
        <input type="hidden" name="tab" value="sales" />
        <div className="field">
          <label htmlFor="f-customer">Customer</label>
          <select id="f-customer" name="customer" defaultValue={sp.customer ?? ""}>
            <option value="">All customers</option>
            {customers.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-truck">Truck</label>
          <select id="f-truck" name="truck" defaultValue={sp.truck ?? ""}>
            <option value="">All trucks</option>
            {trucks.map(([id, unit]) => (
              <option key={id} value={id}>
                {unit}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-job">Job</label>
          <select id="f-job" name="job" defaultValue={sp.job ?? ""}>
            <option value="">All jobs</option>
            {jobs.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className="row">
          <button className="btn" type="submit">
            Filter
          </button>
          {filtered ? (
            <Link className="btn btn-ghost" href={`${base}?tab=sales`}>
              Clear
            </Link>
          ) : null}
        </div>
      </form>
      {filtered ? (
        <Notice tone="info">
          Filtered for analysis only. The return always uses every entry in the period:{" "}
          {formatCents(w.live["103"])} on line 103.
        </Notice>
      ) : null}

      {byCode.size > 0 ? (
        <section className="card flush" aria-labelledby="codes-h">
          <div className="card-header">
            <h2 id="codes-h">By tax treatment</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Treatment</th>
                  <th scope="col" className="num">
                    Entries
                  </th>
                  <th scope="col" className="num">
                    Sales
                  </th>
                  <th scope="col" className="num">
                    Tax
                  </th>
                </tr>
              </thead>
              <tbody>
                {[...byCode.entries()].map(([code, t]) => (
                  <tr key={code}>
                    <td>{CODE_LABEL[code] ?? code}</td>
                    <td className="num">{t.count}</td>
                    <td className="num">{formatCents(t.base)}</td>
                    <td className="num">{formatCents(t.tax)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total{filtered ? " (filtered)" : ""}</td>
                  <td className="num">{rows.length}</td>
                  <td className="num">{formatCents(sum.base)}</td>
                  <td className="num">
                    <strong>{formatCents(sum.tax)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      ) : null}

      <section className="card flush" aria-labelledby="sales-h">
        <div className="card-header">
          <h2 id="sales-h">Sales entries ({rows.length})</h2>
          <a className="btn btn-sm" href={`/api/export/sales-tax?period=${w.period.id}`}>
            Export CSV
          </a>
        </div>
        {rows.length === 0 ? (
          <div className="empty">
            No invoices, credit notes or advances {filtered ? "match the filter" : "in this period"}.
          </div>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Tax date</th>
                  <th scope="col">Document</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Workslip · ticket</th>
                  <th scope="col">Tax</th>
                  <th scope="col" className="num">
                    Sales
                  </th>
                  <th scope="col" className="num">
                    Tax
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{formatDate(r.tax_date)}</td>
                    <td className="nowrap">
                      {r.receipt_id && r.event_type !== "credit_note" ? (
                        <>
                          <Link href={`/receipts/${r.receipt_id}`}>{r.document_number}</Link>
                          <div className="meta">
                            {r.type_label}
                            {r.invoice_number ? ` · ${r.invoice_number}` : ""}
                          </div>
                        </>
                      ) : (
                        <>
                          <Link href={`/invoices/${r.invoice_id}`}>{r.document_number}</Link>
                          {r.event_type === "credit_note" ? (
                            <div className="meta">Credit for {r.invoice_number}</div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td>{r.customer_name}</td>
                    <td>
                      {r.workslip_id ? (
                        <>
                          <Link href={`/workslips/${r.workslip_id}`}>{r.workslip_number}</Link>
                          <div className="meta">
                            {r.ticket_reference} · truck {r.unit_number}
                          </div>
                        </>
                      ) : (
                        <span className="meta">No ticket (advance)</span>
                      )}
                      {r.flagged ? (
                        <div>
                          <Badge tone={r.review_note ? "ok" : "warn"}>
                            {r.review_note ? "✓ Reviewed" : "! Needs review"}
                          </Badge>
                        </div>
                      ) : null}
                    </td>
                    <td className="nowrap">
                      {r.tax_code} {formatTaxRate(r.tax_rate)}
                    </td>
                    <td className="num">{formatCents(r.base_cents)}</td>
                    <td className="num">{formatCents(r.tax_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------- Purchases

export function PurchasesTab({
  w,
  rows,
  all,
  unclaimed,
  sp,
  base,
}: {
  w: Worksheet;
  rows: PurchaseRow[];
  all: PurchaseRow[];
  unclaimed: UnclaimedDoc[];
  sp: Record<string, string | undefined>;
  base: string;
}) {
  const payees = [...new Map(all.map((r) => [r.payee_id, r.payee_name])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1]),
  );
  const filtered = Boolean(sp.payee);
  const itc = rows.reduce((s, r) => s + r.itc_cents, 0);
  return (
    <div className="stack" style={{ gap: 18 }}>
      {payees.length > 1 || filtered ? (
        <form className="card filters" method="get" action={base} aria-label="Filter purchase entries">
          <input type="hidden" name="tab" value="purchases" />
          <div className="field wide">
            <label htmlFor="f-payee">Driver or broker</label>
            <select id="f-payee" name="payee" defaultValue={sp.payee ?? ""}>
              <option value="">Everyone</option>
              {payees.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <button className="btn" type="submit">
              Filter
            </button>
            {filtered ? (
              <Link className="btn btn-ghost" href={`${base}?tab=purchases`}>
                Clear
              </Link>
            ) : null}
          </div>
        </form>
      ) : null}
      {filtered ? (
        <Notice tone="info">
          Filtered for analysis only. The return always uses every entry in the period:{" "}
          {formatCents(w.live["106"])} on line 106.
        </Notice>
      ) : null}

      <section className="card flush" aria-labelledby="purchases-h">
        <div className="card-header">
          <h2 id="purchases-h">Input tax credits claimed ({rows.length})</h2>
          <div className="row">
            <span className="meta">Total {formatCents(itc)}</span>
            <a className="btn btn-sm" href={`/api/export/gst-hst-purchases?period=${w.period.id}`}>
              Export CSV
            </a>
          </div>
        </div>
        {rows.length === 0 ? (
          <div className="empty">
            No input tax credits are claimed in this period. Credits are claimed on each supplier invoice once
            its evidence is complete.
          </div>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Tax date</th>
                  <th scope="col">Supplier document</th>
                  <th scope="col">Driver or broker</th>
                  <th scope="col" className="num">
                    Before tax
                  </th>
                  <th scope="col" className="num">
                    GST/HST
                  </th>
                  <th scope="col" className="num">
                    Credit
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{formatDate(r.tax_date)}</td>
                    <td className="nowrap">
                      <Link href={`/bills/supplier-invoices/${r.supplier_document_id}`}>
                        {r.document_number}
                      </Link>
                      <div className="meta">
                        {r.event_type === "itc_reduced"
                          ? "Credit reduced (supplier credit note)"
                          : "Credit claimed"}{" "}
                        · dated {formatDate(r.document_date)}
                      </div>
                      {r.flagged ? (
                        <Badge tone={r.review_note ? "ok" : "warn"}>
                          {r.review_note ? "✓ Reviewed" : "! Needs review"}
                        </Badge>
                      ) : null}
                    </td>
                    <td>
                      {r.payee_name}{" "}
                      <span className="meta">· {r.payee_type === "broker" ? "Broker" : "Driver"}</span>
                    </td>
                    <td className="num">{formatCents(r.base_cents)}</td>
                    <td className="num">{formatCents(r.tax_cents)}</td>
                    <td className="num">{formatCents(r.itc_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card flush" aria-labelledby="unclaimed-h">
        <div className="card-header">
          <h2 id="unclaimed-h">Not claimed yet ({unclaimed.length})</h2>
          <span className="meta">Supplier invoices dated by {formatDate(w.period.end_date)}</span>
        </div>
        {unclaimed.length === 0 ? (
          <div className="empty">
            Every supplier invoice dated in or before this period is claimed or decided.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Document</th>
                  <th scope="col">Driver or broker</th>
                  <th scope="col">Dated</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">
                    Credit available
                  </th>
                  <th scope="col">Claim by</th>
                </tr>
              </thead>
              <tbody>
                {unclaimed.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <Link href={`/bills/supplier-invoices/${d.id}`}>{d.number}</Link>
                    </td>
                    <td>{d.payee_name}</td>
                    <td className="nowrap">{formatDate(d.document_date)}</td>
                    <td>
                      {d.itc_status === "ready" ? (
                        <Badge tone="info">Ready to claim</Badge>
                      ) : (
                        <>
                          <Badge tone="warn">! Deferred</Badge>
                          {d.itc_missing.length ? (
                            <div className="meta">Missing: {d.itc_missing.join(", ")}</div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="num">{formatCents(d.itc_eligible_cents)}</td>
                    <td className="nowrap">
                      <Dash value={d.itc_deadline ? formatDate(d.itc_deadline) : null} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------- Outside the app

const ENTRY_STATUS: Record<OutsideEntry["status"], { tone?: "ok" | "warn"; label: string }> = {
  entered: { tone: "warn", label: "! Waiting for review" },
  accepted: { tone: "ok", label: "✓ Accepted" },
  withdrawn: { label: "Withdrawn" },
};

export function OutsideTab({
  w,
  entries,
  rights,
  earlier,
  tz,
}: {
  w: Worksheet;
  entries: OutsideEntry[];
  rights: Rights;
  earlier: Array<{ id: string; start_date: string; end_date: string }>;
  tz: string;
}) {
  const { period } = w;
  const open = period.status === "open";
  const canEdit = open && rights.review;
  const cmp = outsideCompare(w.totals);
  const live = entries.filter((e) => e.status !== "withdrawn");
  return (
    <div className="stack" style={{ gap: 18 }}>
      <Notice tone="info">
        Record here what the return needs from outside this app: other revenue, GST/HST paid on fuel, repairs
        or rent, instalments, and adjustments from your accountant. Each entry needs evidence and a tax
        reviewer&apos;s acceptance. Then compare the totals with your books.
      </Notice>

      <section className="card" aria-labelledby="recon-h">
        <div className="card-header">
          <h2 id="recon-h">Compare with your books</h2>
          {period.outside_status === "reconciled" ? (
            <Badge tone="ok">✓ Reconciled</Badge>
          ) : period.outside_status === "none" ? (
            <Badge tone="ok">✓ Nothing outside the app</Badge>
          ) : (
            <Badge tone="warn">! Not reconciled</Badge>
          )}
        </div>
        <dl className="kv">
          <dt>Other sales (accepted)</dt>
          <dd>{formatCents(cmp.sales)}</dd>
          <dt>GST/HST on other sales</dt>
          <dd>{formatCents(cmp.tax)}</dd>
          <dt>Other input tax credits</dt>
          <dd>{formatCents(cmp.itc)}</dd>
          {period.outside_status !== "pending" ? (
            <>
              <dt>Recorded by</dt>
              <dd>
                {period.outside_by_name ?? "—"}
                {period.outside_at ? `, ${formatDateTime(period.outside_at, tz)}` : ""}
              </dd>
              {period.outside_note ? (
                <>
                  <dt>Note</dt>
                  <dd>{period.outside_note}</dd>
                </>
              ) : null}
            </>
          ) : null}
        </dl>
        {canEdit ? (
          period.outside_status === "pending" ? (
            <div className="grid grid-2" style={{ marginTop: 8 }}>
              <ActionForm
                action={reconcileOutsideAction}
                className="stack-form"
                aria-label="Reconcile to my books"
              >
                <h3>The totals match my books</h3>
                <input type="hidden" name="period_id" value={period.id} />
                <input type="hidden" name="decision" value="reconciled" />
                <input type="hidden" name="revision" value={period.revision} />
                <p className="meta">
                  Enter the totals from your accounting records for this period, excluding what this app
                  already invoiced or claimed.
                </p>
                <div className="form-grid form-grid-3">
                  <TextField
                    name="books_sales"
                    label="Other sales"
                    inputMode="decimal"
                    defaultValue={centsToInput(cmp.sales)}
                  />
                  <TextField
                    name="books_tax"
                    label="GST/HST on them"
                    inputMode="decimal"
                    defaultValue={centsToInput(cmp.tax)}
                  />
                  <TextField
                    name="books_itc"
                    label="Other credits"
                    inputMode="decimal"
                    defaultValue={centsToInput(cmp.itc)}
                  />
                </div>
                <TextField name="note" label="Note (optional)" maxLength={500} />
                <div className="form-actions">
                  <SubmitButton>Mark reconciled</SubmitButton>
                </div>
              </ActionForm>
              <ActionForm
                action={reconcileOutsideAction}
                className="stack-form"
                aria-label="No outside records"
              >
                <h3>Nothing outside the app</h3>
                <input type="hidden" name="period_id" value={period.id} />
                <input type="hidden" name="decision" value="none" />
                <input type="hidden" name="revision" value={period.revision} />
                <p className="meta">
                  Use this when every sale and every credit for this period is already in the app.
                </p>
                <CheckboxField
                  name="confirm"
                  label="I checked: there are no other sales, credits or adjustments for this period."
                />
                <TextField name="note" label="Note (optional)" maxLength={500} />
                <div className="form-actions">
                  <SubmitButton variant="secondary" disabled={live.length > 0}>
                    Confirm none
                  </SubmitButton>
                  {live.length > 0 ? (
                    <span className="meta">Not available: this period has outside entries.</span>
                  ) : null}
                </div>
              </ActionForm>
            </div>
          ) : (
            <ActionForm
              action={reconcileOutsideAction}
              className="inline-form"
              aria-label="Reopen the comparison"
            >
              <input type="hidden" name="period_id" value={period.id} />
              <input type="hidden" name="decision" value="pending" />
              <input type="hidden" name="revision" value={period.revision} />
              <SubmitButton variant="secondary" small>
                Reopen the comparison
              </SubmitButton>
            </ActionForm>
          )
        ) : null}
      </section>

      <section className="card flush" aria-labelledby="entries-h">
        <div className="card-header">
          <h2 id="entries-h">Outside entries ({live.length})</h2>
        </div>
        {entries.length === 0 ? (
          <div className="empty">No outside entries for this period.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Reference</th>
                  <th scope="col">Date</th>
                  <th scope="col">Description</th>
                  <th scope="col" className="num">
                    Before tax
                  </th>
                  <th scope="col" className="num">
                    GST/HST
                  </th>
                  <th scope="col">Evidence</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id} className={e.status === "withdrawn" ? "row-muted" : undefined}>
                    <td>
                      {OUTSIDE_KIND[e.kind].label}
                      <div className="meta">Line {OUTSIDE_KIND[e.kind].line}</div>
                    </td>
                    <td className="nowrap">
                      {e.reference}
                      {e.related_invoice_number ? (
                        <div className="meta">
                          Invoice{" "}
                          <Link href={`/invoices/${e.related_invoice_id}`}>{e.related_invoice_number}</Link>
                        </div>
                      ) : null}
                    </td>
                    <td className="nowrap">{formatDate(e.entry_date)}</td>
                    <td>
                      {e.description}
                      <div className="meta">
                        {e.source === "csv" ? "Imported" : "Entered"} by {e.entered_by_name}
                      </div>
                    </td>
                    <td className="num">
                      {OUTSIDE_KIND[e.kind].base === "none" ? <Dash /> : formatCents(e.base_cents)}
                    </td>
                    <td className="num">{formatCents(e.tax_cents)}</td>
                    <td>
                      {e.evidence_file_id ? (
                        <a href={`/api/files/${e.evidence_file_id}`} target="_blank" rel="noopener">
                          {e.evidence_file_name ?? "File"}
                        </a>
                      ) : null}
                      {e.evidence_note ? <div className="meta">{e.evidence_note}</div> : null}
                    </td>
                    <td>
                      <Badge tone={ENTRY_STATUS[e.status].tone}>{ENTRY_STATUS[e.status].label}</Badge>
                      {e.review_note ? <div className="meta">{e.review_note}</div> : null}
                      {e.withdrawn_reason ? <div className="meta">{e.withdrawn_reason}</div> : null}
                      {canEdit && e.status !== "withdrawn" ? (
                        <ActionForm
                          action={decideOutsideEntryAction}
                          className="stack-form entry-decide"
                          aria-label={`Decide ${e.reference}`}
                        >
                          <input type="hidden" name="id" value={e.id} />
                          <input type="hidden" name="revision" value={e.revision} />
                          <TextField name="note" label="Note" maxLength={500} />
                          <div className="row">
                            {e.status === "entered" ? (
                              <SubmitButton small variant="ok" name="decision" value="accept">
                                Accept
                              </SubmitButton>
                            ) : null}
                            <SubmitButton small variant="secondary" name="decision" value="withdraw">
                              Withdraw
                            </SubmitButton>
                          </div>
                        </ActionForm>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {canEdit ? (
        <div className="grid grid-2">
          <section className="card" aria-labelledby="add-h">
            <ActionForm
              action={addOutsideEntryAction}
              className="stack-form"
              resetOnSuccess
              aria-label="Add an outside entry"
            >
              <h2 id="add-h">Add an entry</h2>
              <input type="hidden" name="period_id" value={period.id} />
              <SelectField
                name="kind"
                label="Kind"
                required
                options={OUTSIDE_KINDS.map((k) => ({
                  value: k,
                  label: `${OUTSIDE_KIND[k].label} (line ${OUTSIDE_KIND[k].line})`,
                }))}
              />
              <div className="form-grid">
                <TextField
                  name="reference"
                  label="Source reference"
                  required
                  maxLength={60}
                  hint="Journal entry, bill or deposit number"
                />
                <TextField name="entry_date" label="Date" type="date" required />
              </div>
              <TextField name="description" label="Description" required maxLength={200} />
              <div className="form-grid">
                <TextField
                  name="base"
                  label="Amount before tax"
                  inputMode="decimal"
                  hint="Required for other sales"
                />
                <TextField name="tax" label="GST/HST" inputMode="decimal" required />
              </div>
              <div className="form-grid">
                <TextField
                  name="related_invoice"
                  label="Related invoice (optional)"
                  maxLength={40}
                  hint="For a bad debt or recovery"
                />
                <SelectField
                  name="related_period_id"
                  label="Earlier period (optional)"
                  hint="For a credit or bad debt from an earlier period"
                  placeholder="None"
                  options={earlier.map((p) => ({
                    value: p.id,
                    label: periodLabel(p.start_date, p.end_date),
                  }))}
                />
              </div>
              <FileField
                name="file"
                label="Evidence file"
                hint="PDF, image or CSV. Or describe where the evidence is kept."
                accept={EVIDENCE_ACCEPT}
              />
              <TextAreaField
                name="evidence_note"
                label="Where the evidence is kept"
                rows={2}
                maxLength={500}
              />
              <div className="form-actions">
                <SubmitButton>Save entry</SubmitButton>
              </div>
            </ActionForm>
          </section>
          <section className="card" aria-labelledby="import-h">
            <h2 id="import-h">Import from a CSV file</h2>
            <OutsideImport
              periodId={period.id}
              preview={previewOutsideImportAction}
              commit={importOutsideEntriesAction}
              template={IMPORT_TEMPLATE}
              columns={IMPORT_COLUMNS}
            />
          </section>
        </div>
      ) : !open ? (
        <Notice tone="plain">The period is locked. Outside entries can no longer change.</Notice>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------- Exceptions

export function ExceptionsTab({
  w,
  sales,
  purchases,
  detail,
  rights,
}: {
  w: Worksheet;
  sales: SalesRow[];
  purchases: PurchaseRow[];
  detail: ExceptionDetail;
  rights: Rights;
}) {
  const open = w.period.status === "open";
  const flagged = [
    ...sales
      .filter((r) => r.flagged)
      .map((r) => ({
        side: "sales" as const,
        id: r.id,
        date: r.tax_date,
        document: r.document_number,
        href:
          r.receipt_id && r.event_type !== "credit_note"
            ? `/receipts/${r.receipt_id}`
            : `/invoices/${r.invoice_id}`,
        party: r.customer_name,
        note: r.trigger_note,
        tax: r.tax_cents,
        review: r.review_note,
        reviewer: r.reviewed_by_name,
      })),
    ...purchases
      .filter((r) => r.flagged)
      .map((r) => ({
        side: "purchases" as const,
        id: r.id,
        date: r.tax_date,
        document: r.document_number,
        href: `/bills/supplier-invoices/${r.supplier_document_id}`,
        party: r.payee_name,
        note: r.note,
        tax: r.itc_cents,
        review: r.review_note,
        reviewer: r.reviewed_by_name,
      })),
  ];
  return (
    <div className="stack" style={{ gap: 18 }}>
      <section className="card flush" aria-labelledby="flagged-h">
        <div className="card-header">
          <h2 id="flagged-h">Flagged entries ({flagged.length})</h2>
          <span className="meta">
            Invoiced late or reported in a later period: a tax reviewer notes why each stands
          </span>
        </div>
        {flagged.length === 0 ? (
          <div className="empty">Nothing is flagged in this period.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Document</th>
                  <th scope="col">Why it is flagged</th>
                  <th scope="col" className="num">
                    Tax
                  </th>
                  <th scope="col">Review</th>
                </tr>
              </thead>
              <tbody>
                {flagged.map((f) => (
                  <tr key={f.id}>
                    <td className="nowrap">{formatDate(f.date)}</td>
                    <td className="nowrap">
                      <Link href={f.href}>{f.document}</Link>
                      <div className="meta">{f.party}</div>
                    </td>
                    <td>{f.note.slice(f.note.indexOf("Review:") + 7).trim() || f.note}</td>
                    <td className="num">{formatCents(f.tax)}</td>
                    <td>
                      {f.review ? (
                        <>
                          <Badge tone="ok">✓ Reviewed</Badge>
                          <div className="meta">
                            {f.review} — {f.reviewer}
                          </div>
                        </>
                      ) : open && rights.review ? (
                        <ActionForm
                          action={reviewTaxEventAction}
                          className="stack-form"
                          aria-label={`Review ${f.document}`}
                        >
                          <input type="hidden" name="side" value={f.side} />
                          <input type="hidden" name="event_id" value={f.id} />
                          <TextField name="note" label="What you checked" required maxLength={500} />
                          <div>
                            <SubmitButton small>Save review</SubmitButton>
                          </div>
                        </ActionForm>
                      ) : (
                        <Badge tone="warn">! Needs review</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card flush" aria-labelledby="unapplied-h">
        <div className="card-header">
          <h2 id="unapplied-h">Unapplied money to decide ({detail.receipts.length})</h2>
          <span className="meta">Received by {formatDate(w.period.end_date)}</span>
        </div>
        {detail.receipts.length === 0 ? (
          <div className="empty">No receipts wait for a decision.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Receipt</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Received</th>
                  <th scope="col" className="num">
                    Unapplied
                  </th>
                </tr>
              </thead>
              <tbody>
                {detail.receipts.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/receipts/${r.id}`}>{r.number}</Link>
                    </td>
                    <td>{r.customer_name}</td>
                    <td className="nowrap">{formatDate(r.received_on)}</td>
                    <td className="num">{formatCents(r.unapplied)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card flush" aria-labelledby="advances-h">
        <div className="card-header">
          <h2 id="advances-h">Reversed advances to decide ({detail.advances.length})</h2>
        </div>
        {detail.advances.length === 0 ? (
          <div className="empty">No reversed advances wait for a tax decision.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Receipt</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Reversed</th>
                </tr>
              </thead>
              <tbody>
                {detail.advances.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/receipts/${r.id}`}>{r.number}</Link>
                    </td>
                    <td>{r.customer_name}</td>
                    <td className="nowrap">{formatDate(r.reversed_on)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------- Previously reported

function OtherPeriod({ l }: { l: CorrectionLink }) {
  if (!l.other_period_id || !l.other_start || !l.other_end) return <Dash />;
  return (
    <>
      <Link href={`/gst-hst/${l.other_period_id}`}>{periodLabel(l.other_start, l.other_end)}</Link>
      <div className="meta">
        {l.other_filed_on
          ? `Filed ${formatDate(l.other_filed_on)}`
          : l.other_status === "locked"
            ? `Approved v${l.other_version ?? 1}, not filed`
            : "Open"}
      </div>
    </>
  );
}

function LinkTable({
  links,
  empty,
  otherLabel,
}: {
  links: CorrectionLink[];
  empty: string;
  otherLabel: string;
}) {
  if (!links.length) return <div className="empty">{empty}</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Entry</th>
            <th scope="col">Document</th>
            <th scope="col" className="num">
              Tax
            </th>
            <th scope="col">{otherLabel}</th>
          </tr>
        </thead>
        <tbody>
          {links.map((l) => (
            <tr key={`${l.side}-${l.id}`}>
              <td className="nowrap">{formatDate(l.date)}</td>
              <td>{l.label}</td>
              <td className="nowrap">
                <Link href={l.href}>{l.document}</Link>
              </td>
              <td className="num">{formatCents(l.tax_cents)}</td>
              <td className="nowrap">
                <OtherPeriod l={l} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PreviousTab({ into, from }: { into: CorrectionLink[]; from: CorrectionLink[] }) {
  return (
    <div className="stack" style={{ gap: 18 }}>
      <Notice tone="info">
        A filed return is never changed by the app. A credit note, a reduced credit or a bad debt is reported
        in the period it happens, linked here to the period where the original was reported. If an earlier
        return itself was wrong, your accountant amends it with the CRA outside this app.
      </Notice>
      <section className="card flush" aria-labelledby="into-h">
        <div className="card-header">
          <h2 id="into-h">Corrections in this period ({into.length})</h2>
          <span className="meta">Entries here that adjust documents reported earlier</span>
        </div>
        <LinkTable
          links={into}
          empty="Nothing in this period corrects an earlier one."
          otherLabel="Originally reported in"
        />
      </section>
      <section className="card flush" aria-labelledby="from-h">
        <div className="card-header">
          <h2 id="from-h">Corrected later ({from.length})</h2>
          <span className="meta">Documents reported here that later periods adjust</span>
        </div>
        <LinkTable links={from} empty="No later period corrects this one." otherLabel="Corrected in" />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------------- Filing and payment

export function FilingTab({
  w,
  rights,
  today,
  tz,
}: {
  w: Worksheet;
  rights: Rights;
  today: string;
  tz: string;
}) {
  const { current, filing, remittances, period } = w;
  const api = `/api/gst-hst/${period.id}`;
  const recorded = remittances.filter((r) => r.status === "recorded");
  const paid = recorded.filter((r) => r.kind === "payment").reduce((s, r) => s + r.amount, 0);
  const refunded = recorded.filter((r) => r.kind === "refund").reduce((s, r) => s + r.amount, 0);
  const lines = current?.lines;
  const kind = lines ? (lines["115"] > 0 ? "payment" : lines["114"] > 0 ? "refund" : null) : null;
  const remaining = lines
    ? kind === "payment"
      ? lines["115"] - paid
      : kind === "refund"
        ? lines["114"] - refunded
        : 0
    : 0;
  const methodOptions = FILING_METHODS.map((m) => ({ value: m, label: FILING_METHOD_LABEL[m] }));

  return (
    <div className="stack" style={{ gap: 18 }}>
      <Notice tone="info">
        The app does not file or pay anything. File the approved figures with the CRA (for example through My
        Business Account or your accountant), pay or receive the balance, then record each here with its
        confirmation number.
      </Notice>

      {!current ? (
        <EmptyState title="No approved version yet">
          Approve and lock the return on the Worksheet tab first.
        </EmptyState>
      ) : (
        <>
          <section className="card" aria-labelledby="version-h">
            <div className="card-header">
              <h2 id="version-h">Approved version {current.version}</h2>
              <div className="row">
                <a
                  className="btn btn-sm"
                  href={`${api}/summary.pdf?version=${current.version}`}
                  target="_blank"
                  rel="noopener"
                >
                  Summary PDF
                </a>
                <a className="btn btn-sm" href={`${api}/detail.csv?version=${current.version}`}>
                  Detail CSV
                </a>
                <a className="btn btn-sm" href={`${api}/package.zip?version=${current.version}`}>
                  Evidence package
                </a>
              </div>
            </div>
            <dl className="kv">
              <dt>Approved by</dt>
              <dd>
                {current.approved_by_name}, {formatDateTime(current.approved_at, tz)}
              </dd>
              {current.approval_note ? (
                <>
                  <dt>Note</dt>
                  <dd>{current.approval_note}</dd>
                </>
              ) : null}
              <dt>Net tax (109)</dt>
              <dd>{formatCents(current.lines["109"])}</dd>
              <dt>{current.lines["114"] > 0 ? "Refund claimed (114)" : "Payment due (115)"}</dt>
              <dd>
                <strong>
                  {formatCents(current.lines["114"] > 0 ? current.lines["114"] : current.lines["115"])}
                </strong>{" "}
                {current.lines["115"] > 0 ? `by ${formatDate(period.payment_due_date)}` : ""}
              </dd>
              <dt>Evidence</dt>
              <dd>
                {current.evidence.length} file{current.evidence.length === 1 ? "" : "s"} in the package
              </dd>
              {current.warnings.length ? (
                <>
                  <dt>Warnings at approval</dt>
                  <dd>
                    <ul className="issue-list">
                      {current.warnings.map((i) => (
                        <li key={i.key}>{i.message}</li>
                      ))}
                    </ul>
                  </dd>
                </>
              ) : null}
            </dl>
          </section>

          <section className="card" aria-labelledby="filing-h">
            <div className="card-header">
              <h2 id="filing-h">Filing</h2>
              {filing ? (
                <Badge tone="ok">✓ Filed {formatDate(filing.filed_on)}</Badge>
              ) : (
                <Badge tone="warn">! Not recorded</Badge>
              )}
            </div>
            {filing ? (
              <>
                <dl className="kv">
                  <dt>Filed on</dt>
                  <dd>{formatDate(filing.filed_on)}</dd>
                  <dt>How</dt>
                  <dd>{FILING_METHOD_LABEL[filing.method]}</dd>
                  <dt>Confirmation</dt>
                  <dd>{filing.confirmation}</dd>
                  {filing.note ? (
                    <>
                      <dt>Note</dt>
                      <dd>{filing.note}</dd>
                    </>
                  ) : null}
                  <dt>Recorded by</dt>
                  <dd>
                    {filing.recorded_by_name}, {formatDateTime(filing.recorded_at, tz)}
                  </dd>
                </dl>
                {rights.close ? (
                  <details className="disclosure">
                    <summary>Correct the filing record</summary>
                    <ActionForm
                      action={recordFilingAction}
                      className="stack-form"
                      aria-label="Correct the filing record"
                    >
                      <input type="hidden" name="period_id" value={period.id} />
                      <input type="hidden" name="revision" value={filing.revision} />
                      <div className="form-grid form-grid-3">
                        <TextField
                          name="filed_on"
                          label="Filed on"
                          type="date"
                          required
                          defaultValue={filing.filed_on}
                          max={today}
                        />
                        <SelectField
                          name="method"
                          label="How"
                          required
                          options={methodOptions}
                          defaultValue={filing.method}
                        />
                        <TextField
                          name="confirmation"
                          label="CRA confirmation number"
                          required
                          defaultValue={filing.confirmation}
                          maxLength={60}
                        />
                      </div>
                      <TextField name="note" label="Note" defaultValue={filing.note} maxLength={500} />
                      <TextField name="reason" label="Why it is corrected" required maxLength={500} />
                      <div className="form-actions">
                        <SubmitButton>Save correction</SubmitButton>
                      </div>
                    </ActionForm>
                  </details>
                ) : null}
              </>
            ) : rights.close ? (
              <ActionForm action={recordFilingAction} className="stack-form" aria-label="Record the filing">
                <input type="hidden" name="period_id" value={period.id} />
                <p className="meta">
                  Due by {formatDate(period.filing_due_date)}. Record it after the CRA accepts the return.
                </p>
                <div className="form-grid form-grid-3">
                  <TextField
                    name="filed_on"
                    label="Filed on"
                    type="date"
                    required
                    defaultValue={today}
                    max={today}
                  />
                  <SelectField name="method" label="How" required options={methodOptions} />
                  <TextField name="confirmation" label="CRA confirmation number" required maxLength={60} />
                </div>
                <TextField name="note" label="Note (optional)" maxLength={500} />
                <div className="form-actions">
                  <SubmitButton>Record filing</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="muted">A person with the period close permission records the filing.</p>
            )}
          </section>

          <section className="card flush" aria-labelledby="remit-h">
            <div className="card-header">
              <h2 id="remit-h">Payments and refunds</h2>
              <span className="meta">
                {kind === "payment"
                  ? `Paid ${formatCents(paid)} of ${formatCents(lines!["115"])}`
                  : kind === "refund"
                    ? `Received ${formatCents(refunded)} of ${formatCents(lines!["114"])}`
                    : "Nil return: nothing to pay or receive"}
              </span>
            </div>
            {remittances.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Reference</th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {remittances.map((r) => (
                      <tr key={r.id} className={r.status === "withdrawn" ? "row-muted" : undefined}>
                        <td className="nowrap">{formatDate(r.paid_on)}</td>
                        <td>{r.kind === "payment" ? "Payment to the CRA" : "Refund from the CRA"}</td>
                        <td>
                          {r.reference}
                          {r.note ? <div className="meta">{r.note}</div> : null}
                          <div className="meta">Recorded by {r.recorded_by_name}</div>
                        </td>
                        <td className="num">{formatCents(r.amount)}</td>
                        <td>
                          {r.status === "withdrawn" ? (
                            <>
                              <Badge>Withdrawn</Badge>
                              {r.withdrawn_reason ? <div className="meta">{r.withdrawn_reason}</div> : null}
                            </>
                          ) : (
                            <>
                              <Badge tone="ok">✓ Recorded</Badge>
                              {rights.close ? (
                                <details className="disclosure">
                                  <summary>Withdraw</summary>
                                  <ActionForm
                                    action={withdrawRemittanceAction}
                                    className="stack-form"
                                    aria-label={`Withdraw ${r.reference}`}
                                  >
                                    <input type="hidden" name="id" value={r.id} />
                                    <TextField name="reason" label="Reason" required maxLength={500} />
                                    <div>
                                      <SubmitButton small variant="danger">
                                        Withdraw
                                      </SubmitButton>
                                    </div>
                                  </ActionForm>
                                </details>
                              ) : null}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty">Nothing recorded yet.</div>
            )}
            {rights.close && kind ? (
              <div style={{ padding: 20 }}>
                <ActionForm
                  action={recordRemittanceAction}
                  className="stack-form"
                  resetOnSuccess
                  aria-label={kind === "payment" ? "Record a payment" : "Record a refund"}
                >
                  <h3>{kind === "payment" ? "Record a payment to the CRA" : "Record a refund received"}</h3>
                  <input type="hidden" name="period_id" value={period.id} />
                  <input type="hidden" name="kind" value={kind} />
                  <div className="form-grid form-grid-3">
                    <TextField
                      name="amount"
                      label="Amount"
                      required
                      inputMode="decimal"
                      defaultValue={remaining > 0 ? centsToInput(remaining) : ""}
                    />
                    <TextField
                      name="paid_on"
                      label={kind === "payment" ? "Paid on" : "Received on"}
                      type="date"
                      required
                      defaultValue={today}
                      max={today}
                    />
                    <TextField
                      name="reference"
                      label="Reference"
                      required
                      maxLength={60}
                      hint="Bank or CRA confirmation"
                    />
                  </div>
                  <TextField name="note" label="Note (optional)" maxLength={500} />
                  <div className="form-actions">
                    <SubmitButton>Record</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            ) : null}
          </section>
        </>
      )}

      {w.versions.length ? (
        <section className="card flush" aria-labelledby="versions-h">
          <div className="card-header">
            <h2 id="versions-h">Version history</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Approved</th>
                  <th scope="col" className="num">
                    Net tax (109)
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Files</th>
                </tr>
              </thead>
              <tbody>
                {w.versions.map((v) => (
                  <tr key={v.id}>
                    <td>v{v.version}</td>
                    <td>
                      {v.approved_by_name}
                      <div className="meta">{formatDateTime(v.approved_at, tz)}</div>
                    </td>
                    <td className="num">{formatCents(v.lines["109"])}</td>
                    <td>
                      {v.unlocked_at ? (
                        <>
                          <Badge>Unlocked</Badge>
                          <div className="meta">
                            {v.unlocked_by_name}, {formatDateTime(v.unlocked_at, tz)}: {v.unlock_reason}
                          </div>
                        </>
                      ) : (
                        <Badge tone="ok">✓ Current</Badge>
                      )}
                    </td>
                    <td className="nowrap">
                      <a href={`${api}/summary.pdf?version=${v.version}`} target="_blank" rel="noopener">
                        PDF
                      </a>{" "}
                      · <a href={`${api}/detail.csv?version=${v.version}`}>CSV</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {rights.unlock && period.status === "locked" && !filing ? (
        <section className="card" aria-labelledby="unlock-h">
          <ActionForm
            action={unlockReturnAction}
            className="stack-form"
            confirm="Unlock this return? The approved version is kept in the history and the period opens for changes."
            aria-label="Unlock the approved return"
          >
            <h2 id="unlock-h">Unlock (administrators)</h2>
            <p className="muted">
              Only before filing. The approved version stays in the history; approving again creates version{" "}
              {(w.versions[0]?.version ?? 0) + 1}.
            </p>
            <input type="hidden" name="period_id" value={period.id} />
            <input type="hidden" name="revision" value={period.revision} />
            <TextField name="reason" label="Why it is unlocked" required maxLength={500} />
            <div className="form-actions">
              <SubmitButton variant="danger">Unlock</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
      {period.status === "locked" && filing ? (
        <p className="meta">
          Filed returns cannot be unlocked. Report later corrections in the open period; amend a filed return
          with the CRA outside the app. Keep these records until {formatDate(w.keepUntil)}.
        </p>
      ) : null}
      <p className="meta">Period {periodRange(period.start_date, period.end_date)}.</p>
    </div>
  );
}

import { Plus, RefreshCw } from "lucide-react";
import Link from "next/link";
import {
  recheckHoldsAction,
  releaseHoldAction,
  resolveExceptionAction,
  setObligationAmountAction,
} from "@/app/actions/bills";
import { listPayees } from "@/domain/directory";
import { billRights, HOLD_LABEL, KIND_LABEL, type BillStatus, type PayeeKind } from "@/domain/payables";
import { listBills, listHolds, listPayableExceptions, queueTotals, ticketPays } from "@/domain/payableViews";
import { DOC_KIND_LABEL, ITC_LABEL, listSupplierDocuments } from "@/domain/supplierDocs";
import { formatDate, formatDateTime } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatCents } from "@/lib/money";
import { BillStatusBadge, DueBadge, periodLabel, TicketPayTable } from "@/components/bill-parts";
import { ActionButton, ActionForm, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { Badge, EmptyState, Forbidden, Notice, PageHeader, Stat, Tabs, withParams } from "@/components/ui";
import { canSeeBills } from "@/domain/payables";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

const TABS = ["bills", "waiting", "holds", "supplier", "exceptions"] as const;
type Tab = (typeof TABS)[number];
const BILL_VIEWS = ["open", "draft", "approved", "settled", "all"] as const;
type BillView = (typeof BILL_VIEWS)[number];
const VIEW_STATUS: Record<BillView, BillStatus[] | undefined> = {
  open: ["draft", "approved"],
  draft: ["draft"],
  approved: ["approved"],
  settled: ["settled"],
  all: undefined,
};

/** UI04: one queue per payee type. Approval and recording a payment happen on each bill's page. */
export async function BillQueuePage({ kind, searchParams }: { kind: PayeeKind; searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const label = KIND_LABEL[kind];
  if (!canSeeBills(ctx)) return <Forbidden what={label.bills} />;
  const params = await readParams(searchParams);
  const tab: Tab = (TABS as readonly string[]).includes(params.tab ?? "") ? (params.tab as Tab) : "bills";
  const view: BillView = (BILL_VIEWS as readonly string[]).includes(params.view ?? "")
    ? (params.view as BillView)
    : "open";
  const path = `/bills/${kind}`;
  const payeeId = params.payee || undefined;
  const tx = db();
  const [totals, rights, payees] = await Promise.all([
    queueTotals(ctx, kind, tx),
    billRights(ctx, tx),
    listPayees(ctx, kind, { status: "all" }),
  ]);
  const [bills, waiting, holds, exceptions, docs] = await Promise.all([
    tab === "bills"
      ? listBills(ctx, { payeeType: kind, payeeId, status: VIEW_STATUS[view], q: params.q }, tx)
      : null,
    tab === "waiting"
      ? ticketPays(
          tx,
          ctx,
          { payeeType: kind, payeeId, status: ["waiting", "eligible"], q: params.q },
          { withAgreed: true },
        )
      : null,
    tab === "holds" ? listHolds(ctx, kind, tx) : null,
    tab === "exceptions" ? listPayableExceptions(ctx, kind, tx) : null,
    tab === "supplier" ? listSupplierDocuments(ctx, { payeeType: kind, payeeId }, tx) : null,
  ]);
  const shownHolds = holds?.filter((h) => !payeeId || h.ticket.payee_id === payeeId) ?? null;
  const tabs = [
    { key: "bills", label: "Bills", count: totals.draft.bills + totals.approved.bills },
    { key: "waiting", label: "Waiting tickets", count: totals.waiting.count },
    { key: "holds", label: "Holds", count: totals.held.count },
    { key: "supplier", label: "Supplier invoices" },
    { key: "exceptions", label: "Exceptions", count: totals.exceptions },
  ];
  const payeeName = payeeId ? payees.find((p) => p.id === payeeId)?.display_name : null;
  const other = kind === "driver" ? "broker" : "driver";

  return (
    <>
      {params.done === "approved" ? <Notice tone="ok">Bill approved.</Notice> : null}
      <PageHeader
        title={label.Bills}
        subtitle={`Each ticket the customer has fully paid, tax included, goes on a draft ${label.one} bill at the ${label.one}'s agreed rate. Approving a bill and recording that it was paid are separate steps. No money is sent from the app.`}
        actions={
          <>
            {rights.manage ? (
              <Link className="btn" href={`/bills/supplier-invoices/new?type=${kind}`}>
                <Plus size={16} aria-hidden /> Record {label.one} invoice
              </Link>
            ) : null}
            <Link className="btn btn-ghost" href={`/bills/${other}`}>
              {KIND_LABEL[other].Bills}
            </Link>
          </>
        }
      />

      <div className="grid grid-4" role="group" aria-label={`${label.Bills} totals`}>
        <Stat
          label="Waiting for the customer"
          value={formatCents(totals.waiting.amount)}
          note={`${totals.waiting.count} ticket${totals.waiting.count === 1 ? "" : "s"}${totals.waiting.unknown ? `, ${totals.waiting.unknown} without a rate` : ""}${totals.overdue ? ` · ${totals.overdue} overdue` : ""}`}
          href={withParams(path, {}, { tab: "waiting" })}
        />
        <Stat
          label="Held"
          value={formatCents(totals.held.amount)}
          note={`${totals.held.count} ticket${totals.held.count === 1 ? "" : "s"} need a decision`}
          href={withParams(path, {}, { tab: "holds" })}
        />
        <Stat
          label="Draft bills"
          value={formatCents(totals.draft.amount)}
          note={`${totals.draft.bills} to review and approve`}
          href={withParams(path, {}, { tab: "bills", view: "draft" })}
        />
        <Stat
          label="Approved, not paid"
          value={formatCents(totals.approved.amount)}
          note={`${totals.approved.bills} bill${totals.approved.bills === 1 ? "" : "s"}${totals.approved.onHold ? ` · ${totals.approved.onHold} on hold` : ""} · paid so far ${formatCents(totals.settled.amount)}`}
          href={withParams(path, {}, { tab: "bills", view: "approved" })}
        />
      </div>

      <Tabs
        current={tab}
        tabs={tabs.map((t) => ({ ...t, href: withParams(path, { payee: payeeId }, { tab: t.key }) }))}
      />

      {tab !== "exceptions" ? (
        <form
          className="card filters filters-compact"
          method="get"
          action={path}
          aria-label={`Filter ${label.bills}`}
        >
          <input type="hidden" name="tab" value={tab} />
          {tab === "bills" ? <input type="hidden" name="view" value={view} /> : null}
          <div className="field">
            <label htmlFor="f-payee">{kind === "driver" ? "Driver" : "Broker"}</label>
            <select id="f-payee" name="payee" defaultValue={payeeId ?? ""}>
              <option value="">All {kind}s</option>
              {payees.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name}
                </option>
              ))}
            </select>
          </div>
          {tab === "bills" || tab === "waiting" ? (
            <div className="field">
              <label htmlFor="f-q">
                {tab === "bills" ? "Bill number or name" : "Workslip, ticket or truck"}
              </label>
              <input id="f-q" type="search" name="q" defaultValue={params.q} />
            </div>
          ) : null}
          <div className="row">
            <button className="btn btn-primary" type="submit">
              Apply
            </button>
            {payeeId || params.q ? (
              <Link
                className="btn btn-ghost"
                href={withParams(path, {}, { tab, view: tab === "bills" ? view : null })}
              >
                Clear
              </Link>
            ) : null}
          </div>
        </form>
      ) : null}

      {bills ? (
        <>
          <nav className="segmented" aria-label="Which bills">
            {BILL_VIEWS.map((v) => (
              <Link
                key={v}
                href={withParams(path, params, { tab: "bills", view: v })}
                aria-current={v === view ? "page" : undefined}
                scroll={false}
              >
                {{ open: "To do", draft: "Drafts", approved: "Approved", settled: "Paid", all: "All" }[v]}
              </Link>
            ))}
          </nav>
          <section
            className="card flush"
            aria-label={`${label.Bills}${payeeName ? ` for ${payeeName}` : ""}`}
          >
            {bills.length === 0 ? (
              <EmptyState title={view === "open" ? "Nothing to approve or pay" : "No bills here"}>
                Draft bills appear here by themselves when a customer fully pays a ticket.
              </EmptyState>
            ) : (
              <div className="table-wrap tall dense-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">Bill</th>
                      <th scope="col">{kind === "driver" ? "Driver" : "Broker"}</th>
                      <th scope="col">Pay period</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="num">
                        Tickets
                      </th>
                      <th scope="col" className="num">
                        Before tax
                      </th>
                      <th scope="col" className="num">
                        GST/HST
                      </th>
                      <th scope="col" className="num">
                        Total (CAD)
                      </th>
                      <th scope="col">Due · paid</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bills.map((b) => (
                      <tr
                        key={b.id}
                        className={
                          b.status === "closed" || b.status === "cancelled" ? "row-muted" : undefined
                        }
                      >
                        <td className="nowrap">
                          <Link href={`/bills/${b.id}`}>{b.number ?? "Draft"}</Link>
                        </td>
                        <td>
                          <Link href={`/${kind}s/${b.payee_id}`}>{b.payee_name}</Link>
                        </td>
                        <td className="nowrap">{periodLabel(b.period_start, b.period_end)}</td>
                        <td>
                          <BillStatusBadge status={b.status} onHold={b.on_hold} />
                        </td>
                        <td className="num">{b.lines}</td>
                        <td className="num">{formatCents(b.net)}</td>
                        <td className="num">{formatCents(b.tax)}</td>
                        <td className="num">
                          <strong>{formatCents(b.gross)}</strong>
                        </td>
                        <td className="nowrap">
                          {b.settled_on ? (
                            <>
                              Paid {formatDate(b.settled_on)}
                              {b.settlement_reference ? (
                                <div className="meta">{b.settlement_reference}</div>
                              ) : null}
                            </>
                          ) : b.due_date ? (
                            `Due ${formatDate(b.due_date)}`
                          ) : (
                            <span className="meta">Not approved</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={5}>
                        {bills.length} bill{bills.length === 1 ? "" : "s"}
                      </td>
                      <td className="num">
                        {formatCents(bills.reduce((s, b) => s + (b.status === "cancelled" ? 0 : b.net), 0))}
                      </td>
                      <td className="num">
                        {formatCents(bills.reduce((s, b) => s + (b.status === "cancelled" ? 0 : b.tax), 0))}
                      </td>
                      <td className="num">
                        {formatCents(bills.reduce((s, b) => s + (b.status === "cancelled" ? 0 : b.gross), 0))}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}

      {waiting ? (
        <section className="card flush" aria-label="Waiting tickets">
          <div className="card-header">
            <h2>Approved work not on a bill yet</h2>
          </div>
          <p className="card-note small">
            A ticket goes on a draft bill once its customer invoice line is fully paid, tax included. A
            payee&apos;s pay due date comes from their terms and the work date, whatever the customer does.
            Overdue and soon-due work is flagged for review.
          </p>
          {waiting.length === 0 ? (
            <EmptyState title="No approved work is waiting" />
          ) : (
            <TicketPayTable tickets={waiting} caption="Waiting tickets" />
          )}
        </section>
      ) : null}

      {shownHolds ? (
        <section className="card flush" aria-label="Holds">
          <div className="card-header">
            <h2>Fully paid tickets that cannot go on a bill yet</h2>
            {rights.manage ? (
              <ActionButton action={recheckHoldsAction} small>
                <RefreshCw size={14} aria-hidden /> Check all again
              </ActionButton>
            ) : null}
          </div>
          <p className="card-note small">
            Each hold says what is missing and who should act. Holds for a missing rate, registration or tax
            rate clear by themselves when that is recorded. Holds placed by the office are released here.
          </p>
          {shownHolds.length === 0 ? (
            <EmptyState title="Nothing is held" />
          ) : (
            <div className="table-wrap tall dense-wrap">
              <table className="dense">
                <thead>
                  <tr>
                    <th scope="col">Workslip · ticket</th>
                    <th scope="col">{kind === "driver" ? "Driver" : "Broker"}</th>
                    <th scope="col">Why it is held</th>
                    <th scope="col">Who acts</th>
                    <th scope="col" className="num">
                      Agreed pay
                    </th>
                    <th scope="col">Resolve</th>
                  </tr>
                </thead>
                <tbody>
                  {shownHolds.map((h) => (
                    <tr key={h.id}>
                      <td className="cell-links">
                        <Link href={`/workslips/${h.ticket.workslip_id}`}>{h.ticket.workslip_number}</Link>
                        <div className="meta">
                          {h.ticket.ticket_reference} · {formatDate(h.ticket.service_date)} · truck{" "}
                          <Link href={`/fleet/${h.ticket.truck_id}?tab=costs`}>{h.ticket.unit_number}</Link>
                        </div>
                      </td>
                      <td>
                        <Link href={`/${kind}s/${h.ticket.payee_id}`}>{h.ticket.payee_name}</Link>
                      </td>
                      <td>
                        <Badge tone="warn">! {HOLD_LABEL[h.reason]}</Badge>
                        <div className="small">{h.detail}</div>
                        <div className="meta">Since {formatDateTime(h.since, ctx.timezone)}</div>
                      </td>
                      <td>{h.owner}</td>
                      <td className="num">
                        {h.ticket.agreed_net === null ? (
                          <span className="meta">No rate</span>
                        ) : (
                          formatCents(h.ticket.agreed_net)
                        )}
                        <div>
                          <DueBadge due={h.ticket.due} />
                        </div>
                      </td>
                      <td>
                        {!rights.manage ? (
                          <span className="meta">Finance resolves holds</span>
                        ) : h.reason === "manual" ? (
                          <details className="inline-details">
                            <summary>Release</summary>
                            <ActionForm
                              action={releaseHoldAction}
                              className="stack-form"
                              aria-label={`Release the hold on ${h.ticket.workslip_number}`}
                            >
                              <input type="hidden" name="hold_id" value={h.id} />
                              <TextAreaField name="note" label="What was resolved?" required rows={2} />
                              <SubmitButton small>Release hold</SubmitButton>
                            </ActionForm>
                          </details>
                        ) : (
                          <ActionButton
                            action={recheckHoldsAction}
                            hidden={{ obligation_id: h.obligation_id }}
                            small
                          >
                            Check again
                          </ActionButton>
                        )}
                        {rights.setAmounts && (h.reason === "missing_rate" || h.reason === "manual") ? (
                          <details className="inline-details">
                            <summary>Set the amount by hand</summary>
                            <ActionForm
                              action={setObligationAmountAction}
                              className="stack-form"
                              aria-label={`Set the pay for ${h.ticket.workslip_number}`}
                            >
                              <input type="hidden" name="obligation_id" value={h.obligation_id} />
                              <TextField name="amount" label="Pay before tax" inputMode="decimal" required />
                              <TextAreaField
                                name="reason"
                                label="Why (kept in the history)"
                                required
                                rows={2}
                              />
                              <SubmitButton small>Save amount</SubmitButton>
                            </ActionForm>
                          </details>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {docs ? (
        <section className="card flush" aria-label="Supplier invoices">
          <div className="card-header">
            <h2>Invoices and notes received from {kind}s</h2>
            {rights.manage ? (
              <Link className="btn btn-sm btn-primary" href={`/bills/supplier-invoices/new?type=${kind}`}>
                <Plus size={14} aria-hidden /> Record one
              </Link>
            ) : null}
          </div>
          <p className="card-note small">
            The {kind}&apos;s own documents, recorded when they arrive. They are compared ticket by ticket
            with the proposed bill and support the input tax credit. They never change the bill by themselves.
          </p>
          {docs.length === 0 ? (
            <EmptyState title={`No ${kind} invoices recorded`} />
          ) : (
            <div className="table-wrap tall dense-wrap">
              <table className="dense">
                <thead>
                  <tr>
                    <th scope="col">Document</th>
                    <th scope="col">{kind === "driver" ? "Driver" : "Broker"}</th>
                    <th scope="col">Dated · received</th>
                    <th scope="col" className="num">
                      Tickets
                    </th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col" className="num">
                      GST/HST
                    </th>
                    <th scope="col">Input tax credit</th>
                    <th scope="col">Compared with the bill</th>
                  </tr>
                </thead>
                <tbody>
                  {docs.map((d) => (
                    <tr key={d.id} className={d.status === "withdrawn" ? "row-muted" : undefined}>
                      <td className="nowrap">
                        <Link href={`/bills/supplier-invoices/${d.id}`}>{d.number}</Link>
                        <div className="meta">
                          {DOC_KIND_LABEL[d.kind]}
                          {d.original_number ? ` on ${d.original_number}` : ""}
                          {d.status === "withdrawn" ? " · withdrawn" : ""}
                        </div>
                      </td>
                      <td>{d.payee_name}</td>
                      <td className="nowrap">
                        {formatDate(d.document_date)}
                        <div className="meta">received {formatDate(d.received_on)}</div>
                      </td>
                      <td className="num">{d.tickets}</td>
                      <td className="num">{formatCents(d.total)}</td>
                      <td className="num">{formatCents(d.tax)}</td>
                      <td>
                        <Badge
                          tone={
                            d.itc_status === "claimed"
                              ? "ok"
                              : d.itc_status === "ready"
                                ? "info"
                                : d.itc_status === "deferred"
                                  ? "warn"
                                  : undefined
                          }
                        >
                          {ITC_LABEL[d.itc_status]}
                        </Badge>
                        {d.itc_status === "deferred" && d.itc_missing[0] ? (
                          <div className="meta">{d.itc_missing[0]}</div>
                        ) : null}
                      </td>
                      <td>
                        {d.kind !== "invoice" ? (
                          <span className="meta">—</span>
                        ) : d.differences ? (
                          <Badge tone="warn">
                            ! {d.differences} difference{d.differences === 1 ? "" : "s"}
                          </Badge>
                        ) : (
                          <span className="meta">Matches</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {exceptions ? (
        <section className="card flush" aria-label="Exceptions">
          <div className="card-header">
            <h2>For finance to review</h2>
          </div>
          <p className="card-note small">
            Approved bills put on hold because a customer payment was taken off a ticket, and tickets that
            were already paid when their customer payment was reversed. Nothing is recovered or paid twice
            automatically.
          </p>
          {exceptions.length === 0 ? (
            <EmptyState title="Nothing to review" />
          ) : (
            <ul className="plain-list line-list">
              {exceptions.map((e) => (
                <li key={`${e.kind}-${e.id}`} className="stack" style={{ gap: 6 }}>
                  <div className="row">
                    <Badge tone="err">
                      !{" "}
                      {e.kind === "bill_on_hold"
                        ? "Approved bill on hold"
                        : e.kind === "payee_changed"
                          ? "Payee changed after billing"
                          : "Paid, but the customer payment was reversed"}
                    </Badge>
                    {e.bill_id ? <Link href={`/bills/${e.bill_id}`}>{e.bill_number ?? "Bill"}</Link> : null}
                    {e.workslip_id ? (
                      <Link href={`/workslips/${e.workslip_id}`}>{e.workslip_number}</Link>
                    ) : null}
                    <span className="meta">
                      {e.payee_name} · {formatDateTime(e.since, ctx.timezone)}
                    </span>
                  </div>
                  <div className="small">{e.detail}</div>
                  {e.kind !== "bill_on_hold" && rights.manage ? (
                    <details className="inline-details">
                      <summary>Mark as resolved</summary>
                      <ActionForm
                        action={resolveExceptionAction}
                        className="stack-form"
                        aria-label="Resolve the exception"
                      >
                        <input type="hidden" name="exception_id" value={e.id} />
                        <TextAreaField name="resolution" label="How was it resolved?" required rows={2} />
                        <SubmitButton small>Mark resolved</SubmitButton>
                      </ActionForm>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <p className="meta">
        Amounts in Canadian dollars. Agreed pay is before GST/HST. Pay periods, terms and who may approve or
        record payments are in Settings → Bills.
      </p>
    </>
  );
}

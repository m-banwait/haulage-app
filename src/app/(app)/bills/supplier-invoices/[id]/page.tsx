import Link from "next/link";
import {
  decideItcAction,
  updateSupplierEvidenceAction,
  withdrawSupplierDocumentAction,
} from "@/app/actions/bills";
import { DOC_KIND_LABEL, getSupplierDocument, ITC_LABEL } from "@/domain/supplierDocs";
import { TIER_LABEL } from "@/lib/itcEvidence";
import { formatDate, formatDateTime } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import {
  ActionForm,
  CheckboxField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Badge, Dash, Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Supplier invoice" };

export default async function SupplierDocPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "bill.manage") && !can(ctx, "bill.approve") && !can(ctx, "tax.review")) {
    return <Forbidden what="supplier invoices" />;
  }
  const { id } = await params;
  const sp = await readParams(searchParams);
  const d = await loadOr404(getSupplierDocument(ctx, id));
  const recorded = d.status === "recorded";
  const diffs = d.differences.filter((x) => x.differs);
  const kindLabel = DOC_KIND_LABEL[d.kind];
  const tone =
    d.itc_status === "claimed"
      ? "ok"
      : d.itc_status === "ready"
        ? "info"
        : d.itc_status === "deferred"
          ? "warn"
          : undefined;

  return (
    <>
      {sp.done === "recorded" ? <Notice tone="ok">{kindLabel} recorded.</Notice> : null}
      {sp.done === "claimed" ? (
        <Notice tone="ok" title="Input tax credit claimed.">
          It is in the GST/HST purchase register for the period shown. The evidence on this document is now
          final.
        </Notice>
      ) : sp.done === "rejected" ? (
        <Notice tone="ok">Marked as not claimable. No input tax credit is recorded for it.</Notice>
      ) : null}
      <PageHeader
        crumbs={[
          {
            href: `/bills/${d.payee_type}?tab=supplier`,
            label: d.payee_type === "driver" ? "Driver bills" : "Broker bills",
          },
        ]}
        title={
          <span className="row">
            {kindLabel} {d.number} {recorded ? null : <Badge tone="err">Withdrawn</Badge>}
          </span>
        }
        subtitle={`${d.payee_name} · dated ${formatDate(d.document_date)} · received ${formatDate(d.received_on)} · ${formatCents(d.total)} CAD`}
        actions={
          d.file_id ? (
            <a className="btn" href={`/api/files/${d.file_id}`} target="_blank" rel="noopener">
              Open the document
            </a>
          ) : null
        }
      />
      {!recorded ? (
        <Notice tone="err" title="Withdrawn">
          {d.withdrawn_reason}
        </Notice>
      ) : null}

      <div className="grid grid-main-side">
        <div className="stack" style={{ minWidth: 0 }}>
          <section className="card flush" aria-labelledby="cmp-h">
            <div className="card-header">
              <h2 id="cmp-h">Compared with the bill, ticket by ticket</h2>
              {diffs.length ? (
                <Badge tone="warn">
                  ! {diffs.length} difference{diffs.length === 1 ? "" : "s"}
                </Badge>
              ) : null}
            </div>
            {d.differences.length === 0 ? (
              <p className="card-note small">This document is not linked to tickets.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Ticket</th>
                      <th scope="col" className="num">
                        On the document
                      </th>
                      <th scope="col" className="num">
                        Agreed pay
                      </th>
                      <th scope="col">Bill</th>
                      <th scope="col">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.differences.map((x) => (
                      <tr key={x.workslip_id}>
                        <td>
                          <Link href={`/workslips/${x.workslip_id}`}>{x.workslip_number}</Link>
                          <div className="meta">{x.ticket_reference}</div>
                        </td>
                        <td className="num">
                          {formatCents(x.doc_net)}
                          <div className="meta">+ {formatCents(x.doc_tax)} GST/HST</div>
                        </td>
                        <td className="num">
                          {x.expected_net === null ? (
                            <Dash />
                          ) : (
                            <>
                              {formatCents(x.expected_net)}
                              {x.expected_tax !== null ? (
                                <div className="meta">+ {formatCents(x.expected_tax)} GST/HST</div>
                              ) : null}
                            </>
                          )}
                        </td>
                        <td>
                          {x.bill_number ??
                            (x.bill_status === "draft" ? (
                              "Draft bill"
                            ) : (
                              <span className="meta">Not on a bill</span>
                            ))}
                        </td>
                        <td>
                          {x.differs ? <Badge tone="warn">! Differs</Badge> : null}{" "}
                          <span className="small">{x.note}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="card-note small">
              The bill always pays the agreed rate. A difference is for finance to settle with the supplier,
              for example by asking for a credit note.
            </p>
          </section>

          {d.notes.length || d.original_number ? (
            <section className="card" aria-labelledby="notes-h">
              <h2 id="notes-h">Linked documents</h2>
              <ul className="plain-list">
                {d.original_id ? (
                  <li>
                    Changes invoice{" "}
                    <Link href={`/bills/supplier-invoices/${d.original_id}`}>{d.original_number}</Link>
                  </li>
                ) : null}
                {d.notes.map((n) => (
                  <li key={n.id}>
                    {DOC_KIND_LABEL[n.kind]} <Link href={`/bills/supplier-invoices/${n.id}`}>{n.number}</Link>{" "}
                    {formatCents(n.total)}
                    {n.status === "withdrawn" ? " (withdrawn)" : ""}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {d.kind !== "credit_note" && recorded && d.canEdit && d.itc_status !== "claimed" ? (
            <section className="card" aria-labelledby="ev-h">
              <h2 id="ev-h">What the document shows</h2>
              <ActionForm
                action={updateSupplierEvidenceAction}
                className="stack-form"
                aria-label="Evidence on the document"
              >
                <input type="hidden" name="id" value={d.id} />
                <input type="hidden" name="revision" value={d.revision} />
                <div className="form-grid">
                  <TextField
                    name="shown_supplier_name"
                    label="Supplier name as printed"
                    defaultValue={d.shown_supplier_name}
                  />
                  <TextField
                    name="shown_registration"
                    label="GST/HST number as printed"
                    defaultValue={d.shown_registration}
                  />
                </div>
                <div className="form-grid">
                  <CheckboxField
                    name="shows_tax"
                    label="Shows the GST/HST amount"
                    defaultChecked={d.shows_tax}
                  />
                  <CheckboxField
                    name="shows_buyer"
                    label="Shows your company's name"
                    defaultChecked={d.shows_buyer}
                  />
                  <CheckboxField
                    name="shows_description"
                    label="Describes the service"
                    defaultChecked={d.shows_description}
                  />
                  <CheckboxField
                    name="shows_terms"
                    label="Shows the payment terms"
                    defaultChecked={d.shows_terms}
                  />
                </div>
                <TextField
                  name="business_use_pct"
                  label="Business use (%)"
                  defaultValue={String(Number(d.business_use_pct))}
                />
                <TextAreaField name="note" label="Note" rows={2} defaultValue={d.note} />
                <SubmitButton small>Save and check again</SubmitButton>
              </ActionForm>
            </section>
          ) : null}
        </div>

        <aside className="stack" aria-label="Input tax credit">
          <section className="card" aria-labelledby="amt-h">
            <h2 id="amt-h">Amounts</h2>
            <dl className="totals">
              <div>
                <dt>Before tax</dt>
                <dd>{formatCents(d.net)}</dd>
              </div>
              <div>
                <dt>GST/HST</dt>
                <dd>{formatCents(d.tax)}</dd>
              </div>
              <div className="totals-grand">
                <dt>Total (CAD)</dt>
                <dd>{formatCents(d.total)}</dd>
              </div>
            </dl>
            {d.credited.tax || d.credited.net ? (
              <p className="small">
                Credit notes: {formatCents(d.credited.net)} + {formatCents(d.credited.tax)} GST/HST.
              </p>
            ) : null}
          </section>

          {d.kind !== "credit_note" ? (
            <section className="card" aria-labelledby="itc-h">
              <h2 id="itc-h">Input tax credit</h2>
              <p>
                <Badge tone={tone}>{ITC_LABEL[d.itc_status]}</Badge>
              </p>
              <dl className="kv">
                <div>
                  <dt>Evidence needed</dt>
                  <dd>{TIER_LABEL[d.tier]} document</dd>
                </div>
                <div>
                  <dt>Registration on {formatDate(d.document_date)}</dt>
                  <dd>
                    {d.registration
                      ? d.registration.status === "registered"
                        ? d.registration.gst_hst_number
                        : d.registration.status === "not_registered"
                          ? "Not registered"
                          : "Unknown"
                      : "Not recorded"}
                  </dd>
                </div>
                <div>
                  <dt>Eligible</dt>
                  <dd>{formatCents(d.itc_eligible)}</dd>
                </div>
                {d.itc_status === "deferred" ? (
                  <div>
                    <dt>Deferred</dt>
                    <dd>{formatCents(Math.max(0, d.tax - d.credited.tax))}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Claim by</dt>
                  <dd>{d.itc_deadline ? formatDate(d.itc_deadline) : "—"}</dd>
                </div>
                {d.period_start ? (
                  <div>
                    <dt>Claimed in</dt>
                    <dd>
                      {formatDate(d.period_start!)} – {formatDate(d.period_end!)}
                    </dd>
                  </div>
                ) : null}
                {d.itc_decided_by_name ? (
                  <div>
                    <dt>Reviewer</dt>
                    <dd>
                      {d.itc_decided_by_name}
                      {d.itc_decided_at ? (
                        <div className="meta">{formatDateTime(d.itc_decided_at, ctx.timezone)}</div>
                      ) : null}
                      {d.itc_note ? <div className="small">{d.itc_note}</div> : null}
                    </dd>
                  </div>
                ) : null}
              </dl>
              {d.itc_missing.length && d.itc_status === "deferred" ? (
                <Notice tone="warn" title="Missing before it can be claimed">
                  <ul className="plain-list">
                    {d.itc_missing.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </Notice>
              ) : null}
              {d.events.map((e, i) => (
                <p key={i} className="small">
                  {e.event_type === "itc_claimed" ? "Claimed" : "Reduced"} {formatCents(Math.abs(e.itc))} on{" "}
                  {formatDate(e.tax_date)}. <span className="meta">{e.note}</span>
                </p>
              ))}
              {recorded && d.canDecide && (d.itc_status === "ready" || d.itc_status === "deferred") ? (
                <ActionForm
                  action={decideItcAction}
                  className="stack-form"
                  aria-label="Decide the input tax credit"
                >
                  <input type="hidden" name="id" value={d.id} />
                  <input type="hidden" name="revision" value={d.revision} />
                  {d.itc_status === "ready" ? (
                    <SelectField
                      name="period_id"
                      label="Claim in"
                      options={d.openPeriods.map((p) => ({
                        value: p.id,
                        label: `${formatDate(p.start_date)} – ${formatDate(p.end_date)}`,
                      }))}
                      placeholder="The document's own period"
                    />
                  ) : null}
                  {diffs.length && d.itc_status === "ready" ? (
                    <CheckboxField
                      name="confirm_difference"
                      label="I reviewed the differences from the agreed pay"
                    />
                  ) : null}
                  <TextAreaField name="note" label="Reviewer note" rows={2} />
                  <div className="row">
                    {d.itc_status === "ready" ? (
                      <SubmitButton name="decision" value="claim" variant="ok" small>
                        Claim {formatCents(d.itc_eligible)}
                      </SubmitButton>
                    ) : null}
                    <SubmitButton name="decision" value="reject" variant="danger" small>
                      Not claimable
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
            </section>
          ) : null}

          {recorded && can(ctx, "bill.manage") && d.itc_status !== "claimed" ? (
            <section className="card" aria-labelledby="wd-h">
              <h2 id="wd-h">Recorded by mistake?</h2>
              <details className="inline-details">
                <summary>Withdraw this document</summary>
                <ActionForm
                  action={withdrawSupplierDocumentAction}
                  className="stack-form"
                  aria-label="Withdraw the document"
                >
                  <input type="hidden" name="id" value={d.id} />
                  <TextAreaField name="reason" label="Why?" required rows={2} />
                  <SubmitButton variant="danger" small>
                    Withdraw
                  </SubmitButton>
                </ActionForm>
              </details>
            </section>
          ) : null}
          <p className="meta">
            Recorded {formatDateTime(d.recorded_at, ctx.timezone)} by {d.recorded_by_name}.
          </p>
        </aside>
      </div>
    </>
  );
}

import Link from "next/link";
import { postOpeningAction, previewOpeningAction, verifyOpeningAction } from "@/app/actions/launch";
import { CsvImport } from "@/components/csv-import";
import { ActionForm, SubmitButton, TextAreaField } from "@/components/forms";
import { Badge, EmptyState, Forbidden, Notice, PageHeader } from "@/components/ui";
import { getLaunch } from "@/domain/launch";
import {
  getOpeningBatch,
  listOpeningBatches,
  OPENING_COLUMN_HELP,
  OPENING_COLUMNS,
  OPENING_SAMPLE_CSV,
} from "@/domain/openingBalances";
import { isUuid } from "@/domain/common";
import { formatDate, formatDateTime } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Opening balances" };

export default async function OpeningBalancesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="opening balances" />;
  const sp = await searchParams;
  const [launch, batches] = await Promise.all([getLaunch(ctx.companyId), listOpeningBatches(ctx)]);
  const detail = sp.batch && isUuid(sp.batch) ? await getOpeningBatch(ctx, sp.batch) : null;

  return (
    <>
      <PageHeader
        crumbs={[
          { href: "/settings", label: "Settings" },
          { href: "/settings/launch", label: "Launch" },
        ]}
        title="Opening balances"
        subtitle="What the previous system still had open the day before cutover: unpaid tickets, unapplied money and driver or broker pay."
      />
      {!launch.cutover_date ? (
        <Notice tone="warn" title="Set the cutover date first">
          Opening balances are dated against it.{" "}
          <Link href="/settings/launch#cutover">Set the cutover date</Link>.
        </Notice>
      ) : (
        <Notice tone="info">
          Cutover date: <strong>{formatDate(launch.cutover_date)}</strong>. Every date in the file must be
          before it.
        </Notice>
      )}

      <section className="card stack" aria-labelledby="how-h">
        <h2 id="how-h">How it works</h2>
        <ul className="small">
          <li>
            Each unpaid ticket keeps its original invoice number and date. The invoice is marked as an opening
            balance and its PDF says it is a record of the old invoice, not a new one.
          </li>
          <li>
            GST/HST you already reported in the previous system is marked as reported and never counted again.
            Tax not yet reported goes to the GST/HST period of the invoice date, which must still be open.
          </li>
          <li>
            Money the customer already paid on a ticket is applied to that ticket only. Money not applied to
            any ticket comes in as unapplied cash.
          </li>
          <li>
            Pay the previous system already made is recorded, so it is never proposed again. Other pay is held
            until you mark the batch checked: nothing goes on a bill from an unchecked import.
          </li>
          <li>
            A file posts once. Rows already in the app are skipped. If any row has an error, nothing is
            posted.
          </li>
          <li>
            Input tax credits stay with the returns you already filed. Supplier invoices you have not claimed
            yet are entered in Bills → Supplier invoices after cutover.
          </li>
        </ul>
        <details>
          <summary>Columns</summary>
          <dl className="kv small">
            {OPENING_COLUMNS.map((c) => (
              <div key={c}>
                <dt>
                  <code>{c}</code>
                </dt>
                <dd>{OPENING_COLUMN_HELP[c]}</dd>
              </div>
            ))}
          </dl>
        </details>
      </section>

      {launch.cutover_date ? (
        <CsvImport
          preview={previewOpeningAction}
          commit={postOpeningAction}
          sampleCsv={OPENING_SAMPLE_CSV}
          sampleName="opening-balances-template.csv"
          columnsHint={OPENING_COLUMNS.join(", ")}
          commitLabel="Post {n} rows"
          allOrNothing
          confirm="Post these opening balances? Posted records cannot be deleted; mistakes are corrected with credit notes and reversals."
        />
      ) : null}

      <section className="card flush" aria-labelledby="batches-h">
        <div className="card-header">
          <h2 id="batches-h">Posted batches</h2>
        </div>
        {batches.length === 0 ? (
          <EmptyState title="No opening balances posted yet" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">File</th>
                  <th scope="col">Posted</th>
                  <th scope="col" className="num">
                    Tickets
                  </th>
                  <th scope="col" className="num">
                    Owing at cutover
                  </th>
                  <th scope="col" className="num">
                    Unapplied cash
                  </th>
                  <th scope="col">Checked</th>
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id}>
                    <td>
                      <Link href={`/settings/launch/opening?batch=${b.id}`}>{b.file_name}</Link>
                    </td>
                    <td className="nowrap">
                      {formatDateTime(b.posted_at, ctx.timezone)} · {b.posted_by_name}
                    </td>
                    <td className="num">{b.totals.tickets}</td>
                    <td className="num">{formatCents(b.totals.open)}</td>
                    <td className="num">{formatCents(b.totals.unappliedCash)}</td>
                    <td>
                      {b.status === "verified" ? (
                        <Badge tone="ok">✓ {b.verified_by_name}</Badge>
                      ) : (
                        <Badge tone="warn">Not yet</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detail ? (
        <section className="card flush" aria-labelledby="batch-h">
          <div className="card-header">
            <div>
              <h2 id="batch-h">{detail.batch.file_name}</h2>
              <p className="meta">
                Cutover {formatDate(detail.batch.cutover_date)} · {detail.items.length} rows posted
              </p>
            </div>
            {detail.batch.status === "verified" ? (
              <Badge tone="ok">Checked</Badge>
            ) : (
              <Badge tone="warn">Not checked</Badge>
            )}
          </div>
          <div className="table-wrap tall table-scroll" tabIndex={0} aria-label="Posted rows">
            <table>
              <thead>
                <tr>
                  <th scope="col" className="num">
                    Row
                  </th>
                  <th scope="col">Customer</th>
                  <th scope="col">Invoice or reference</th>
                  <th scope="col">Ticket</th>
                  <th scope="col" className="num">
                    Total
                  </th>
                  <th scope="col" className="num">
                    Paid before
                  </th>
                  <th scope="col">GST/HST</th>
                  <th scope="col">Pay</th>
                </tr>
              </thead>
              <tbody>
                {detail.items.map((i) => (
                  <tr key={i.id}>
                    <td className="num">{i.row_no}</td>
                    <td>{i.customer_name}</td>
                    <td>
                      {i.kind === "ticket" && i.invoice_id ? (
                        <Link href={`/invoices/${i.invoice_id}`}>{i.original_invoice}</Link>
                      ) : i.receipt_id ? (
                        <Link href={`/receipts/${i.receipt_id}`}>{i.receipt_number}</Link>
                      ) : (
                        i.original_reference
                      )}
                      {i.kind === "unapplied_cash" ? <span className="meta"> · unapplied cash</span> : null}
                    </td>
                    <td>
                      {i.workslip_id ? (
                        <Link href={`/workslips/${i.workslip_id}`}>
                          {i.original_reference} ({i.workslip_number})
                        </Link>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="num">{formatCents(i.gross_cents)}</td>
                    <td className="num">{i.kind === "ticket" ? formatCents(i.paid_cents) : "—"}</td>
                    <td>
                      {i.kind === "ticket"
                        ? i.tax_reported_before
                          ? "Reported before"
                          : "Reported in the app"
                        : "—"}
                    </td>
                    <td>
                      {i.payee_status === "paid"
                        ? "Paid before"
                        : i.payee_status === "not_paid"
                          ? "Owing"
                          : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="stack" style={{ padding: 20 }}>
            {detail.batch.status === "verified" && sp.released !== undefined ? (
              <div role="status">
                <Notice tone="ok">
                  Marked checked. {Number(sp.released) || 0} ticket{Number(sp.released) === 1 ? "'s" : "s'"}{" "}
                  pay can now go on bills.
                </Notice>
              </div>
            ) : null}
            {detail.batch.status === "verified" ? (
              <p className="small">
                Checked by {detail.batch.verified_by_name} on{" "}
                {formatDateTime(detail.batch.verified_at, ctx.timezone)}
                {detail.batch.verify_note ? ` — ${detail.batch.verify_note}` : ""}.
              </p>
            ) : (
              <ActionForm
                action={verifyOpeningAction}
                className="stack-form"
                aria-label="Mark the batch checked"
              >
                <input type="hidden" name="id" value={detail.batch.id} />
                <TextAreaField
                  name="note"
                  label="What you checked"
                  hint="For example: totals agree with the previous system's aging and payables reports on the day before cutover."
                  required
                  rows={2}
                  maxLength={500}
                />
                <div>
                  <SubmitButton>Mark checked and release held pay</SubmitButton>
                </div>
              </ActionForm>
            )}
          </div>
        </section>
      ) : null}
    </>
  );
}

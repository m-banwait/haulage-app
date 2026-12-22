import { FileText } from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { issueInvoiceAction } from "@/app/actions/invoices";
import { getBillingSettings } from "@/domain/billingSettings";
import { getCompany } from "@/domain/companies";
import { getInvoice } from "@/domain/invoices";
import { formatDate } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatCents } from "@/lib/money";
import { ActionForm, SubmitButton } from "@/components/forms";
import { LinesTable, TaxSummaryTable, termsLabel, TotalsBlock } from "@/components/invoice-parts";
import { Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404 } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Review invoice" };

/** UI02: the document as it will be issued, what still blocks it, and a distinct Issue step. */
export default async function ReviewInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCtx();
  if (!can(ctx, "invoice.manage")) return <Forbidden what="invoices" />;
  const { id } = await params;
  const d = await loadOr404(getInvoice(ctx, id));
  if (d.invoice.status !== "draft") redirect(`/invoices/${id}`);
  const inv = d.invoice;
  const review = d.review!;
  const [settings, company] = await Promise.all([getBillingSettings(ctx), getCompany(db(), ctx)]);
  const nextNumber = `${settings.invoice_prefix}${String(settings.invoice_next).padStart(4, "0")}`;
  const ready = review.blockers.length === 0;

  return (
    <>
      <PageHeader
        crumbs={[
          { href: "/invoices?view=draft", label: "Invoices" },
          { href: `/invoices/${inv.id}`, label: `Draft · ${inv.customer_display_name}` },
        ]}
        title="Review and issue"
        subtitle="Check the invoice below. Issuing numbers it, saves the PDF for good and records the HST."
        actions={
          <a className="btn" href={`/api/invoices/${inv.id}/pdf`} target="_blank" rel="noopener">
            <FileText size={16} aria-hidden /> Preview PDF
          </a>
        }
      />

      {!ready ? (
        <Notice tone="err" title="Fix these before issuing">
          <ul>
            {review.blockers.map((b) => (
              <li key={b.message}>
                {b.message} {b.href ? <Link href={b.href}>Fix this</Link> : null}
              </li>
            ))}
          </ul>
          <Link href={`/invoices/${inv.id}`}>Back to the draft</Link>
        </Notice>
      ) : null}
      {review.warnings.length > 0 ? (
        <Notice tone="warn" title="Check before issuing">
          <ul>
            {review.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <div className="grid grid-main-side">
        <article className="card doc-preview" aria-label="Invoice preview">
          <div className="doc-head">
            <div>
              <strong className="doc-issuer">{company.legal_name}</strong>
              {company.trade_name && company.trade_name !== company.legal_name ? (
                <div className="meta">Operating as {company.trade_name}</div>
              ) : null}
              <div className="meta">GST/HST registration no. {review.gstNumber ?? "missing"}</div>
            </div>
            <div className="doc-facts">
              <div className="doc-title">INVOICE</div>
              <dl className="kv">
                <dt>Number</dt>
                <dd>
                  {nextNumber} <span className="meta">(assigned when issued)</span>
                </dd>
                <dt>Date</dt>
                <dd>{formatDate(review.date)}</dd>
                <dt>Terms</dt>
                <dd>{termsLabel(review.termsDays)}</dd>
                <dt>Due</dt>
                <dd>{formatDate(review.dueDate)}</dd>
              </dl>
            </div>
          </div>
          <div className="grid grid-2">
            <dl className="kv">
              <dt>Bill to</dt>
              <dd>{inv.customer_display_name}</dd>
              {inv.customer_reference ? (
                <>
                  <dt>Your reference</dt>
                  <dd>{inv.customer_reference}</dd>
                </>
              ) : null}
              {inv.replaces_number ? (
                <>
                  <dt>Replaces</dt>
                  <dd>
                    {inv.replaces_number}
                    {inv.replaces_credit_note ? ` (credited by ${inv.replaces_credit_note})` : ""}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
          <LinesTable lines={review.lines} caption="Lines as they will be issued" />
          <div className="grid grid-2">
            <TaxSummaryTable groups={review.groups} />
            <TotalsBlock totals={review.totals} groups={review.groups} />
          </div>
          {inv.notes || settings.invoice_note ? (
            <div className="small pre-line">
              {[inv.notes, settings.invoice_note].filter(Boolean).join("\n")}
            </div>
          ) : null}
        </article>

        <aside className="stack" style={{ gap: 18 }}>
          <section className="card builder-summary" aria-labelledby="issue-h">
            <h2 id="issue-h">Issue</h2>
            <TotalsBlock totals={review.totals} groups={review.groups} count={review.lines.length} />
            {ready ? (
              <ActionForm
                action={issueInvoiceAction}
                className="stack-form"
                confirm={`Issue this invoice to ${inv.customer_display_name} for ${formatCents(review.totals.gross)}? It gets the next number, the PDF is saved and cannot be changed, and ${formatCents(review.totals.tax)} HST is recorded.`}
              >
                <input type="hidden" name="id" value={inv.id} />
                <input type="hidden" name="revision" value={inv.revision} />
                <p className="small">
                  It will be numbered <strong>{nextNumber}</strong> unless someone else issues an invoice
                  first. After issuing, corrections need a credit note.
                </p>
                <div>
                  <SubmitButton variant="ok" pendingLabel="Issuing…">
                    Issue invoice
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="small warn-text">Issuing is not available until the items above are fixed.</p>
            )}
            <Link href={`/invoices/${inv.id}`}>Back to the draft</Link>
          </section>
        </aside>
      </div>
    </>
  );
}

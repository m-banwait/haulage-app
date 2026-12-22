import Link from "next/link";
import type { ReactNode } from "react";
import { INVOICE_STATUS_LABEL, type InvoiceLineView, type InvoiceStatus } from "@/domain/invoices";
import { formatDate } from "@/lib/dates";
import { formatCents, formatPrice, formatTaxRate, type LineAmounts } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import type { DocTaxGroup } from "@/server/documents";

const STATUS_STYLE: Record<InvoiceStatus, { cls: string; symbol: string }> = {
  draft: { cls: "", symbol: "○" },
  issued: { cls: "info", symbol: "✓" },
  credited: { cls: "warn", symbol: "↺" },
  discarded: { cls: "", symbol: "✕" },
};

export function InvoiceStatusBadge({ status }: { status: InvoiceStatus }) {
  const s = STATUS_STYLE[status];
  return (
    <span className={`badge ${s.cls}`}>
      <span aria-hidden>{s.symbol}</span>
      {INVOICE_STATUS_LABEL[status]}
    </span>
  );
}

/** The money summary: sales by tax treatment, tax, and the CAD total. */
export function TotalsBlock({
  totals,
  groups,
  count,
  credit = false,
  incomplete = 0,
}: {
  totals: LineAmounts;
  groups: DocTaxGroup[];
  count?: number;
  credit?: boolean;
  incomplete?: number;
}) {
  const sign = credit ? -1 : 1;
  const taxable = groups.filter((g) => g.tax !== 0 || g.mark === "H");
  return (
    <>
      <dl className="totals">
        {count !== undefined ? (
          <div>
            <dt>Tickets</dt>
            <dd>{count}</dd>
          </div>
        ) : null}
        <div>
          <dt>Sales before tax</dt>
          <dd>{formatCents(sign * totals.net)}</dd>
        </div>
        {taxable.length === 0 ? (
          <div>
            <dt>HST</dt>
            <dd>{formatCents(0)}</dd>
          </div>
        ) : (
          taxable.map((g) => (
            <div key={g.mark}>
              <dt>{g.label}</dt>
              <dd>{formatCents(sign * g.tax)}</dd>
            </div>
          ))
        )}
        <div className="totals-grand">
          <dt>{credit ? "Total credit (CAD)" : "Total (CAD)"}</dt>
          <dd>{formatCents(sign * totals.gross)}</dd>
        </div>
      </dl>
      {incomplete > 0 ? (
        <p className="small warn-text">
          Not counted: {incomplete} ticket{incomplete === 1 ? "" : "s"} without a price or tax decision.
        </p>
      ) : null}
    </>
  );
}

export function TaxSummaryTable({ groups }: { groups: DocTaxGroup[] }) {
  if (groups.length === 0) return null;
  return (
    <div className="table-wrap">
      <table className="dense">
        <caption className="sr-only">Sales and tax by treatment</caption>
        <thead>
          <tr>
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
          {groups.map((g) => (
            <tr key={g.mark}>
              <td>
                <span className="tax-mark">{g.mark}</span> {g.label}
              </td>
              <td className="num">{formatCents(g.base)}</td>
              <td className="num">{formatCents(g.tax)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Lines exactly as on the document (issued, credited) or as they would print (draft). */
export function LinesTable({
  lines,
  actions,
  caption,
}: {
  lines: InvoiceLineView[];
  actions?: (line: InvoiceLineView) => ReactNode;
  caption: string;
}) {
  return (
    <div className="table-wrap">
      <table className="dense">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Workslip · ticket</th>
            <th scope="col">Truck</th>
            <th scope="col" className="num">
              Quantity
            </th>
            <th scope="col" className="num">
              Rate
            </th>
            <th scope="col">Tax</th>
            <th scope="col" className="num">
              Amount
            </th>
            {actions ? (
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id}>
              <td className="nowrap">{formatDate(l.service_date)}</td>
              <td>
                <Link href={`/workslips/${l.workslip_id}`}>{l.workslip_number}</Link>
                <div className="meta">{l.ticket_reference}</div>
                <div className="meta">{l.description}</div>
                {l.problems.map((p) => (
                  <div key={p} className="small warn-text">
                    ! {p}
                  </div>
                ))}
              </td>
              <td className="nowrap">
                <Link href={`/fleet/${l.truck_id}`}>{l.unit_number}</Link>
                <div className="meta">
                  {l.assignment_type === "brokered" ? "Broker truck" : "Company truck"}
                </div>
              </td>
              <td className="num nowrap">{formatQuantity(l.quantity, l.unit_code)}</td>
              <td className="num nowrap">
                {l.unit_price ? formatPrice(l.unit_price) : "—"}
                {l.tax_inclusive ? <div className="meta">incl. tax</div> : null}
                {l.price_override ? (
                  <div className="meta" title={l.override_reason ?? undefined}>
                    Set by {l.override_by_name}
                  </div>
                ) : null}
              </td>
              <td className="nowrap">
                {l.tax.ok ? (
                  <span title={l.tax.basis}>
                    <span className="tax-mark">{l.tax.mark}</span> {formatTaxRate(l.tax.rate)}
                  </span>
                ) : (
                  <span className="warn-text">Review</span>
                )}
              </td>
              <td className="num nowrap">{l.amounts ? formatCents(l.amounts.net) : "—"}</td>
              {actions ? <td className="nowrap">{actions(l)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const TERMS_HINT = "Days after the invoice date. 0 means due on receipt.";

export function termsLabel(days: number | null | undefined) {
  if (days === null || days === undefined) return "—";
  return days === 0 ? "Due on receipt" : `Net ${days} days`;
}

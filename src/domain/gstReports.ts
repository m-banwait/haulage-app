import { db, sql } from "@/lib/db";
import type { Ctx } from "@/server/context";
import { notFound } from "@/server/errors";
import { isUuid } from "./common";
import { periodSummaries, purchaseRows, requireReturnView, returnMode } from "./taxReturns";

/**
 * GST/HST reporting exports that work whether returns are prepared here or in other software:
 * the input tax credit register for one period and a one-row-per-period summary. Same access as
 * the GST/HST screens.
 */

function esc(v: string | number): string {
  let s = String(v);
  // Spreadsheet formula injection guard (numbers such as -12.00 stay numbers).
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const money = (c: number) => (c / 100).toFixed(2);
const line = (cells: Array<string | number>) => cells.map(esc).join(",");

export async function purchasesCsv(ctx: Ctx, periodId: string): Promise<{ filename: string; text: string }> {
  requireReturnView(ctx);
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const period = await db().maybeOne<{ start_date: string; end_date: string }>(sql`
    SELECT start_date, end_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND id = ${periodId}`);
  if (!period) throw notFound("Reporting period");
  const rows = await purchaseRows(ctx, periodId);
  const out = [
    line([
      "Tax date",
      "Type",
      "Supplier document",
      "Document date",
      "Payee type",
      "Driver or broker",
      "Before tax (CAD)",
      "Tax charged (CAD)",
      "Input tax credit (CAD)",
      "Note",
    ]),
    ...rows.map((r) =>
      line([
        r.tax_date,
        r.event_type === "itc_claimed" ? "Credit claimed" : "Credit reduced",
        r.document_number,
        r.document_date,
        r.payee_type === "driver" ? "Driver" : "Broker",
        r.payee_name,
        money(r.base_cents),
        money(r.tax_cents),
        money(r.itc_cents),
        r.note,
      ]),
    ),
    line([
      "Total",
      "",
      "",
      "",
      "",
      "",
      money(rows.reduce((s, r) => s + r.base_cents, 0)),
      money(rows.reduce((s, r) => s + r.tax_cents, 0)),
      money(rows.reduce((s, r) => s + r.itc_cents, 0)),
      `${rows.length} entries`,
    ]),
  ];
  return {
    filename: `input-tax-credits-${period.start_date}-to-${period.end_date}.csv`,
    text: "\ufeff" + out.join("\r\n") + "\r\n",
  };
}

/**
 * One row per reporting period that has started, newest first. The recorded columns are what the
 * app holds (sales tax on invoices, credits and advances; input tax credits on supplier invoices).
 * When returns are prepared here, the approved or preview return lines follow.
 */
export async function summaryCsv(ctx: Ctx): Promise<{ filename: string; text: string }> {
  requireReturnView(ctx);
  const [mode, periods] = await Promise.all([returnMode(ctx), periodSummaries(ctx)]);
  const head = [
    "Period start",
    "Period end",
    "Return due",
    "Payment due",
    "Sales before tax (CAD)",
    "GST/HST charged (CAD)",
    "Input tax credits (CAD)",
    "Net recorded (CAD)",
  ];
  if (mode === "app") head.push("Status", "Line 105", "Line 108", "Line 109", "Line 113C", "Filed on");
  const rows = periods.map((p) => {
    const cells: Array<string | number> = [
      p.start_date,
      p.end_date,
      p.filing_due_date,
      p.payment_due_date,
      money(p.recorded.salesBase),
      money(p.recorded.salesTax),
      money(p.recorded.itc),
      money(p.recorded.salesTax - p.recorded.itc),
    ];
    if (mode === "app") {
      cells.push(
        p.status === "locked" ? `Approved version ${p.version ?? ""}`.trim() : "Open (preview)",
        money(p.lines["105"]),
        money(p.lines["108"]),
        money(p.lines["109"]),
        money(p.lines["113C"]),
        p.filed_on ?? "",
      );
    }
    return line(cells);
  });
  return {
    filename: `gst-hst-summary-by-period.csv`,
    text: "\ufeff" + [line(head), ...rows].join("\r\n") + "\r\n",
  };
}

import { formatDate } from "@/lib/dates";
import {
  LINE_KEYS,
  LINE_LABEL,
  OUTSIDE_KIND,
  OUTSIDE_KINDS,
  type OutsideTotals,
  type ReturnLines,
} from "@/lib/gstReturn";
import { formatCents } from "@/lib/money";
import type { DocParty } from "./documents";
import { kit, LAYOUT } from "./receiptDocuments";

/**
 * T07: the GST/HST return summary as a PDF. Dark text on white whatever the screen theme. A preview
 * says so on every page; an approved version names who approved it. Neither is a filed return.
 */

export interface ReturnSummaryDocument {
  preview: boolean;
  version: number | null;
  approvedBy: string | null;
  approvedAt: string | null;
  issuer: DocParty;
  logo?: Buffer | null;
  account: string | null;
  period: { start: string; end: string; frequency: string; filingDue: string; paymentDue: string };
  lines: ReturnLines;
  nil: boolean;
  sources: {
    salesCount: number;
    salesBase: number;
    salesTax: number;
    purchaseCount: number;
    itc: number;
    outside: OutsideTotals;
  };
  outside: {
    status: "pending" | "reconciled" | "none";
    books: { sales: number | null; tax: number | null; itc: number | null };
    entries: { sales: number; tax: number; itc: number };
    by: string | null;
  };
  notes: string[];
  keepUntil: string;
  generatedAt: string;
}

export function dollars(cents: number): string {
  const d = Math.round(Math.abs(cents) / 100) * Math.sign(cents);
  return `${d < 0 ? "-" : ""}$${new Intl.NumberFormat("en-CA").format(Math.abs(d))}`;
}

const FREQ: Record<string, string> = { monthly: "Monthly", quarterly: "Quarterly", annual: "Annual" };

export async function renderReturnSummaryPdf(d: ReturnSummaryDocument): Promise<Buffer> {
  const { LEFT, WIDTH, MUTED } = LAYOUT;
  const range = `${formatDate(d.period.start)} - ${formatDate(d.period.end)}`;
  const k = kit({
    Title: `GST/HST return ${range} - ${d.issuer.name}${d.preview ? " (PREVIEW - NOT FILED)" : ""}`,
    Author: d.issuer.name,
    Subject: "GST/HST return working papers (regular method)",
  });
  const facts: Array<[string, string]> = [
    ["Reporting period", range],
    ["Frequency", FREQ[d.period.frequency] ?? d.period.frequency],
    ["Method", "Regular method"],
  ];
  if (d.account) facts.push(["Program account", d.account]);
  facts.push(["Status", d.preview ? "PREVIEW - NOT FILED" : `Approved version ${d.version}`]);
  if (!d.preview && d.approvedBy) facts.push(["Approved by", `${d.approvedBy}, ${d.approvedAt ?? ""}`]);
  facts.push(
    ["Return due", formatDate(d.period.filingDue)],
    ["Payment due", formatDate(d.period.paymentDue)],
  );
  let y = k.header(d.issuer, d.logo, "GST/HST return", facts);
  y = d.preview
    ? k.banner(
        "PREVIEW - NOT FILED. These figures can still change until a finance reviewer approves and locks the period.",
        y,
        "alert",
      )
    : k.banner(
        `Approved and locked working papers, version ${d.version}. File the return with the CRA outside this app, then record the confirmation number.`,
        y,
        "info",
      );
  if (d.nil) {
    y = k.banner(
      "Nil return: every line is $0.00. A nil return still has to be filed by its due date.",
      y,
      "info",
    );
  }
  k.text("RETURN LINES", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  y = k.table(
    [
      { label: "Line", width: 50, align: "left" },
      { label: "Description", width: WIDTH - 50 - 120, align: "left" },
      { label: "Amount (CAD)", width: 120, align: "right" },
    ],
    LINE_KEYS.map((key) => [
      key,
      key === "101"
        ? `${LINE_LABEL[key]} (reported in whole dollars; exact ${formatCents(d.lines["101"])})`
        : LINE_LABEL[key],
      key === "101" ? dollars(d.lines["101"]) : formatCents(d.lines[key]),
    ]),
    y,
    (i) => ["109", "113C", "114", "115"].includes(LINE_KEYS[i]!),
  );
  y += 16;
  k.text("WHERE THE FIGURES COME FROM", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  const sourceRows: string[][] = [
    [
      "Sales register (invoices, credit notes, advances)",
      String(d.sources.salesCount),
      formatCents(d.sources.salesBase),
      formatCents(d.sources.salesTax),
    ],
    ["Driver and broker input tax credits", String(d.sources.purchaseCount), "-", formatCents(d.sources.itc)],
  ];
  for (const kind of OUTSIDE_KINDS) {
    const o = d.sources.outside[kind];
    if (!o.count) continue;
    sourceRows.push([
      `Outside entries: ${OUTSIDE_KIND[kind].label} (line ${OUTSIDE_KIND[kind].line})`,
      String(o.count),
      o.base ? formatCents(o.base) : "-",
      formatCents(o.tax),
    ]);
  }
  y = k.table(
    [
      { label: "Source", width: WIDTH - 60 - 110 - 110, align: "left" },
      { label: "Entries", width: 60, align: "right" },
      { label: "Before tax", width: 110, align: "right" },
      { label: "GST/HST", width: 110, align: "right" },
    ],
    sourceRows,
    y,
  );
  y += 16;
  k.text("OUTSIDE RECORDS", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  const o = d.outside;
  const outsideText =
    o.status === "none"
      ? `Confirmed: no revenue, credits or adjustments outside this app for this period${o.by ? ` (${o.by})` : ""}.`
      : o.status === "reconciled"
        ? `Reconciled to the company's books${o.by ? ` by ${o.by}` : ""}: other sales ${formatCents(o.books.sales ?? 0)}, GST/HST on them ${formatCents(o.books.tax ?? 0)}, other input tax credits ${formatCents(o.books.itc ?? 0)}.`
        : `Not reconciled yet. Accepted outside entries: other sales ${formatCents(o.entries.sales)}, GST/HST ${formatCents(o.entries.tax)}, other input tax credits ${formatCents(o.entries.itc)}.`;
  y = k.text(outsideText, LEFT, y, { width: WIDTH }) + 10;
  if (d.notes.length) {
    k.text(d.preview ? "STILL OPEN" : "NOTES AT APPROVAL", LEFT, y, { size: 7.5, bold: true, color: MUTED });
    y += 12;
    for (const n of d.notes) y = k.text(`- ${n}`, LEFT, y, { width: WIDTH }) + 3;
    y += 6;
  }
  k.text(
    `Prepared by the app on ${d.generatedAt} from its own records and the outside entries above. The app does not file returns or move money. Keep these records until ${formatDate(d.keepUntil)}.`,
    LEFT,
    y + 4,
    { width: WIDTH, color: MUTED, size: 8 },
  );
  return k.footer(
    `GST/HST working papers - ${d.issuer.name} - ${range}${d.preview ? " - PREVIEW - NOT FILED" : ` - version ${d.version}`}`,
  );
}

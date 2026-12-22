import PDFDocument from "pdfkit";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { clean, type DocParty } from "./documents";

/**
 * R04: the customer receipt and the customer statement, as PDF. Same look as invoices: dark text
 * on white whatever the screen theme. A receipt confirms money received; it is not a sale and
 * shows no new GST/HST.
 */

export interface ReceiptDocument {
  number: string;
  version: number;
  /** Why this version exists, for versions after the first. */
  versionNote: string | null;
  firstIssuedOn: string;
  reversed: { date: string; reason: string } | null;
  receivedOn: string;
  method: string;
  reference: string | null;
  amount: number;
  issuer: DocParty;
  customer: DocParty;
  allocations: Array<{
    invoice: string;
    invoiceDate: string;
    workslip: string;
    ticket: string;
    serviceDate: string;
    amount: number;
  }>;
  applied: number;
  unapplied: number;
  unappliedNote: string | null;
  logo?: Buffer | null;
}

export interface StatementDocument {
  issuer: DocParty;
  customer: DocParty;
  logo?: Buffer | null;
  from: string;
  to: string;
  opening: number;
  activity: Array<{
    date: string;
    type: string;
    document: string;
    detail: string;
    charge: number | null;
    credit: number | null;
    balance: number;
  }>;
  closing: number;
  openInvoices: Array<{
    number: string;
    date: string;
    due: string;
    total: number;
    paid: number;
    open: number;
    daysOverdue: number;
  }>;
  openTotal: number;
  unapplied: number;
  aging: Array<{ label: string; amount: number }>;
}

const INK = "#101E33";
const MUTED = "#52657C";
const RULE = "#DFE6EF";
const SHADE = "#F5F8FC";
const ALERT_INK = "#A52A36";
const ALERT_BG = "#FDECEE";
const INFO_BG = "#E6F4FF";
const INFO_INK = "#0069B4";
const LEFT = 48;
const RIGHT = 564;
const WIDTH = RIGHT - LEFT;
const TOP = 48;
const BOTTOM = 792 - 64;
const RX = 330;
const RW = RIGHT - RX;

type Align = "left" | "right" | "center";
interface Column {
  label: string;
  width: number;
  align: Align;
}

/** Shared page layout for app-made documents (receipts, statements, pay statements). */
export const LAYOUT = { LEFT, RIGHT, WIDTH, MUTED, RX, RW };

export function kit(info: { Title: string; Author: string; Subject: string }) {
  const doc = new PDFDocument({
    size: "LETTER",
    margins: { top: TOP, bottom: 40, left: LEFT, right: 612 - RIGHT },
    bufferPages: true,
    info: { Title: clean(info.Title), Author: clean(info.Author), Subject: clean(info.Subject) },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const text = (
    value: string,
    x: number,
    y: number,
    o: { width?: number; align?: Align; size?: number; bold?: boolean; color?: string } = {},
  ) => {
    doc
      .font(o.bold ? "Helvetica-Bold" : "Helvetica")
      .fontSize(o.size ?? 9)
      .fillColor(o.color ?? INK)
      .text(clean(value), x, y, {
        width: o.width,
        align: o.align ?? "left",
        lineBreak: o.width !== undefined,
      });
    return doc.y;
  };
  const heightOf = (value: string, width: number, size = 8.5) =>
    doc.font("Helvetica").fontSize(size).heightOfString(clean(value), { width });

  /** Issuer block on the left, title and facts on the right. Returns the y below both. */
  const header = (
    issuer: DocParty,
    logo: Buffer | null | undefined,
    title: string,
    facts: Array<[string, string]>,
  ) => {
    let leftY = TOP;
    if (logo) {
      try {
        doc.image(logo, LEFT, TOP, { fit: [180, 56] });
        leftY = TOP + 64;
      } catch {
        leftY = TOP;
      }
    }
    if (leftY === TOP) {
      leftY = text(issuer.secondName || issuer.name, LEFT, TOP, { width: 260, size: 15, bold: true }) + 10;
    }
    leftY = text(issuer.name, LEFT, leftY, { width: 260, bold: true });
    if (issuer.secondName && issuer.secondName !== issuer.name) {
      leftY = text(`Operating as ${issuer.secondName}`, LEFT, leftY, { width: 260, color: MUTED });
    }
    for (const line of issuer.addressLines) leftY = text(line, LEFT, leftY, { width: 260 });
    if (issuer.gstNumber) {
      leftY = text(`GST/HST registration no. ${issuer.gstNumber}`, LEFT, leftY + 2, {
        width: 260,
        bold: true,
      });
    }
    let rightY = text(title.toUpperCase(), RX, TOP, { width: RW, align: "right", size: 20, bold: true }) + 6;
    for (const [k, v] of facts) {
      text(k, RX, rightY, { width: 110, color: MUTED });
      rightY = Math.max(
        rightY + 12,
        text(v, RX + 110, rightY, { width: RW - 110, align: "right", bold: true }),
      );
    }
    const y = Math.max(leftY, rightY) + 18;
    doc
      .moveTo(LEFT, y - 8)
      .lineTo(RIGHT, y - 8)
      .lineWidth(0.6)
      .strokeColor(RULE)
      .stroke();
    return y;
  };

  /** A table with a shaded header that repeats on each new page. Returns the y below it. */
  const table = (columns: Column[], rows: string[][], start: number, bold?: (row: number) => boolean) => {
    const drawHead = (top: number) => {
      doc.rect(LEFT, top, WIDTH, 18).fill(SHADE);
      let x = LEFT;
      for (const c of columns) {
        text(c.label, x + 4, top + 5, {
          width: c.width - 8,
          align: c.align,
          size: 7.5,
          bold: true,
          color: MUTED,
        });
        x += c.width;
      }
      return top + 22;
    };
    let y = start + 18 > BOTTOM ? (doc.addPage(), TOP) : start;
    y = drawHead(y);
    rows.forEach((cells, i) => {
      const h = Math.max(...columns.map((c, j) => heightOf(cells[j] ?? "", c.width - 8))) + 8;
      if (y + h > BOTTOM) {
        doc.addPage();
        y = drawHead(TOP);
      }
      let x = LEFT;
      columns.forEach((c, j) => {
        text(cells[j] ?? "", x + 4, y + 3, {
          width: c.width - 8,
          align: c.align,
          size: 8.5,
          bold: bold?.(i),
        });
        x += c.width;
      });
      y += h;
      doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.4).strokeColor(RULE).stroke();
    });
    return y;
  };

  /** Label and amount rows on the right, the last one large with a rule above it. */
  const totals = (
    rows: Array<{ label: string; value: string; bold?: boolean; big?: boolean }>,
    start: number,
  ) => {
    let y = start + rows.length * 18 + 20 > BOTTOM ? (doc.addPage(), TOP) : start;
    for (const r of rows) {
      if (r.big) {
        doc.moveTo(RX, y).lineTo(RIGHT, y).lineWidth(0.8).strokeColor(INK).stroke();
        y += 5;
      }
      const lb = text(r.label, RX, y, { width: RW - 88, bold: r.bold, size: r.big ? 10.5 : 9 });
      const vb = text(r.value, RIGHT - 84, y, {
        width: 84,
        align: "right",
        bold: r.bold,
        size: r.big ? 10.5 : 9,
      });
      y = Math.max(y + (r.big ? 16 : 14), lb + 3, vb + 3);
    }
    return y;
  };

  const banner = (message: string, y: number, tone: "alert" | "info") => {
    const h = heightOf(message, WIDTH - 16, 8.5) + 10;
    doc.rect(LEFT, y, WIDTH, h).fill(tone === "alert" ? ALERT_BG : INFO_BG);
    text(message, LEFT + 8, y + 5, {
      width: WIDTH - 16,
      size: 8.5,
      bold: true,
      color: tone === "alert" ? ALERT_INK : INFO_INK,
    });
    return y + h + 10;
  };

  const footer = (label: string) => {
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      doc
        .moveTo(LEFT, 792 - 46)
        .lineTo(RIGHT, 792 - 46)
        .lineWidth(0.4)
        .strokeColor(RULE)
        .stroke();
      text(label, LEFT, 792 - 38, { width: 380, size: 7.5, color: MUTED });
      text(`Page ${i - range.start + 1} of ${range.count}`, RIGHT - 120, 792 - 38, {
        width: 120,
        align: "right",
        size: 7.5,
        color: MUTED,
      });
    }
    doc.end();
    return finished;
  };

  const party = (heading: string, p: DocParty, y: number) => {
    text(heading, LEFT, y, { size: 7.5, bold: true, color: MUTED });
    let by = text(p.name, LEFT, y + 11, { width: 260, bold: true, size: 10 });
    for (const line of p.addressLines) by = text(line, LEFT, by, { width: 260 });
    return by;
  };

  return { doc, text, header, table, totals, banner, footer, party };
}

export async function renderReceiptPdf(d: ReceiptDocument): Promise<Buffer> {
  const k = kit({
    Title: `Receipt ${d.number} - ${d.issuer.name}`,
    Author: d.issuer.name,
    Subject: `Receipt for ${d.customer.name}`,
  });
  const facts: Array<[string, string]> = [
    ["Receipt no.", d.version > 1 ? `${d.number} (version ${d.version})` : d.number],
    ["Date received", formatDate(d.receivedOn)],
    ["Payment method", d.method],
  ];
  if (d.reference) facts.push(["Payment reference", d.reference]);
  facts.push(["Amount received", formatCents(d.amount)]);
  facts.push(["Currency", "CAD"]);
  let y = k.header(d.issuer, d.logo, "Receipt", facts);
  if (d.reversed) {
    y = k.banner(
      `REVERSED on ${formatDate(d.reversed.date)}: ${d.reversed.reason}. This payment no longer counts against your account.`,
      y,
      "alert",
    );
  } else if (d.versionNote) {
    y = k.banner(
      `Revised receipt. ${d.versionNote} This version replaces the receipt first issued on ${formatDate(d.firstIssuedOn)}.`,
      y,
      "info",
    );
  }
  y = k.party("RECEIVED FROM", d.customer, y) + 16;
  k.text("APPLIED TO", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  if (d.allocations.length === 0) {
    y = k.text("Nothing is applied to an invoice yet.", LEFT, y, { width: WIDTH, color: MUTED }) + 8;
  } else {
    y = k.table(
      [
        { label: "Invoice", width: 76, align: "left" },
        { label: "Invoice date", width: 76, align: "left" },
        { label: "Workslip", width: 76, align: "left" },
        { label: "Ticket", width: 108, align: "left" },
        { label: "Work date", width: 80, align: "left" },
        { label: "Amount applied", width: 100, align: "right" },
      ],
      d.allocations.map((a) => [
        a.invoice,
        formatDate(a.invoiceDate),
        a.workslip,
        a.ticket,
        formatDate(a.serviceDate),
        formatCents(a.amount),
      ]),
      y,
    );
  }
  const ty = k.totals(
    [
      { label: "Amount received", value: formatCents(d.amount) },
      { label: "Applied to invoices", value: formatCents(d.applied) },
      { label: "Unapplied (held on your account)", value: formatCents(d.unapplied), bold: true, big: true },
    ],
    y + 14,
  );
  let ny = y + 14;
  ny =
    k.text(
      "This receipt confirms money received. It is not an invoice and does not charge GST/HST. The GST/HST is shown on each invoice.",
      LEFT,
      ny,
      { width: 260, size: 8.5, color: MUTED },
    ) + 6;
  if (d.unappliedNote) k.text(d.unappliedNote, LEFT, ny, { width: 260, size: 8.5 });
  void ty;
  return k.footer(`${d.issuer.name} - Receipt ${d.number}${d.version > 1 ? ` (version ${d.version})` : ""}`);
}

export async function renderStatementPdf(d: StatementDocument): Promise<Buffer> {
  const k = kit({
    Title: `Statement ${d.customer.name} ${d.to}`,
    Author: d.issuer.name,
    Subject: `Statement of account for ${d.customer.name}`,
  });
  let y = k.header(d.issuer, d.logo, "Statement", [
    ["Statement date", formatDate(d.to)],
    ["Period", `${formatDate(d.from)} - ${formatDate(d.to)}`],
    ["Amount due", formatCents(d.openTotal)],
    ["Currency", "CAD"],
  ]);
  y = k.party("ACCOUNT", d.customer, y) + 16;
  k.text("ACCOUNT ACTIVITY", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  const rows = [
    ["", "", "", "Balance at the start of the period", "", "", formatCents(d.opening)],
    ...d.activity.map((a) => [
      formatDate(a.date),
      a.type,
      a.document,
      a.detail,
      a.charge === null ? "" : formatCents(a.charge),
      a.credit === null ? "" : formatCents(a.credit),
      formatCents(a.balance),
    ]),
    ["", "", "", "Balance at the end of the period", "", "", formatCents(d.closing)],
  ];
  y = k.table(
    [
      { label: "Date", width: 66, align: "left" },
      { label: "Type", width: 62, align: "left" },
      { label: "Document", width: 62, align: "left" },
      { label: "Details", width: 130, align: "left" },
      { label: "Charges", width: 66, align: "right" },
      { label: "Payments and credits", width: 64, align: "right" },
      { label: "Balance", width: 66, align: "right" },
    ],
    rows,
    y,
    (i) => i === 0 || i === rows.length - 1,
  );
  y += 16;
  k.text(`OPEN INVOICES AT ${formatDate(d.to).toUpperCase()}`, LEFT, y, {
    size: 7.5,
    bold: true,
    color: MUTED,
  });
  y += 12;
  if (d.openInvoices.length === 0) {
    y = k.text("No invoices are open.", LEFT, y, { width: WIDTH, color: MUTED }) + 8;
  } else {
    y = k.table(
      [
        { label: "Invoice", width: 76, align: "left" },
        { label: "Invoice date", width: 76, align: "left" },
        { label: "Due date", width: 76, align: "left" },
        { label: "Total", width: 72, align: "right" },
        { label: "Paid", width: 72, align: "right" },
        { label: "Open", width: 72, align: "right" },
        { label: "Days overdue", width: 72, align: "right" },
      ],
      d.openInvoices.map((i) => [
        i.number,
        formatDate(i.date),
        formatDate(i.due),
        formatCents(i.total),
        formatCents(i.paid),
        formatCents(i.open),
        i.daysOverdue > 0 ? String(i.daysOverdue) : "-",
      ]),
      y,
    );
  }
  const agingRows = d.aging.map((a) => ({ label: a.label, value: formatCents(a.amount) }));
  k.totals(
    [
      ...agingRows,
      { label: "Open invoices", value: formatCents(d.openTotal), bold: true },
      { label: "Unapplied payments on account", value: formatCents(d.unapplied ? -d.unapplied : 0) },
      { label: "Net amount due (CAD)", value: formatCents(d.openTotal - d.unapplied), bold: true, big: true },
    ],
    y + 14,
  );
  k.text(
    "Please quote the invoice numbers with your payment. Payments received after the statement date are not shown.",
    LEFT,
    y + 14,
    { width: 260, size: 8.5, color: MUTED },
  );
  return k.footer(`${d.issuer.name} - Statement for ${d.customer.name} at ${formatDate(d.to)}`);
}

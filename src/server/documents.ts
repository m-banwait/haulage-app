import PDFDocument from "pdfkit";
import { formatDate } from "@/lib/dates";
import { formatCents, formatPrice } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";

/**
 * Customer documents as PDF (T03, T05): invoices, previews and credit notes. Always printed in
 * dark text on white, whatever theme is on screen. Internal pay rates, payees and original
 * ticket images never appear on a customer document.
 */

export interface DocParty {
  name: string;
  /** Trade name for the issuer ("operating as"), shown when it differs from the legal name. */
  secondName?: string | null;
  addressLines: string[];
  gstNumber?: string | null;
}

export interface DocLine {
  serviceDate: string;
  ticket: string;
  truck: string;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string | null;
  taxMark: string;
  net: number;
}

export interface DocTaxGroup {
  mark: string;
  label: string;
  base: number;
  tax: number;
}

export interface BillingDocument {
  kind: "invoice" | "credit_note";
  preview?: boolean;
  number: string | null;
  date: string;
  dueDate?: string | null;
  termsDays?: number | null;
  issuer: DocParty;
  customer: DocParty;
  customerReference?: string | null;
  /** Invoice: the credited invoice this one replaces. */
  replaces?: { number: string; date: string; creditNote?: string | null } | null;
  /** Credit note: the invoice it cancels. */
  original?: { number: string; date: string } | null;
  reason?: string | null;
  lines: DocLine[];
  taxGroups: DocTaxGroup[];
  totals: { net: number; tax: number; gross: number };
  notes?: string[];
  logo?: Buffer | null;
}

const INK = "#101E33";
const MUTED = "#52657C";
const RULE = "#DFE6EF";
const SHADE = "#F5F8FC";
const ALERT_INK = "#A52A36";
const ALERT_BG = "#FDECEE";

const LEFT = 48;
const RIGHT = 564;
const WIDTH = RIGHT - LEFT;
const TOP = 48;
const BOTTOM = 792 - 64;

const COLUMNS = [
  { key: "date", label: "Date", width: 64, align: "left" },
  { key: "ticket", label: "Ticket", width: 66, align: "left" },
  { key: "truck", label: "Truck", width: 38, align: "left" },
  { key: "description", label: "Description", width: 140, align: "left" },
  { key: "qty", label: "Quantity", width: 54, align: "right" },
  { key: "rate", label: "Rate", width: 56, align: "right" },
  { key: "tax", label: "Tax", width: 30, align: "center" },
  { key: "amount", label: "Amount", width: 68, align: "right" },
] as const;

// The built-in PDF fonts cover Western European text (Windows-1252). Anything else is replaced.
const WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
export function clean(text: string | null | undefined): string {
  if (!text) return "";
  return Array.from(text.replace(/→/g, "->").replace(/−/g, "-"))
    .map((ch) => {
      const code = ch.codePointAt(0)!;
      if (code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) return ch;
      return WIN_ANSI_EXTRA.includes(ch) ? ch : "?";
    })
    .join("");
}

function money(cents: number, credit: boolean): string {
  return clean(formatCents(credit && cents !== 0 ? -cents : cents));
}

export async function renderBillingPdf(d: BillingDocument): Promise<Buffer> {
  const credit = d.kind === "credit_note";
  const title = credit ? "Credit note" : "Invoice";
  const doc = new PDFDocument({
    size: "LETTER",
    margins: { top: TOP, bottom: 40, left: LEFT, right: 612 - RIGHT },
    bufferPages: true,
    info: {
      Title: clean(`${title} ${d.number ?? "preview"} - ${d.issuer.name}`),
      Author: clean(d.issuer.name),
      Subject: clean(`${title} for ${d.customer.name}`),
    },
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
    o: {
      width?: number;
      align?: "left" | "right" | "center";
      size?: number;
      bold?: boolean;
      color?: string;
    } = {},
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
  const heightOf = (value: string, width: number, size = 8.5, bold = false) =>
    doc
      .font(bold ? "Helvetica-Bold" : "Helvetica")
      .fontSize(size)
      .heightOfString(clean(value), { width });

  // ---------------------------------------------------------------- Header
  let leftY = TOP;
  if (d.logo) {
    try {
      doc.image(d.logo, LEFT, TOP, { fit: [180, 56] });
      leftY = TOP + 64;
    } catch {
      leftY = TOP;
    }
  }
  if (leftY === TOP) {
    leftY = text(d.issuer.secondName || d.issuer.name, LEFT, TOP, { width: 260, size: 15, bold: true }) + 10;
  }
  leftY = text(d.issuer.name, LEFT, leftY, { width: 260, bold: true });
  if (d.issuer.secondName && d.issuer.secondName !== d.issuer.name) {
    leftY = text(`Operating as ${d.issuer.secondName}`, LEFT, leftY, { width: 260, color: MUTED });
  }
  for (const line of d.issuer.addressLines) leftY = text(line, LEFT, leftY, { width: 260 });
  if (d.issuer.gstNumber) {
    leftY = text(`GST/HST registration no. ${d.issuer.gstNumber}`, LEFT, leftY + 2, {
      width: 260,
      bold: true,
    });
  }

  const RX = 330;
  const RW = RIGHT - RX;
  let rightY = text(title.toUpperCase(), RX, TOP, { width: RW, align: "right", size: 20, bold: true });
  rightY += 6;
  const facts: Array<[string, string]> = [];
  facts.push([
    credit ? "Credit note no." : "Invoice no.",
    d.preview ? "Assigned when issued" : (d.number ?? ""),
  ]);
  facts.push([credit ? "Credit note date" : "Invoice date", formatDate(d.date)]);
  if (!credit && d.dueDate) facts.push(["Due date", formatDate(d.dueDate)]);
  if (!credit && d.termsDays !== null && d.termsDays !== undefined) {
    facts.push(["Terms", d.termsDays === 0 ? "Due on receipt" : `Net ${d.termsDays} days`]);
  }
  if (credit && d.original) {
    facts.push(["Original invoice", d.original.number]);
    facts.push(["Original invoice date", formatDate(d.original.date)]);
  }
  facts.push(["Currency", "CAD"]);
  for (const [k, v] of facts) {
    text(k, RX, rightY, { width: 110, color: MUTED });
    rightY = Math.max(
      rightY + 12,
      text(v, RX + 110, rightY, { width: RW - 110, align: "right", bold: true }),
    );
  }

  let y = Math.max(leftY, rightY) + 18;
  doc
    .moveTo(LEFT, y - 8)
    .lineTo(RIGHT, y - 8)
    .lineWidth(0.6)
    .strokeColor(RULE)
    .stroke();

  // ---------------------------------------------------------------- Bill to and references
  text(credit ? "CREDITED TO" : "BILL TO", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  let billY = text(d.customer.name, LEFT, y + 11, { width: 260, bold: true, size: 10 });
  for (const line of d.customer.addressLines) billY = text(line, LEFT, billY, { width: 260 });

  let refY = y;
  const refs: Array<[string, string]> = [];
  if (d.customerReference) refs.push(["Your reference", d.customerReference]);
  if (d.replaces) {
    refs.push([
      "Replaces invoice",
      `${d.replaces.number} dated ${formatDate(d.replaces.date)}${d.replaces.creditNote ? `, cancelled by credit note ${d.replaces.creditNote}` : ""}`,
    ]);
  }
  if (credit && d.reason) refs.push(["Reason for credit", d.reason]);
  for (const [k, v] of refs) {
    text(k.toUpperCase(), RX, refY, { size: 7.5, bold: true, color: MUTED });
    refY = text(v, RX, refY + 11, { width: RW }) + 6;
  }
  y = Math.max(billY, refY) + 16;

  if (credit) {
    y = text(
      "This credit note cancels the invoice above in full. The amounts below reduce what you owe, including the GST/HST.",
      LEFT,
      y,
      { width: WIDTH, color: MUTED },
    );
    y += 10;
  }

  // ---------------------------------------------------------------- Lines
  const drawHeader = (top: number) => {
    doc.rect(LEFT, top, WIDTH, 18).fill(SHADE);
    let x = LEFT;
    for (const c of COLUMNS) {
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
  y = drawHeader(y);
  for (const line of d.lines) {
    const cells: Record<(typeof COLUMNS)[number]["key"], string> = {
      date: formatDate(line.serviceDate),
      ticket: line.ticket,
      truck: line.truck,
      description: line.description,
      qty: formatQuantity(line.quantity, line.unit),
      rate: line.unitPrice ? formatPrice(line.unitPrice) : "-",
      tax: line.taxMark,
      amount: money(line.net, credit),
    };
    const h = Math.max(...COLUMNS.map((c) => heightOf(cells[c.key], c.width - 8))) + 8;
    if (y + h > BOTTOM) {
      doc.addPage();
      y = drawHeader(TOP);
    }
    let x = LEFT;
    for (const c of COLUMNS) {
      text(cells[c.key], x + 4, y + 3, { width: c.width - 8, align: c.align, size: 8.5 });
      x += c.width;
    }
    y += h;
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.4).strokeColor(RULE).stroke();
  }

  // ---------------------------------------------------------------- Totals
  const totalRows: Array<{ label: string; value: string; bold?: boolean; big?: boolean }> = [];
  for (const g of d.taxGroups) {
    totalRows.push({
      label: `${credit ? "Credited sales" : "Sales"}: ${g.label} (${g.mark})`,
      value: money(g.base, credit),
    });
  }
  totalRows.push({
    label: credit ? "Net adjustment" : "Subtotal before tax",
    value: money(d.totals.net, credit),
    bold: true,
  });
  for (const g of d.taxGroups.filter((t) => t.tax !== 0 || t.mark === "H")) {
    totalRows.push({
      label: `${credit ? "Tax adjustment" : "Tax"}: ${g.label}`,
      value: money(g.tax, credit),
    });
  }
  totalRows.push({
    label: credit ? "Total credit (CAD)" : "Total due (CAD)",
    value: money(d.totals.gross, credit),
    bold: true,
    big: true,
  });
  const blockHeight = totalRows.length * 26 + 30;
  if (y + 14 + blockHeight > BOTTOM) {
    doc.addPage();
    y = TOP;
  } else {
    y += 14;
  }
  let ty = y;
  for (const r of totalRows) {
    if (r.big) {
      doc.moveTo(RX, ty).lineTo(RIGHT, ty).lineWidth(0.8).strokeColor(INK).stroke();
      ty += 5;
    }
    // A long label (for example a credited tax group) may wrap: the next row
    // starts below whichever of the label or the amount ends lower.
    const valueWidth = 84;
    const labelBottom = text(r.label, RX, ty, {
      width: RW - valueWidth - 4,
      bold: r.bold,
      size: r.big ? 10.5 : 9,
    });
    const valueBottom = text(r.value, RX + RW - valueWidth, ty, {
      width: valueWidth,
      align: "right",
      bold: r.bold,
      size: r.big ? 10.5 : 9,
    });
    ty = Math.max(ty + (r.big ? 16 : 14), labelBottom + 3, valueBottom + 3);
  }

  // Left of the totals: tax code key, payment terms and notes.
  let ny = y;
  const marks = d.taxGroups.map((g) => `${g.mark} = ${g.label}`).join("    ");
  if (marks) ny = text(`Tax codes: ${marks}`, LEFT, ny, { width: 260, size: 8, color: MUTED }) + 6;
  if (!credit && d.dueDate) {
    ny =
      text(
        `Please pay ${formatCents(d.totals.gross)} by ${formatDate(d.dueDate)}. Quote the invoice number with your payment.`,
        LEFT,
        ny,
        { width: 260, size: 8.5 },
      ) + 6;
  }
  for (const note of d.notes ?? []) {
    if (note.trim()) ny = text(note, LEFT, ny, { width: 260, size: 8.5, color: MUTED }) + 4;
  }

  // ---------------------------------------------------------------- Page furniture
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    if (d.preview) {
      doc.rect(LEFT, 14, WIDTH, 22).fill(ALERT_BG);
      text(
        "PREVIEW - NOT ISSUED. The number is assigned and the amounts are frozen when it is issued.",
        LEFT + 8,
        21,
        {
          width: WIDTH - 16,
          size: 8.5,
          bold: true,
          color: ALERT_INK,
        },
      );
    }
    doc
      .moveTo(LEFT, 792 - 46)
      .lineTo(RIGHT, 792 - 46)
      .lineWidth(0.4)
      .strokeColor(RULE)
      .stroke();
    const label = `${d.issuer.name} - ${title} ${d.preview ? "preview" : (d.number ?? "")}`;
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
}

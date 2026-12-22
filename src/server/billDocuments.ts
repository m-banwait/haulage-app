import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import type { DocParty } from "./documents";
import { kit, LAYOUT } from "./receiptDocuments";

/**
 * B03: the pay statement for an approved driver or broker bill. It shows only the payee's own
 * agreed terms (quantity, their rate, their amount and purchase GST/HST): never customer rates,
 * customer receipts or margins.
 */

export interface BillDocument {
  number: string;
  kind: "driver" | "broker";
  periodStart: string;
  periodEnd: string;
  approvedOn: string;
  dueDate: string;
  issuer: DocParty;
  payee: DocParty;
  lines: Array<{
    date: string;
    ticket: string;
    workslip: string;
    truck: string;
    job: string | null;
    quantity: string;
    rate: string | null;
    net: number;
    taxCode: string;
    tax: number;
    gross: number;
  }>;
  logo?: Buffer | null;
}

const TAX_NAME: Record<string, string> = {
  "HST-ON": "HST",
  "ZR-FREIGHT": "Zero-rated",
  "NOT-REGISTERED": "No GST/HST",
};

function rateText(rate: string | null, quantity: string): string {
  if (rate === null) return "Set amount";
  const n = Number(rate);
  const money = `$${n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
  const unit = quantity.split(" ")[1];
  return unit ? `${money} / ${unit}` : `${money} per ticket`;
}

export async function renderBillPdf(d: BillDocument): Promise<Buffer> {
  const { LEFT, WIDTH, MUTED } = LAYOUT;
  const what = d.kind === "driver" ? "Driver" : "Broker";
  const k = kit({
    Title: `${what} bill ${d.number} - ${d.payee.name}`,
    Author: d.issuer.name,
    Subject: `Pay statement for ${d.payee.name}`,
  });
  let y = k.header(d.issuer, d.logo, "Pay statement", [
    [`${what} bill no.`, d.number],
    ["Pay period", `${formatDate(d.periodStart)} - ${formatDate(d.periodEnd)}`],
    ["Approved", formatDate(d.approvedOn)],
    ["Payment due", formatDate(d.dueDate)],
    ["Currency", "CAD"],
  ]);
  y = k.party("PAY TO", d.payee, y);
  if (d.payee.gstNumber) {
    y = k.text(`GST/HST registration no. ${d.payee.gstNumber}`, LEFT, y + 2, { width: 260, bold: true });
  }
  y += 16;
  k.text("TICKETS", LEFT, y, { size: 7.5, bold: true, color: MUTED });
  y += 12;
  y = k.table(
    [
      { label: "Work date", width: 62, align: "left" },
      { label: "Ticket", width: 74, align: "left" },
      { label: "Workslip", width: 58, align: "left" },
      { label: "Truck", width: 44, align: "left" },
      { label: "Quantity", width: 58, align: "right" },
      { label: "Rate", width: 66, align: "right" },
      { label: "Amount", width: 54, align: "right" },
      { label: "GST/HST", width: 46, align: "right" },
      { label: "Total", width: WIDTH - 462, align: "right" },
    ],
    d.lines.map((l) => [
      formatDate(l.date),
      l.job ? `${l.ticket}\n${l.job}` : l.ticket,
      l.workslip,
      l.truck,
      l.quantity,
      rateText(l.rate, l.quantity),
      formatCents(l.net),
      l.tax ? formatCents(l.tax) : (TAX_NAME[l.taxCode] ?? "-"),
      formatCents(l.gross),
    ]),
    y,
  );
  const net = d.lines.reduce((a, l) => a + l.net, 0);
  const tax = d.lines.reduce((a, l) => a + l.tax, 0);
  const codes = [...new Set(d.lines.map((l) => l.taxCode))];
  const taxLabel =
    codes.length === 1 && codes[0] !== "HST-ON" ? `GST/HST (${TAX_NAME[codes[0]!] ?? codes[0]})` : "GST/HST";
  k.totals(
    [
      { label: "Amount before tax", value: formatCents(net) },
      { label: taxLabel, value: formatCents(tax) },
      { label: "Total to pay (CAD)", value: formatCents(net + tax), bold: true, big: true },
    ],
    y + 14,
  );
  k.text(
    `This statement lists the tickets on this bill at your agreed rates. ${
      codes.includes("HST-ON")
        ? "GST/HST is shown because your registration is on file."
        : "No GST/HST is added; tell us if your registration changes."
    } Payment is made outside this system.`,
    LEFT,
    y + 14,
    { width: 260, size: 8.5, color: MUTED },
  );
  return k.footer(`${d.issuer.name} - ${what} bill ${d.number} for ${d.payee.name}`);
}

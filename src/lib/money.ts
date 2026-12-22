import Decimal from "decimal.js";

/**
 * Money in integer cents (CAD). Rates and quantities stay exact decimals; nothing here uses
 * binary floating point for a posted amount.
 *
 * Pilot rounding rule (workplan section 3): round each line's net to the cent, then calculate
 * and round its tax, then add the lines. Half a cent rounds up.
 */

const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export interface LineAmounts {
  net: number;
  tax: number;
  gross: number;
}

/** Converts a database bigint (returned as text) or number to cents. */
export function centsOf(v: string | number | null | undefined): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`Invalid cents value: ${String(v)}`);
  return n;
}

function toCents(d: Decimal): number {
  return d.times(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

/**
 * One invoice line. Tax-exclusive (the default): net = quantity × price, tax = net × rate.
 * Tax-inclusive price: gross = quantity × price; net = gross ÷ (1 + rate); tax = gross − net,
 * so the line still adds up exactly to the agreed charge.
 */
export function lineAmounts(
  quantity: string,
  unitPrice: string,
  taxRate: string,
  taxInclusive = false,
): LineAmounts {
  const amount = new Money(quantity).times(new Money(unitPrice));
  const rate = new Money(taxRate);
  if (taxInclusive) {
    const gross = toCents(amount);
    const net = toCents(new Money(gross).dividedBy(100).dividedBy(rate.plus(1)));
    return { net, tax: gross - net, gross };
  }
  const net = toCents(amount);
  const tax = toCents(new Money(net).dividedBy(100).times(rate));
  return { net, tax, gross: net + tax };
}

export function sumAmounts(lines: LineAmounts[]): LineAmounts {
  return lines.reduce((t, l) => ({ net: t.net + l.net, tax: t.tax + l.tax, gross: t.gross + l.gross }), {
    net: 0,
    tax: 0,
    gross: 0,
  });
}

const FORMAT = new Intl.NumberFormat("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "$1,130.00"; negative amounts as "−$12.00". */
export function formatCents(cents: number | string | null | undefined): string {
  const c = centsOf(cents);
  const text = `$${FORMAT.format(Math.abs(c) / 100)}`;
  return c < 0 ? `−${text}` : text;
}

/** A unit price with 2 decimals, or up to 4 when needed: "$14.50", "$13.1525". */
export function formatPrice(price: string | null | undefined): string {
  if (price === null || price === undefined || price === "") return "—";
  const d = new Money(price);
  const fixed = d.decimalPlaces() <= 2 ? d.toFixed(2) : d.toFixed(4).replace(/0{1,2}$/, "");
  const [whole, frac] = fixed.split(".");
  return `$${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

/** "13%" or "0%". */
export function formatTaxRate(rate: string | number): string {
  return `${new Money(rate).times(100).toDecimalPlaces(3).toString()}%`;
}

const MONEY_INPUT_RE = /^\d{1,10}(\.\d{0,2})?$/;

/**
 * A typed amount ("1,234.50", "$96", "0.5") as integer cents, using text arithmetic only, so the
 * screen and the server read every amount the same way. Empty → null; not an amount → "invalid".
 * Negative amounts and more than two decimals are invalid.
 */
export function parseMoneyInput(input: unknown): number | null | "invalid" {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") input = String(input);
  if (typeof input !== "string") return "invalid";
  const s = input.trim().replace(/^\$/, "").replace(/[,\s]/g, "");
  if (s === "") return null;
  if (!MONEY_INPUT_RE.test(s)) return "invalid";
  const [whole, frac = ""] = s.split(".");
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : "invalid";
}

/** Cents as a plain amount for an input box: 56500 → "565.00". */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const c = Math.abs(cents);
  return `${sign}${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
}

/** The tax inside a tax-included amount: $113.00 at 13% → $13.00 (the rest is the base). */
export function includedTax(grossCents: number, taxRate: string): number {
  const base = toCents(new Money(grossCents).dividedBy(100).dividedBy(new Money(taxRate).plus(1)));
  return grossCents - base;
}

/** part × numerator ÷ total, rounded half up to a whole cent (exact for large amounts). */
export function proportionOf(part: number, numerator: number, total: number): number {
  if (total === 0) return 0;
  return new Money(part)
    .times(numerator)
    .dividedBy(total)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

import Decimal from "decimal.js";

/**
 * Quantities use exact decimals (never binary floating point for stored values).
 * Billing bases: hours (time), weight with an explicit unit, and load count.
 */
export type BillingBasis = "hour" | "weight" | "load";
export type UnitKind = "time" | "weight" | "count";
export type NormalizedUnit = "h" | "t" | "load";

export const BASIS_LABEL: Record<BillingBasis, string> = {
  hour: "Hours",
  weight: "Weight",
  load: "Loads",
};

export const BASIS_UNIT_KIND: Record<BillingBasis, UnitKind> = {
  hour: "time",
  weight: "weight",
  load: "count",
};

export const KIND_NORMALIZED: Record<UnitKind, NormalizedUnit> = {
  time: "h",
  weight: "t",
  count: "load",
};

const QTY_RE = /^\d{1,9}(\.\d{1,4})?$/;

/** Parses a written quantity such as "22.5". Returns a normalised decimal string or an error. */
export function parseQuantity(
  input: string | null | undefined,
): { ok: true; value: string } | { ok: false; message: string } {
  const raw = (input ?? "").trim().replace(/,/g, "");
  if (raw === "") return { ok: false, message: "Enter the quantity." };
  if (!QTY_RE.test(raw)) {
    return { ok: false, message: "Enter a number with up to 4 decimal places, for example 22.5." };
  }
  const d = new Decimal(raw);
  if (d.lte(0)) return { ok: false, message: "The quantity must be more than zero." };
  return { ok: true, value: d.toFixed() };
}

/** Converts a quantity to the base unit (hours, metric tonnes or loads), 6 decimal places. */
export function normalizeQuantity(quantity: string, toBase: string): string {
  return new Decimal(quantity).times(new Decimal(toBase)).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed();
}

/** True when written hours differ from elapsed hours (after breaks) by more than 3 minutes. */
export function hoursMismatch(writtenHours: string, elapsedHours: number): boolean {
  return new Decimal(writtenHours).minus(new Decimal(elapsedHours)).abs().gt(new Decimal("0.05"));
}

export function formatQuantity(value: string | number | null | undefined, unit?: string | null): string {
  if (value === null || value === undefined || value === "") return "—";
  const d = new Decimal(value);
  const text = d.decimalPlaces() <= 1 ? d.toFixed(1) : d.toFixed(Math.min(d.decimalPlaces(), 3));
  return unit ? `${text} ${unit}` : text;
}

export function sumDecimals(values: Array<string | null | undefined>): string {
  return values.reduce((acc, v) => (v ? acc.plus(new Decimal(v)) : acc), new Decimal(0)).toFixed();
}

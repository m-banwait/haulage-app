/**
 * T06 · The regular-method GST/HST return worksheet (CRA lines 101 to 115), from exact cents.
 * Line 101 is reported in whole dollars; every other line keeps its cents. Nothing here files a
 * return: it prepares the numbers a person copies into the CRA's filing service.
 */

export const OUTSIDE_KINDS = [
  "other_sales",
  "other_itc",
  "prior_itc",
  "addition",
  "bad_debt_recovery",
  "deduction",
  "bad_debt",
  "instalment",
  "rebate",
  "line_205",
  "line_405",
] as const;
export type OutsideKind = (typeof OUTSIDE_KINDS)[number];

export interface OutsideKindInfo {
  label: string;
  /** The CRA line the amount goes on. */
  line: string;
  help: string;
  /** Whether the amount before tax is asked for (it is reported on line 101 for other sales). */
  base: "required" | "optional" | "none";
}

export const OUTSIDE_KIND: Record<OutsideKind, OutsideKindInfo> = {
  other_sales: {
    label: "Other sales and revenue",
    line: "101 and 103",
    help: "Revenue not invoiced in this app, with the GST/HST charged on it ($0 if zero-rated or exempt).",
    base: "required",
  },
  other_itc: {
    label: "Other input tax credits",
    line: "106",
    help: "GST/HST paid on purchases not recorded in this app (fuel, repairs, rent).",
    base: "optional",
  },
  prior_itc: {
    label: "Input tax credits from an earlier period",
    line: "106",
    help: "A credit from an earlier period that was not claimed then, still within the time limit.",
    base: "none",
  },
  addition: {
    label: "Other adjustment to add",
    line: "104",
    help: "An amount your accountant says to add to net tax.",
    base: "none",
  },
  bad_debt_recovery: {
    label: "Bad debt recovered",
    line: "104",
    help: "The tax part of money later recovered on a debt written off before.",
    base: "none",
  },
  deduction: {
    label: "Other adjustment to deduct",
    line: "107",
    help: "An amount your accountant says to deduct from net tax.",
    base: "none",
  },
  bad_debt: {
    label: "Bad debt written off",
    line: "107",
    help: "The tax part of an unpaid invoice written off as a bad debt. An unpaid balance alone is not enough.",
    base: "none",
  },
  instalment: {
    label: "Instalment paid",
    line: "110",
    help: "GST/HST instalments paid for this period.",
    base: "none",
  },
  rebate: {
    label: "Rebate claimed",
    line: "111",
    help: "A rebate claimed on this return with its own form.",
    base: "none",
  },
  line_205: {
    label: "GST/HST due on taxable real property",
    line: "205",
    help: "Tax you self-assess on buying taxable real property.",
    base: "none",
  },
  line_405: {
    label: "Other GST/HST to self-assess",
    line: "405",
    help: "Other tax you must self-assess, for example on imported services.",
    base: "none",
  },
};

export type OutsideTotals = Record<OutsideKind, { base: number; tax: number; count: number }>;

export function emptyOutside(): OutsideTotals {
  return Object.fromEntries(OUTSIDE_KINDS.map((k) => [k, { base: 0, tax: 0, count: 0 }])) as OutsideTotals;
}

export interface ReturnInputs {
  /** Sales tax events in the period: amounts before tax and the GST/HST on them. */
  salesBase: number;
  salesTax: number;
  /** Input tax credits claimed (less reductions) through supplier documents in the period. */
  itc: number;
  outside: OutsideTotals;
}

export const LINE_KEYS = [
  "101",
  "103",
  "104",
  "105",
  "106",
  "107",
  "108",
  "109",
  "110",
  "111",
  "112",
  "113A",
  "205",
  "405",
  "113B",
  "113C",
  "114",
  "115",
] as const;
export type LineKey = (typeof LINE_KEYS)[number];

export type ReturnLines = Record<LineKey, number> & {
  /** Line 101 rounded to the nearest dollar, as reported. */
  "101_dollars": number;
};

export const LINE_LABEL: Record<LineKey, string> = {
  "101": "Sales and other revenue",
  "103": "GST/HST collected or collectible",
  "104": "Adjustments to be added to net tax",
  "105": "Total GST/HST and adjustments (103 + 104)",
  "106": "Input tax credits (ITCs)",
  "107": "Adjustments to be deducted",
  "108": "Total ITCs and adjustments (106 + 107)",
  "109": "Net tax (105 − 108)",
  "110": "Instalments and net tax already paid",
  "111": "Rebates",
  "112": "Total other credits (110 + 111)",
  "113A": "Balance (109 − 112)",
  "205": "GST/HST due on acquisition of taxable real property",
  "405": "Other GST/HST to be self-assessed",
  "113B": "Total other debits (205 + 405)",
  "113C": "Balance (113A + 113B)",
  "114": "Refund claimed",
  "115": "Payment enclosed",
};

/** Rounds cents to whole dollars, half away from zero (CRA: nearest dollar). */
export function roundToDollars(cents: number): number {
  const sign = cents < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(cents) / 100);
}

export function computeLines(i: ReturnInputs): ReturnLines {
  const o = i.outside;
  const l101 = i.salesBase + o.other_sales.base;
  const l103 = i.salesTax + o.other_sales.tax;
  const l104 = o.addition.tax + o.bad_debt_recovery.tax;
  const l105 = l103 + l104;
  const l106 = i.itc + o.other_itc.tax + o.prior_itc.tax;
  const l107 = o.deduction.tax + o.bad_debt.tax;
  const l108 = l106 + l107;
  const l109 = l105 - l108;
  const l110 = o.instalment.tax;
  const l111 = o.rebate.tax;
  const l112 = l110 + l111;
  const l113a = l109 - l112;
  const l205 = o.line_205.tax;
  const l405 = o.line_405.tax;
  const l113b = l205 + l405;
  const l113c = l113a + l113b;
  return {
    "101": l101,
    "101_dollars": roundToDollars(l101),
    "103": l103,
    "104": l104,
    "105": l105,
    "106": l106,
    "107": l107,
    "108": l108,
    "109": l109,
    "110": l110,
    "111": l111,
    "112": l112,
    "113A": l113a,
    "205": l205,
    "405": l405,
    "113B": l113b,
    "113C": l113c,
    "114": l113c < 0 ? -l113c : 0,
    "115": l113c > 0 ? l113c : 0,
  };
}

/** True when every line is zero: a nil return still has to be filed. */
export function isNil(lines: ReturnLines): boolean {
  return LINE_KEYS.every((k) => lines[k] === 0);
}

/** "inv 0042 " and "INV0042" are the same reference. */
export function referenceKey(reference: string): string {
  return reference.toUpperCase().replace(/\s+/g, "");
}

/** The last day records for a period must be kept: N years after the fiscal year it falls in. */
export function keepUntil(
  periodEnd: string,
  fyEndMonth: number | null,
  fyEndDay: number | null,
  years: number,
) {
  const y = Number(periodEnd.slice(0, 4));
  const m = fyEndMonth ?? 12;
  const d = fyEndDay ?? 31;
  const dim = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const fyEnd = (yy: number) =>
    `${yy}-${String(m).padStart(2, "0")}-${String(Math.min(d, dim(yy, m))).padStart(2, "0")}`;
  const end = fyEnd(y) >= periodEnd ? fyEnd(y) : fyEnd(y + 1);
  const ey = Number(end.slice(0, 4)) + years;
  return `${ey}-${String(m).padStart(2, "0")}-${String(Math.min(d, dim(ey, m))).padStart(2, "0")}`;
}

import { addDays, addMonths, compareDates, daysInMonth, isLastDayOfMonth } from "./dates";

/**
 * GST/HST reporting calendar (T01). Pure functions, unit tested.
 *
 * CRA "Reporting requirements and deadlines" (page modified 2026-05-13, checked 2026-12-21):
 * - Monthly and quarterly filers: return and payment due 1 month after the end of the period
 *   (e.g. July 31 → August 31; March 31 → April 30).
 * - Annual filers: return and final payment due 3 months after fiscal year-end, except
 *   individuals with business income and a December 31 year-end: payment April 30, return June 15.
 * - A return or payment received on the next business day after a weekend/holiday is on time;
 *   the stored dates are the calendar deadlines.
 */
export type Frequency = "monthly" | "quarterly" | "annual";
export type FilerType = "corporation" | "individual";

export interface PeriodPlan {
  start_date: string;
  end_date: string;
  frequency: Frequency;
  filing_due_date: string;
  payment_due_date: string;
}

export function dueDates(
  endDate: string,
  frequency: Frequency,
  filerType: FilerType,
): { filing: string; payment: string } {
  if (frequency !== "annual") {
    const d = addMonths(endDate, 1);
    return { filing: d, payment: d };
  }
  if (filerType === "individual" && endDate.endsWith("-12-31")) {
    const y = Number(endDate.slice(0, 4)) + 1;
    return { filing: `${y}-06-15`, payment: `${y}-04-30` };
  }
  const d = addMonths(endDate, 3);
  return { filing: d, payment: d };
}

/** The fiscal year-end date that falls in a calendar year. */
export function fiscalYearEnd(year: number, month: number, day: number): string {
  const d = Math.min(day, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Reporting periods for one fiscal year ending on `fyEnd`. Monthly and quarterly periods are
 * fiscal months/quarters; automatic generation needs a month-end fiscal year-end.
 */
export function planFiscalYear(fyEnd: string, frequency: Frequency, filerType: FilerType): PeriodPlan[] {
  if (!isLastDayOfMonth(fyEnd)) {
    throw new Error("Automatic periods need a fiscal year that ends on the last day of a month.");
  }
  const fyStart = addDays(addMonths(fyEnd, -12), 1);
  const months = frequency === "monthly" ? 1 : frequency === "quarterly" ? 3 : 12;
  const periods: PeriodPlan[] = [];
  let start = fyStart;
  while (compareDates(start, fyEnd) <= 0) {
    const end = addDays(addMonths(start, months), -1);
    const { filing, payment } = dueDates(end, frequency, filerType);
    periods.push({
      start_date: start,
      end_date: end,
      frequency,
      filing_due_date: filing,
      payment_due_date: payment,
    });
    start = addDays(end, 1);
  }
  return periods;
}

/** Gaps between consecutive periods (sorted by start). Overlaps are prevented by the database. */
export function findGaps(
  periods: Array<{ start_date: string; end_date: string }>,
): Array<{ from: string; to: string }> {
  const sorted = [...periods].sort((a, b) => compareDates(a.start_date, b.start_date));
  const gaps: Array<{ from: string; to: string }> = [];
  for (let i = 1; i < sorted.length; i++) {
    const expected = addDays(sorted[i - 1]!.end_date, 1);
    if (compareDates(sorted[i]!.start_date, expected) > 0) {
      gaps.push({ from: expected, to: addDays(sorted[i]!.start_date, -1) });
    }
  }
  return gaps;
}

const GST_RE = /^[0-9]{9}RT[0-9]{4}$/;

export function normalizeGstNumber(v: string | null | undefined): string | null {
  const t = (v ?? "").replace(/[\s-]+/g, "").toUpperCase();
  return t === "" ? null : t;
}

export function isGstNumber(v: string | null | undefined): boolean {
  return !!v && GST_RE.test(v);
}

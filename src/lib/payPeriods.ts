import { addDays, daysBetween, daysInMonth } from "./dates";

/**
 * Pay periods for driver and broker bills (Settings → Bills). Eligible tickets join the open draft
 * for their payee and the pay period of the day they became eligible.
 */
export type PayPeriodKind = "weekly" | "biweekly" | "semimonthly" | "monthly";

export const PAY_PERIOD_LABEL: Record<PayPeriodKind, string> = {
  weekly: "Weekly",
  biweekly: "Every two weeks",
  semimonthly: "Twice a month (1st–15th, 16th–end)",
  monthly: "Monthly",
};

export interface PayPeriod {
  start: string;
  end: string;
}

/** The pay period containing `date`. Weekly and two-week periods repeat from `anchor`. */
export function payPeriodFor(date: string, kind: PayPeriodKind, anchor: string): PayPeriod {
  if (kind === "weekly" || kind === "biweekly") {
    const length = kind === "weekly" ? 7 : 14;
    const offset = ((daysBetween(anchor, date) % length) + length) % length;
    const start = addDays(date, -offset);
    return { start, end: addDays(start, length - 1) };
  }
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const month = `${y}-${String(m).padStart(2, "0")}`;
  const last = `${month}-${String(daysInMonth(y, m)).padStart(2, "0")}`;
  if (kind === "semimonthly") {
    return d <= 15 ? { start: `${month}-01`, end: `${month}-15` } : { start: `${month}-16`, end: last };
  }
  return { start: `${month}-01`, end: last };
}

/** Days of credit from a payee's written terms ("Net 15", "net 30 from statement"), else the default. */
export function termsDays(text: string | null | undefined, fallback: number): number {
  const m = /\bnet\s*(\d{1,3})\b/i.exec(text ?? "");
  if (!m) return fallback;
  const n = Number(m[1]);
  return n <= 365 ? n : fallback;
}

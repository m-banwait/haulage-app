/**
 * Calendar-date helpers. Business dates are plain 'YYYY-MM-DD' strings in the company's time zone
 * (America/Toronto by default). No date is ever shifted by the server's time zone.
 */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export function isIsoDate(value: string | null | undefined): value is string {
  if (!value) return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function isTime(value: string | null | undefined): value is string {
  return !!value && TIME_RE.test(value);
}

function parts(date: string): [number, number, number] {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`Invalid date: ${date}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function fromUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = parts(date);
  return fromUtc(new Date(Date.UTC(y, m - 1, d + days)));
}

export function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function isLastDayOfMonth(date: string): boolean {
  const [y, m, d] = parts(date);
  return d === daysInMonth(y, m);
}

/** Adds calendar months. Month-end dates stay at month-end; other days are clamped. */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = parts(date);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const dim = daysInMonth(ny, nm);
  const nd = isLastDayOfMonth(date) ? dim : Math.min(d, dim);
  return `${ny}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

/** Whole calendar days from a to b (negative when b is earlier). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = parts(a);
  const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

export function compareDates(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Today's calendar date in a time zone. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Offset (minutes) of a time zone from UTC at an instant. */
function zoneOffsetMinutes(timeZone: string, instant: Date): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(fmt.formatToParts(instant).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return Math.round((asUtc - instant.getTime()) / 60000);
}

/** Converts a local wall-clock date and time in a time zone to an instant. */
export function zonedToInstant(date: string, time: string, timeZone: string): Date {
  const [y, m, d] = parts(date);
  const t = TIME_RE.exec(time);
  if (!t) throw new Error(`Invalid time: ${time}`);
  const guess = Date.UTC(y, m - 1, d, Number(t[1]), Number(t[2]), Number(t[3] ?? 0));
  let offset = zoneOffsetMinutes(timeZone, new Date(guess));
  let instant = guess - offset * 60000;
  const offset2 = zoneOffsetMinutes(timeZone, new Date(instant));
  if (offset2 !== offset) {
    offset = offset2;
    instant = guess - offset * 60000;
  }
  return new Date(instant);
}

/** Local calendar date and HH:MM of an instant in a time zone. */
export function instantToZoned(instant: Date, timeZone: string): { date: string; time: string } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p = Object.fromEntries(fmt.formatToParts(instant).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export interface TimedWork {
  serviceDate: string;
  startTime: string;
  endDate?: string | null;
  endTime: string;
  breakMinutes?: number | null;
}

export type ElapsedResult = { ok: true; hours: number } | { ok: false; field: string; message: string };

/**
 * Elapsed paid hours for timed work: end − start − breaks, using real instants in the company's
 * time zone (so daylight-saving nights are correct). Crossing midnight needs an explicit end date.
 */
export function elapsedHours(work: TimedWork, timeZone: string): ElapsedResult {
  const endDate = work.endDate || work.serviceDate;
  if (compareDates(endDate, work.serviceDate) < 0) {
    return { ok: false, field: "end_date", message: "The end date cannot be before the service date." };
  }
  if (!work.endDate && work.endTime <= work.startTime) {
    return {
      ok: false,
      field: "end_date",
      message: "This shift ends after midnight. Enter the end date so the hours are not guessed.",
    };
  }
  const start = zonedToInstant(work.serviceDate, work.startTime, timeZone);
  const end = zonedToInstant(endDate, work.endTime, timeZone);
  const minutes = (end.getTime() - start.getTime()) / 60000 - (work.breakMinutes ?? 0);
  if (minutes <= 0) {
    return { ok: false, field: "end_time", message: "The end must be after the start (after breaks)." };
  }
  if (minutes > 24 * 60) {
    return { ok: false, field: "end_date", message: "A single ticket cannot be longer than 24 hours." };
  }
  return { ok: true, hours: Math.round((minutes / 60) * 100) / 100 };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDate(date: string | null | undefined): string {
  if (!date) return "—";
  const [y, m, d] = parts(date);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

export function formatShortDate(date: string | null | undefined): string {
  if (!date) return "—";
  const [, m, d] = parts(date);
  return `${MONTHS[m - 1]} ${d}`;
}

export function formatMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const names = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  return `${names[(m ?? 1) - 1]} ${y}`;
}

export function formatDateTime(value: Date | string | null | undefined, timeZone: string): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  const z = instantToZoned(d, timeZone);
  return `${formatDate(z.date)} ${z.time}`;
}

export function monthRange(month: string): { start: string; end: string } {
  const start = `${month}-01`;
  const [y, m] = month.split("-").map(Number);
  const end = `${month}-${String(daysInMonth(y!, m!)).padStart(2, "0")}`;
  return { start, end };
}

import { describe, expect, it } from "vitest";
import {
  formatQuantity,
  hoursMismatch,
  normalizeQuantity,
  parseQuantity,
  sumDecimals,
} from "@/lib/quantities";
import { dueDates, findGaps, isGstNumber, normalizeGstNumber, planFiscalYear } from "@/lib/taxCalendar";
import { permissionsFor } from "@/server/permissions";

describe("quantities", () => {
  it("accepts positive decimals and rejects everything else", () => {
    expect(parseQuantity("22.5")).toEqual({ ok: true, value: "22.5" });
    expect(parseQuantity("1,250")).toEqual({ ok: true, value: "1250" });
    expect(parseQuantity("0").ok).toBe(false);
    expect(parseQuantity("-3").ok).toBe(false);
    expect(parseQuantity("abc").ok).toBe(false);
    expect(parseQuantity("1.23456").ok).toBe(false);
    expect(parseQuantity("").ok).toBe(false);
  });
  it("converts short tons, kilograms and pounds to metric tonnes exactly", () => {
    expect(normalizeQuantity("10", "0.90718474")).toBe("9.071847");
    expect(normalizeQuantity("24100", "0.001")).toBe("24.1");
    expect(normalizeQuantity("2000", "0.00045359237")).toBe("0.907185");
  });
  it("flags hours that differ from elapsed time by more than 3 minutes", () => {
    expect(hoursMismatch("10", 10)).toBe(false);
    expect(hoursMismatch("10", 10.05)).toBe(false);
    expect(hoursMismatch("10", 9.9)).toBe(true);
  });
  it("sums without floating-point drift", () => {
    expect(sumDecimals(["0.1", "0.2", null, "0.3"])).toBe("0.6");
    expect(formatQuantity("12", "h")).toBe("12.0 h");
    expect(formatQuantity(null)).toBe("—");
  });
});

describe("GST/HST calendar", () => {
  it("puts monthly and quarterly returns one month after the period", () => {
    expect(dueDates("2026-07-31", "monthly", "corporation")).toEqual({
      filing: "2026-08-31",
      payment: "2026-08-31",
    });
    expect(dueDates("2026-03-31", "quarterly", "corporation")).toEqual({
      filing: "2026-04-30",
      payment: "2026-04-30",
    });
    expect(dueDates("2027-01-31", "monthly", "corporation")).toEqual({
      filing: "2027-02-28",
      payment: "2027-02-28",
    });
  });
  it("uses three months for annual corporations and Apr 30 / Jun 15 for individuals with a Dec 31 year-end", () => {
    expect(dueDates("2026-12-31", "annual", "corporation")).toEqual({
      filing: "2027-03-31",
      payment: "2027-03-31",
    });
    expect(dueDates("2026-12-31", "annual", "individual")).toEqual({
      filing: "2027-06-15",
      payment: "2027-04-30",
    });
    expect(dueDates("2026-06-30", "annual", "individual")).toEqual({
      filing: "2026-09-30",
      payment: "2026-09-30",
    });
  });
  it("plans a fiscal year with no gaps or overlaps", () => {
    const monthly = planFiscalYear("2026-12-31", "monthly", "corporation");
    expect(monthly).toHaveLength(12);
    expect(monthly[0]!.start_date).toBe("2026-01-01");
    expect(monthly[1]!.end_date).toBe("2026-02-28");
    expect(monthly[11]!.end_date).toBe("2026-12-31");
    expect(findGaps(monthly)).toEqual([]);
    const quarterly = planFiscalYear("2027-03-31", "quarterly", "corporation");
    expect(quarterly.map((p) => p.end_date)).toEqual([
      "2026-06-30",
      "2026-09-30",
      "2026-12-31",
      "2027-03-31",
    ]);
    expect(planFiscalYear("2026-12-31", "annual", "corporation")).toHaveLength(1);
    expect(() => planFiscalYear("2026-12-15", "monthly", "corporation")).toThrow();
  });
  it("finds gaps between periods", () => {
    expect(
      findGaps([
        { start_date: "2026-01-01", end_date: "2026-01-31" },
        { start_date: "2026-03-01", end_date: "2026-03-31" },
      ]),
    ).toEqual([{ from: "2026-02-01", to: "2026-02-28" }]);
  });
  it("normalises and checks GST/HST numbers", () => {
    expect(normalizeGstNumber(" 123456789 rt 0001 ")).toBe("123456789RT0001");
    expect(isGstNumber("123456789RT0001")).toBe(true);
    expect(isGstNumber("12345678RT0001")).toBe(false);
  });
});

describe("roles", () => {
  it("keeps rates away from clerks and reviewers", () => {
    expect(permissionsFor(["office_clerk"]).has("rates.view")).toBe(false);
    expect(permissionsFor(["reviewer"]).has("rates.view")).toBe(false);
    expect(permissionsFor(["finance"]).has("rates.view")).toBe(true);
    expect(permissionsFor(["administrator"]).has("rates.view")).toBe(true);
  });
  it("separates entry, review and finance", () => {
    expect(permissionsFor(["office_clerk"]).has("workslip.review")).toBe(false);
    expect(permissionsFor(["reviewer"]).has("workslip.review")).toBe(true);
    expect(permissionsFor(["finance"]).has("workslip.enter")).toBe(false);
    expect(permissionsFor(["office_clerk", "finance"]).has("rates.manage")).toBe(true);
    expect(permissionsFor(["not-a-role"]).size).toBe(0);
  });
});

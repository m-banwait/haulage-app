import { describe, expect, it } from "vitest";
import { claimDeadline, evaluateItc, evidenceTier, type EvidenceInput } from "@/lib/itcEvidence";
import { payPeriodFor, termsDays } from "@/lib/payPeriods";

describe("pay periods", () => {
  it("repeats weekly and two-week periods from the anchor, before and after it", () => {
    expect(payPeriodFor("2026-01-05", "weekly", "2026-01-05")).toEqual({
      start: "2026-01-05",
      end: "2026-01-11",
    });
    expect(payPeriodFor("2026-01-11", "weekly", "2026-01-05")).toEqual({
      start: "2026-01-05",
      end: "2026-01-11",
    });
    expect(payPeriodFor("2026-12-21", "weekly", "2026-01-05")).toEqual({
      start: "2026-12-21",
      end: "2026-12-27",
    });
    expect(payPeriodFor("2025-12-31", "weekly", "2026-01-05")).toEqual({
      start: "2025-12-29",
      end: "2026-01-04",
    });
    expect(payPeriodFor("2026-01-18", "biweekly", "2026-01-05")).toEqual({
      start: "2026-01-05",
      end: "2026-01-18",
    });
    expect(payPeriodFor("2026-01-19", "biweekly", "2026-01-05")).toEqual({
      start: "2026-01-19",
      end: "2026-02-01",
    });
  });

  it("splits months at the 15th and ends months on their last day", () => {
    expect(payPeriodFor("2026-02-15", "semimonthly", "2026-01-05")).toEqual({
      start: "2026-02-01",
      end: "2026-02-15",
    });
    expect(payPeriodFor("2026-02-16", "semimonthly", "2026-01-05")).toEqual({
      start: "2026-02-16",
      end: "2026-02-28",
    });
    expect(payPeriodFor("2028-02-29", "monthly", "2026-01-05")).toEqual({
      start: "2028-02-01",
      end: "2028-02-29",
    });
  });

  it("reads Net N from written payee terms, else uses the default", () => {
    expect(termsDays("Net 30 from statement", 14)).toBe(30);
    expect(termsDays("net15", 14)).toBe(15);
    expect(termsDays("Paid per pay period after the customer pays the ticket", 14)).toBe(14);
    expect(termsDays(null, 7)).toBe(7);
    expect(termsDays("Net 900", 14)).toBe(14);
  });
});

const complete: EvidenceInput = {
  totalCents: 0,
  taxCents: 0,
  documentDate: "2026-03-15",
  shownSupplierName: "Sample Driver Services",
  shownRegistration: "123456789 RT 0001",
  showsTax: true,
  showsBuyer: true,
  showsDescription: true,
  showsTerms: true,
  businessUsePct: 100,
  payeeStatus: "registered",
  registrationOnFile: "123456789RT0001",
  rule: "standard",
};

/** A document whose total is `total` cents with 13% tax included. */
function doc(total: number, extra: Partial<EvidenceInput> = {}): EvidenceInput {
  const tax = Math.round((total * 13) / 113);
  return { ...complete, totalCents: total, taxCents: tax, ...extra };
}

describe("ITC evidence tiers (T04)", () => {
  it("puts $99.99, $100, $499.99 and $500 in the right tier", () => {
    expect(evidenceTier(9999)).toBe("under_100");
    expect(evidenceTier(10000)).toBe("100_to_500");
    expect(evidenceTier(49999)).toBe("100_to_500");
    expect(evidenceTier(50000)).toBe("500_plus");
  });

  it("asks only for name, date and total under $100", () => {
    const r = evaluateItc(
      doc(9999, {
        shownRegistration: null,
        showsTax: false,
        showsBuyer: false,
        showsDescription: false,
        showsTerms: false,
      }),
    );
    expect([r.status, r.missing]).toEqual(["ready", []]);
    expect(evaluateItc(doc(9999, { shownSupplierName: "" })).status).toBe("deferred");
  });

  it("needs the registration number and tax from $100, and checks the number matches", () => {
    const base = { showsBuyer: false, showsDescription: false, showsTerms: false };
    expect(evaluateItc(doc(10000, base)).status).toBe("ready");
    expect(evaluateItc(doc(10000, { ...base, shownRegistration: null })).missing).toHaveLength(1);
    expect(evaluateItc(doc(49999, { ...base, showsTax: false })).status).toBe("deferred");
    const wrong = evaluateItc(doc(49999, { ...base, shownRegistration: "999999999RT0001" }));
    expect(wrong.missing[0]).toMatch(/does not match/);
  });

  it("needs buyer, description and terms from $500", () => {
    expect(evaluateItc(doc(50000)).status).toBe("ready");
    expect(evaluateItc(doc(50000, { showsBuyer: false, showsTerms: false })).missing).toHaveLength(2);
    expect(evaluateItc(doc(49999, { showsBuyer: false, showsTerms: false })).status).toBe("ready");
  });

  it("claims the $78 of a $600 + $78 driver invoice in full, and a share for part business use", () => {
    expect(evaluateItc({ ...complete, totalCents: 67800, taxCents: 7800 }).eligibleCents).toBe(7800);
    expect(
      evaluateItc({ ...complete, totalCents: 67800, taxCents: 7800, businessUsePct: "50" }).eligibleCents,
    ).toBe(3900);
    expect(
      evaluateItc({ ...complete, totalCents: 67800, taxCents: 7800, creditedTaxCents: 1300 }).eligibleCents,
    ).toBe(6500);
  });

  it("gives no credit for tax never charged, and defers unexpected or unreviewed tax", () => {
    expect(evaluateItc({ ...complete, totalCents: 60000, taxCents: 0 })).toMatchObject({
      status: "none",
      eligibleCents: 0,
    });
    expect(evaluateItc(doc(67800, { payeeStatus: "not_registered" })).status).toBe("deferred");
    expect(evaluateItc(doc(67800, { rule: "zero_rated_freight" })).status).toBe("deferred");
    expect(evaluateItc(doc(67800, { rule: "review" })).status).toBe("deferred");
    expect(evaluateItc(doc(67800, { payeeStatus: null })).status).toBe("deferred");
  });

  it("sets the claim deadline four years after the filing due date", () => {
    expect(claimDeadline("2026-03-15", "2026-04-30")).toBe("2030-04-30");
    expect(claimDeadline("2028-02-29", null)).toBe("2032-02-29");
    expect(claimDeadline("2024-02-29", "2024-02-29")).toBe("2028-02-29");
  });
});

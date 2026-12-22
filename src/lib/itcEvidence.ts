import Decimal from "decimal.js";

/**
 * T04: what a supplier document must show before its GST/HST can be claimed as an input tax
 * credit. Tiers apply to the document's total (tax included), cumulative:
 * - under $100: supplier name, document date, total;
 * - $100 to $499.99: also the supplier's registration number and the tax amount;
 * - $500 or more: also the buyer's name, a description of the service and the payment terms.
 * Pure: no database access, so the thresholds are tested to the cent.
 */

export type EvidenceTier = "under_100" | "100_to_500" | "500_plus";
export type ItcStatus = "none" | "deferred" | "ready";

export const TIER_LABEL: Record<EvidenceTier, string> = {
  under_100: "Under $100",
  "100_to_500": "$100 to $499.99",
  "500_plus": "$500 or more",
};

export interface EvidenceInput {
  totalCents: number;
  taxCents: number;
  /** Tax already taken off by recorded supplier credit notes. */
  creditedTaxCents?: number;
  documentDate: string | null;
  shownSupplierName: string | null;
  shownRegistration: string | null;
  showsTax: boolean;
  showsBuyer: boolean;
  showsDescription: boolean;
  showsTerms: boolean;
  /** Commercial-use share, 0 < pct <= 100. */
  businessUsePct: string | number;
  /** The payee's own registration on the document date. */
  payeeStatus: "registered" | "not_registered" | "unknown" | null;
  registrationOnFile: string | null;
  rule: "standard" | "zero_rated_freight" | "review";
}

export interface EvidenceResult {
  tier: EvidenceTier;
  status: ItcStatus;
  eligibleCents: number;
  missing: string[];
}

export function evidenceTier(totalCents: number): EvidenceTier {
  if (totalCents < 10_000) return "under_100";
  if (totalCents < 50_000) return "100_to_500";
  return "500_plus";
}

const normalNumber = (v: string | null) => (v ?? "").replace(/\s+/g, "").toUpperCase();

export function evaluateItc(e: EvidenceInput): EvidenceResult {
  const tier = evidenceTier(e.totalCents);
  const tax = Math.max(0, e.taxCents - (e.creditedTaxCents ?? 0));
  if (e.taxCents === 0) return { tier, status: "none", eligibleCents: 0, missing: [] };

  const missing: string[] = [];
  if (e.rule === "review") missing.push("The supplier's GST/HST treatment is waiting for a tax review.");
  if (e.rule === "zero_rated_freight") {
    missing.push(
      "Tax was charged on a supply reviewed as zero-rated freight. Ask the supplier for a corrected invoice.",
    );
  }
  if (e.payeeStatus === "not_registered") {
    missing.push(
      "Tax was charged by a supplier recorded as not registered. Ask for a corrected invoice or update their registration.",
    );
  } else if (e.payeeStatus !== "registered") {
    missing.push("The supplier's GST/HST registration on the document date is not recorded.");
  }

  if (!e.shownSupplierName?.trim()) missing.push("Supplier name as shown on the document.");
  if (!e.documentDate) missing.push("Document date.");
  if (tier !== "under_100") {
    const shown = normalNumber(e.shownRegistration);
    if (!shown) missing.push("The supplier's GST/HST registration number on the document.");
    else if (e.registrationOnFile && shown !== normalNumber(e.registrationOnFile)) {
      missing.push(
        `The registration number on the document (${shown}) does not match the number on file (${normalNumber(e.registrationOnFile)}).`,
      );
    }
    if (!e.showsTax) missing.push("The GST/HST amount, or a statement that tax is included.");
  }
  if (tier === "500_plus") {
    if (!e.showsBuyer) missing.push("Your company's name (the buyer) on the document.");
    if (!e.showsDescription) missing.push("A description of the service.");
    if (!e.showsTerms) missing.push("The payment terms.");
  }

  const pct = new Decimal(e.businessUsePct);
  const eligibleCents = new Decimal(tax)
    .times(pct)
    .dividedBy(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
  return { tier, status: missing.length ? "deferred" : "ready", eligibleCents, missing };
}

/** The last day to claim, kept simple for the pilot: four years after the period's filing due date. */
export function claimDeadline(documentDate: string, periodFilingDue: string | null): string {
  const base = periodFilingDue ?? documentDate;
  const [y, m, d] = base.split("-").map(Number) as [number, number, number];
  const year = y + 4;
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return `${year}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

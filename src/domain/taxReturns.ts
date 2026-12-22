import { createHash } from "node:crypto";
import Papa from "papaparse";
import { z } from "zod";
import { addDays, compareDates, formatDate, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import {
  computeLines,
  emptyOutside,
  isNil,
  keepUntil,
  LINE_KEYS,
  OUTSIDE_KIND,
  OUTSIDE_KINDS,
  referenceKey,
  type OutsideKind,
  type OutsideTotals,
  type ReturnLines,
} from "@/lib/gstReturn";
import { centsOf, formatCents, parseMoneyInput } from "@/lib/money";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { conflict, forbidden, notFound, validation, type FieldErrors } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareGenerated, prepareUpload, writeStoredFile } from "@/server/storage";
import {
  checkbox,
  enumField,
  optText,
  parseInput,
  reqDate,
  reqText,
  revisionField,
} from "@/server/validation";
import { REGISTER_EVENT_LABEL, type RegisterEventType } from "./billingReports";
import type { ReturnMode } from "./tax";
import { isUuid } from "./common";
import { appliedByReceipt } from "./receipts";

/**
 * T05–T07 · GST/HST returns. The worksheet reads the sales and purchase tax events already
 * recorded and a small register of entries from outside the app. A finance reviewer approves and
 * locks a version; filing and payment happen outside the app and are recorded afterwards.
 */

// ---------------------------------------------------------------------------------- Access

export function canSeeReturns(ctx: Ctx): boolean {
  return can(ctx, "tax.review") || can(ctx, "period.close") || can(ctx, "tax.configure");
}

export function requireReturnView(ctx: Ctx) {
  if (!canSeeReturns(ctx)) throw forbidden("You do not have access to GST/HST returns.");
}

export function returnRights(ctx: Ctx) {
  return {
    view: canSeeReturns(ctx),
    review: can(ctx, "tax.review"),
    close: can(ctx, "period.close"),
    unlock: ctx.roles.includes("administrator"),
    configure: can(ctx, "tax.configure"),
  };
}

export const RETURNS_OFF =
  "GST/HST return preparation is turned off in Settings → GST/HST. Turn it back on to work on returns here.";

/** Where this company prepares its GST/HST returns: here ('app') or in other software ('external'). */
export async function returnMode(ctx: Ctx, tx: Db = db()): Promise<ReturnMode> {
  const r = await tx.maybeOne<{ return_mode: ReturnMode }>(sql`
    SELECT return_mode FROM company_tax_profile WHERE company_id = ${ctx.companyId}`);
  return r?.return_mode ?? "app";
}

async function requireAppReturns(ctx: Ctx, tx: Db = db()) {
  if ((await returnMode(ctx, tx)) !== "app") throw validation(RETURNS_OFF);
}

// ---------------------------------------------------------------------------------- Periods

export type OutsideStatus = "pending" | "reconciled" | "none";

export interface ReturnPeriod {
  id: string;
  start_date: string;
  end_date: string;
  frequency: "monthly" | "quarterly" | "annual";
  filing_due_date: string;
  payment_due_date: string;
  status: "open" | "locked";
  outside_status: OutsideStatus;
  outside_books_sales_cents: number | null;
  outside_books_tax_cents: number | null;
  outside_books_itc_cents: number | null;
  outside_note: string | null;
  outside_by_name: string | null;
  outside_at: Date | null;
  locked_at: Date | null;
  locked_by_name: string | null;
  revision: number;
}

type RawPeriod = Omit<
  ReturnPeriod,
  "outside_books_sales_cents" | "outside_books_tax_cents" | "outside_books_itc_cents"
> & {
  outside_books_sales_cents: string | null;
  outside_books_tax_cents: string | null;
  outside_books_itc_cents: string | null;
};

function periodSelect(companyId: string, periodId: string, lock = false) {
  return sql`
    SELECT p.id, p.start_date, p.end_date, p.frequency, p.filing_due_date, p.payment_due_date, p.status,
           p.outside_status, p.outside_books_sales_cents, p.outside_books_tax_cents, p.outside_books_itc_cents,
           p.outside_note, ob.name AS outside_by_name, p.outside_at, p.locked_at, lb.name AS locked_by_name, p.revision
    FROM tax_reporting_period p
    LEFT JOIN auth_user ob ON ob.id = p.outside_by
    LEFT JOIN auth_user lb ON lb.id = p.locked_by
    WHERE p.company_id = ${companyId} AND p.id = ${periodId}
    ${lock ? sql`FOR UPDATE OF p` : sql.empty}`;
}

function toPeriod(r: RawPeriod): ReturnPeriod {
  const n = (v: string | null) => (v === null ? null : centsOf(v));
  return {
    ...r,
    outside_books_sales_cents: n(r.outside_books_sales_cents),
    outside_books_tax_cents: n(r.outside_books_tax_cents),
    outside_books_itc_cents: n(r.outside_books_itc_cents),
  };
}

async function loadPeriod(tx: Db, ctx: Ctx, periodId: string, lock = false): Promise<ReturnPeriod> {
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const row = await tx.maybeOne<RawPeriod>(periodSelect(ctx.companyId, periodId, lock));
  if (!row) throw notFound("Reporting period");
  return toPeriod(row);
}

export interface ReturnProfile {
  legal_name: string;
  business_name: string | null;
  gst_hst_account: string | null;
  method: "unconfirmed" | "regular" | "quick";
  fiscal_year_end_month: number | null;
  fiscal_year_end_day: number | null;
  retention_years: number;
  reviewer_name: string | null;
  return_mode: ReturnMode;
}

async function loadProfile(tx: Db, ctx: Ctx): Promise<ReturnProfile> {
  return tx.one<ReturnProfile>(sql`
    SELECT coalesce(p.legal_name, c.legal_name) AS legal_name, p.business_name, p.gst_hst_account, p.method,
           p.fiscal_year_end_month, p.fiscal_year_end_day, p.retention_years, u.name AS reviewer_name,
           p.return_mode
    FROM company c JOIN company_tax_profile p ON p.company_id = c.id
    LEFT JOIN auth_user u ON u.id = p.reviewer_user_id
    WHERE c.id = ${ctx.companyId}`);
}

// ---------------------------------------------------------------------------------- Totals

export interface PeriodTotals {
  sales: { base: number; tax: number; count: number };
  salesByType: Array<{ event_type: RegisterEventType; base: number; tax: number; count: number }>;
  salesByCode: Array<{ tax_code: string; base: number; tax: number; count: number }>;
  purchases: { base: number; tax: number; itc: number; count: number; claimed: number; reduced: number };
  outside: OutsideTotals;
  outsidePending: number;
}

async function periodTotals(tx: Db, companyId: string, periodId: string): Promise<PeriodTotals> {
  const [byType, byCode, purchases, outside, pending] = await Promise.all([
    tx.many<{ event_type: RegisterEventType; base: string; tax: string; n: number }>(sql`
      SELECT event_type, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax, count(*)::int AS n
      FROM sales_tax_event WHERE company_id = ${companyId} AND reporting_period_id = ${periodId}
      GROUP BY event_type ORDER BY event_type`),
    tx.many<{ tax_code: string; base: string; tax: string; n: number }>(sql`
      SELECT tax_code, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax, count(*)::int AS n
      FROM sales_tax_event WHERE company_id = ${companyId} AND reporting_period_id = ${periodId}
      GROUP BY tax_code ORDER BY tax_code`),
    tx.one<{ base: string; tax: string; itc: string; n: number; claimed: string; reduced: string }>(sql`
      SELECT coalesce(sum(base_cents), 0)::text AS base, coalesce(sum(tax_cents), 0)::text AS tax,
             coalesce(sum(itc_cents), 0)::text AS itc, count(*)::int AS n,
             coalesce(sum(itc_cents) FILTER (WHERE event_type = 'itc_claimed'), 0)::text AS claimed,
             coalesce(sum(itc_cents) FILTER (WHERE event_type = 'itc_reduced'), 0)::text AS reduced
      FROM purchase_tax_event WHERE company_id = ${companyId} AND reporting_period_id = ${periodId}`),
    tx.many<{ kind: OutsideKind; base: string; tax: string; n: number }>(sql`
      SELECT kind, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax, count(*)::int AS n
      FROM tax_external_entry
      WHERE company_id = ${companyId} AND reporting_period_id = ${periodId} AND status = 'accepted'
      GROUP BY kind`),
    tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM tax_external_entry
      WHERE company_id = ${companyId} AND reporting_period_id = ${periodId} AND status = 'entered'`),
  ]);
  const out = emptyOutside();
  for (const o of outside) out[o.kind] = { base: centsOf(o.base), tax: centsOf(o.tax), count: o.n };
  const salesByType = byType.map((r) => ({
    event_type: r.event_type,
    base: centsOf(r.base),
    tax: centsOf(r.tax),
    count: r.n,
  }));
  return {
    sales: {
      base: salesByType.reduce((s, r) => s + r.base, 0),
      tax: salesByType.reduce((s, r) => s + r.tax, 0),
      count: salesByType.reduce((s, r) => s + r.count, 0),
    },
    salesByType,
    salesByCode: byCode.map((r) => ({
      tax_code: r.tax_code,
      base: centsOf(r.base),
      tax: centsOf(r.tax),
      count: r.n,
    })),
    purchases: {
      base: centsOf(purchases.base),
      tax: centsOf(purchases.tax),
      itc: centsOf(purchases.itc),
      count: purchases.n,
      claimed: centsOf(purchases.claimed),
      reduced: centsOf(purchases.reduced),
    },
    outside: out,
    outsidePending: pending.n,
  };
}

function linesFrom(t: PeriodTotals): ReturnLines {
  return computeLines({
    salesBase: t.sales.base,
    salesTax: t.sales.tax,
    itc: t.purchases.itc,
    outside: t.outside,
  });
}

/** The figures in the company's books that the outside entries must match. */
export function outsideCompare(t: PeriodTotals) {
  return {
    sales: t.outside.other_sales.base,
    tax: t.outside.other_sales.tax,
    itc: t.outside.other_itc.tax + t.outside.prior_itc.tax,
  };
}

// ---------------------------------------------------------------------------------- Close checks

export interface CloseIssue {
  key: string;
  message: string;
  href?: string;
  linkLabel?: string;
}

async function closeChecks(
  tx: Db,
  ctx: Ctx,
  period: ReturnPeriod,
  profile: ReturnProfile,
  totals: PeriodTotals,
): Promise<{ blockers: CloseIssue[]; warnings: CloseIssue[] }> {
  const blockers: CloseIssue[] = [];
  const warnings: CloseIssue[] = [];
  const base = `/gst-hst/${period.id}`;
  const today = todayIn(ctx.timezone);
  const c = ctx.companyId;
  const p = period.id;

  if (profile.method !== "regular") {
    blockers.push({
      key: "method",
      message:
        profile.method === "quick"
          ? "The company uses the Quick Method. This worksheet calculates the regular method only, so prepare this return with your accountant outside the app."
          : "The GST/HST method is not confirmed. Confirm the regular method in GST/HST settings before closing a period.",
      href: "/settings/gst-hst",
      linkLabel: "Open GST/HST settings",
    });
  }
  if (compareDates(period.end_date, today) >= 0) {
    blockers.push({
      key: "not_ended",
      message: `The period ends on ${formatDate(period.end_date)}. It can be closed from ${formatDate(addDays(period.end_date, 1))}.`,
    });
  }

  const [earlier, flaggedSales, flaggedPurchases, undecided, advances, itcs, unbilled] = await Promise.all([
    tx.many<{ id: string; start_date: string; end_date: string; activity: boolean }>(sql`
      SELECT q.id, q.start_date, q.end_date,
             (EXISTS (SELECT 1 FROM sales_tax_event e WHERE e.reporting_period_id = q.id)
              OR EXISTS (SELECT 1 FROM purchase_tax_event e WHERE e.reporting_period_id = q.id)
              OR EXISTS (SELECT 1 FROM tax_external_entry x WHERE x.reporting_period_id = q.id AND x.status <> 'withdrawn')) AS activity
      FROM tax_reporting_period q
      WHERE q.company_id = ${c} AND q.status = 'open' AND q.end_date < ${period.start_date}::date
      ORDER BY q.start_date`),
    tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM sales_tax_event e
      WHERE e.company_id = ${c} AND e.reporting_period_id = ${p} AND e.trigger_note LIKE '%Review:%'
        AND NOT EXISTS (SELECT 1 FROM tax_event_review r WHERE r.sales_tax_event_id = e.id)`),
    tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM purchase_tax_event e
      WHERE e.company_id = ${c} AND e.reporting_period_id = ${p} AND e.note LIKE '%Review:%'
        AND NOT EXISTS (SELECT 1 FROM tax_event_review r WHERE r.purchase_tax_event_id = e.id)`),
    tx.one<{ n: number; amount: string }>(sql`
      SELECT count(*)::int AS n, coalesce(sum(r.amount_cents - coalesce(x.applied, 0)), 0)::text AS amount
      FROM receipt r LEFT JOIN ${appliedByReceipt(c)} x ON x.receipt_id = r.id
      WHERE r.company_id = ${c} AND r.status = 'posted' AND r.unapplied_treatment = 'review'
        AND r.received_on <= ${period.end_date}::date AND r.amount_cents > coalesce(x.applied, 0)`),
    tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM receipt r
      WHERE r.company_id = ${c} AND r.status = 'reversed' AND r.unapplied_treatment = 'advance'
        AND r.advance_review IS NULL AND r.received_on <= ${period.end_date}::date
        AND (SELECT coalesce(sum(e.tax_cents), 0) FROM sales_tax_event e WHERE e.receipt_id = r.id) <> 0`),
    tx.one<{ ready: number; ready_cents: string; deferred: number }>(sql`
      SELECT count(*) FILTER (WHERE itc_status = 'ready')::int AS ready,
             coalesce(sum(itc_eligible_cents) FILTER (WHERE itc_status = 'ready'), 0)::text AS ready_cents,
             count(*) FILTER (WHERE itc_status = 'deferred')::int AS deferred
      FROM supplier_document
      WHERE company_id = ${c} AND status = 'recorded' AND kind <> 'credit_note'
        AND document_date <= ${period.end_date}::date AND itc_status IN ('ready', 'deferred')`),
    tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM workslip_approval ap
      JOIN workslip w ON w.id = ap.workslip_id AND w.status = 'approved'
      WHERE ap.company_id = ${c} AND ap.superseded_at IS NULL
        AND ap.service_date BETWEEN ${period.start_date}::date AND ${period.end_date}::date
        AND NOT EXISTS (SELECT 1 FROM invoice_line x WHERE x.workslip_id = w.id AND x.status IN ('issued', 'credited'))`),
  ]);

  const busy = earlier.filter((e) => e.activity);
  if (busy.length) {
    blockers.push({
      key: "earlier_open",
      message: `${busy.length === 1 ? "An earlier period is" : `${busy.length} earlier periods are`} still open with entries (first: ${formatDate(busy[0]!.start_date)} – ${formatDate(busy[0]!.end_date)}). Close earlier periods first.`,
      href: `/gst-hst/${busy[0]!.id}`,
      linkLabel: "Open the earliest one",
    });
  }
  const quiet = earlier.length - busy.length;
  if (quiet > 0) {
    warnings.push({
      key: "earlier_empty",
      message: `${quiet} earlier period${quiet === 1 ? " is" : "s are"} still open with nothing recorded. A nil return is still due for each period you were registered.`,
      href: "/gst-hst",
      linkLabel: "See all periods",
    });
  }
  const flagged = flaggedSales.n + flaggedPurchases.n;
  if (flagged) {
    blockers.push({
      key: "flagged",
      message: `${flagged} flagged entr${flagged === 1 ? "y needs" : "ies need"} a tax reviewer's note (invoiced late or reported in a later period).`,
      href: `${base}?tab=exceptions`,
      linkLabel: "Review flagged entries",
    });
  }
  if (undecided.n) {
    blockers.push({
      key: "unapplied",
      message: `${undecided.n} receipt${undecided.n === 1 ? " has" : "s have"} ${formatCents(centsOf(undecided.amount))} of unapplied money received by ${formatDate(period.end_date)} whose nature is not decided (advance, deposit or overpayment). An advance may carry GST/HST for this period.`,
      href: "/receipts?view=review",
      linkLabel: "Decide unapplied money",
    });
  }
  if (period.outside_status === "pending") {
    blockers.push({
      key: "outside",
      message:
        "Outside records are not reconciled. Compare them with your books, or confirm there are none for this period.",
      href: `${base}?tab=outside`,
      linkLabel: "Open outside entries",
    });
  }
  if (totals.outsidePending) {
    blockers.push({
      key: "outside_review",
      message: `${totals.outsidePending} outside entr${totals.outsidePending === 1 ? "y waits" : "ies wait"} for a tax reviewer to accept or withdraw.`,
      href: `${base}?tab=outside`,
      linkLabel: "Review outside entries",
    });
  }

  if (advances.n) {
    warnings.push({
      key: "advances",
      message: `${advances.n} reversed advance${advances.n === 1 ? " is" : "s are"} waiting for a tax decision. The decision is reported in the period open when it is made.`,
      href: "/receipts?view=reversed",
      linkLabel: "Open reversed receipts",
    });
  }
  if (itcs.ready) {
    warnings.push({
      key: "itc_ready",
      message: `${itcs.ready} supplier invoice${itcs.ready === 1 ? " is" : "s are"} ready to claim (${formatCents(centsOf(itcs.ready_cents))} of input tax credits). Claim them here or in a later period before the time limit.`,
      href: `${base}?tab=purchases`,
      linkLabel: "See them",
    });
  }
  if (itcs.deferred) {
    warnings.push({
      key: "itc_deferred",
      message: `${itcs.deferred} supplier invoice${itcs.deferred === 1 ? " is" : "s are"} deferred because evidence is missing. No credit is claimed for them yet.`,
      href: `${base}?tab=purchases`,
      linkLabel: "See them",
    });
  }
  if (unbilled.n) {
    warnings.push({
      key: "unbilled",
      message: `${unbilled.n} approved ticket${unbilled.n === 1 ? "" : "s"} with work in this period ${unbilled.n === 1 ? "is" : "are"} not invoiced yet. Invoice without undue delay: tax can be due when the invoice should have been issued.`,
      href: "/invoices?view=unbilled",
      linkLabel: "Open unbilled work",
    });
  }
  return { blockers, warnings };
}

// ---------------------------------------------------------------------------------- Versions and filing

export interface ReturnVersion {
  id: string;
  version: number;
  lines: ReturnLines;
  control: ControlTotals;
  evidence: EvidenceItem[];
  fingerprint: string;
  pdf_file_id: string;
  csv_file_id: string;
  approval_note: string | null;
  approved_by_name: string;
  approved_at: Date;
  unlocked_at: Date | null;
  unlocked_by_name: string | null;
  unlock_reason: string | null;
  warnings: CloseIssue[];
}

export interface FilingRecord {
  id: string;
  return_version_id: string;
  filed_on: string;
  method: FilingMethod;
  confirmation: string;
  note: string | null;
  revision: number;
  recorded_by_name: string;
  recorded_at: Date;
}

export interface Remittance {
  id: string;
  return_version_id: string;
  kind: "payment" | "refund";
  amount: number;
  paid_on: string;
  reference: string;
  note: string | null;
  status: "recorded" | "withdrawn";
  withdrawn_reason: string | null;
  recorded_by_name: string;
}

export const FILING_METHODS = [
  "netfile",
  "my_business_account",
  "represent_a_client",
  "efile",
  "telefile",
  "paper",
  "other",
] as const;
export type FilingMethod = (typeof FILING_METHODS)[number];
export const FILING_METHOD_LABEL: Record<FilingMethod, string> = {
  netfile: "GST/HST NETFILE",
  my_business_account: "My Business Account",
  represent_a_client: "Represent a Client (accountant)",
  efile: "GST/HST EFILE (accounting software)",
  telefile: "GST/HST TELEFILE",
  paper: "Paper return",
  other: "Other",
};

async function loadVersions(tx: Db, companyId: string, periodId: string): Promise<ReturnVersion[]> {
  const rows = await tx.many<Omit<ReturnVersion, "warnings"> & { control: ControlTotals }>(sql`
    SELECT v.id, v.version, v.lines, v.control, v.evidence, v.fingerprint, v.pdf_file_id, v.csv_file_id,
           v.approval_note, a.name AS approved_by_name, v.approved_at, v.unlocked_at, u.name AS unlocked_by_name,
           v.unlock_reason
    FROM tax_return_version v JOIN auth_user a ON a.id = v.approved_by LEFT JOIN auth_user u ON u.id = v.unlocked_by
    WHERE v.company_id = ${companyId} AND v.reporting_period_id = ${periodId}
    ORDER BY v.version DESC`);
  return rows.map((r) => ({ ...r, warnings: r.control.warnings ?? [] }));
}

async function loadFiling(tx: Db, companyId: string, versionId: string | null) {
  if (!versionId) return { filing: null, remittances: [] as Remittance[] };
  const [filing, rem] = await Promise.all([
    tx.maybeOne<FilingRecord>(sql`
      SELECT f.id, f.return_version_id, f.filed_on, f.method, f.confirmation, f.note, f.revision,
             u.name AS recorded_by_name, f.recorded_at
      FROM tax_filing_record f JOIN auth_user u ON u.id = f.recorded_by
      WHERE f.company_id = ${companyId} AND f.return_version_id = ${versionId}`),
    tx.many<Omit<Remittance, "amount"> & { amount_cents: string }>(sql`
      SELECT r.id, r.return_version_id, r.kind, r.amount_cents, r.paid_on, r.reference, r.note, r.status,
             r.withdrawn_reason, u.name AS recorded_by_name
      FROM tax_remittance r JOIN auth_user u ON u.id = r.recorded_by
      WHERE r.company_id = ${companyId} AND r.return_version_id = ${versionId}
      ORDER BY r.paid_on, r.recorded_at`),
  ]);
  return {
    filing,
    remittances: rem.map(({ amount_cents, ...r }) => ({ ...r, amount: centsOf(amount_cents) })),
  };
}

// ---------------------------------------------------------------------------------- The worksheet

export interface ControlTotals {
  sales_events: number;
  sales_base: number;
  sales_tax: number;
  purchase_events: number;
  itc: number;
  outside_entries: number;
  outside_status: OutsideStatus;
  books: { sales: number | null; tax: number | null; itc: number | null };
  outside_compare: { sales: number; tax: number; itc: number };
  warnings?: CloseIssue[];
}

export interface Worksheet {
  period: ReturnPeriod;
  profile: ReturnProfile;
  totals: PeriodTotals;
  /** The worksheet as it stands now (for an open period) or as approved (for a locked one). */
  lines: ReturnLines;
  live: ReturnLines;
  nil: boolean;
  blockers: CloseIssue[];
  warnings: CloseIssue[];
  fingerprint: string;
  current: ReturnVersion | null;
  versions: ReturnVersion[];
  filing: FilingRecord | null;
  remittances: Remittance[];
  keepUntil: string;
  /** Locked, filed or open, for the header. */
  state: "open" | "ready" | "locked" | "filed";
  previous: { id: string; start_date: string } | null;
  next: { id: string; start_date: string } | null;
}

async function fingerprintOf(tx: Db, companyId: string, period: ReturnPeriod, lines: ReturnLines) {
  const ids = await tx.one<{ s: string | null; p: string | null; x: string | null; r: string | null }>(sql`
    SELECT (SELECT string_agg(id::text, ',' ORDER BY id) FROM sales_tax_event
              WHERE company_id = ${companyId} AND reporting_period_id = ${period.id}) AS s,
           (SELECT string_agg(id::text, ',' ORDER BY id) FROM purchase_tax_event
              WHERE company_id = ${companyId} AND reporting_period_id = ${period.id}) AS p,
           (SELECT string_agg(id::text || ':' || status, ',' ORDER BY id) FROM tax_external_entry
              WHERE company_id = ${companyId} AND reporting_period_id = ${period.id}) AS x,
           (SELECT string_agg(r.id::text, ',' ORDER BY r.id) FROM tax_event_review r
              LEFT JOIN sales_tax_event s ON s.id = r.sales_tax_event_id
              LEFT JOIN purchase_tax_event q ON q.id = r.purchase_tax_event_id
              WHERE r.company_id = ${companyId}
                AND coalesce(s.reporting_period_id, q.reporting_period_id) = ${period.id}) AS r`);
  return createHash("sha256")
    .update(JSON.stringify({ lines, ids, outside: period.outside_status, revision: period.revision }))
    .digest("hex")
    .slice(0, 32);
}

async function buildWorksheet(tx: Db, ctx: Ctx, period: ReturnPeriod): Promise<Worksheet> {
  const [profile, totals, versions, neighbours] = await Promise.all([
    loadProfile(tx, ctx),
    periodTotals(tx, ctx.companyId, period.id),
    loadVersions(tx, ctx.companyId, period.id),
    tx.one<{
      prev_id: string | null;
      prev_start: string | null;
      next_id: string | null;
      next_start: string | null;
    }>(sql`
      SELECT (SELECT id FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND end_date < ${period.start_date}::date ORDER BY end_date DESC LIMIT 1) AS prev_id,
             (SELECT start_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND end_date < ${period.start_date}::date ORDER BY end_date DESC LIMIT 1) AS prev_start,
             (SELECT id FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND start_date > ${period.end_date}::date ORDER BY start_date LIMIT 1) AS next_id,
             (SELECT start_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND start_date > ${period.end_date}::date ORDER BY start_date LIMIT 1) AS next_start`),
  ]);
  const live = linesFrom(totals);
  const current = versions.find((v) => !v.unlocked_at) ?? null;
  const { filing, remittances } = await loadFiling(tx, ctx.companyId, current?.id ?? null);
  const checks =
    period.status === "open"
      ? await closeChecks(tx, ctx, period, profile, totals)
      : { blockers: [], warnings: current?.warnings ?? [] };
  const lines = period.status === "locked" && current ? current.lines : live;
  return {
    period,
    profile,
    totals,
    lines,
    live,
    nil: isNil(lines),
    blockers: checks.blockers,
    warnings: checks.warnings,
    fingerprint: await fingerprintOf(tx, ctx.companyId, period, live),
    current,
    versions,
    filing,
    remittances,
    keepUntil: keepUntil(
      period.end_date,
      profile.fiscal_year_end_month,
      profile.fiscal_year_end_day,
      profile.retention_years,
    ),
    state: filing
      ? "filed"
      : period.status === "locked"
        ? "locked"
        : checks.blockers.length === 0
          ? "ready"
          : "open",
    previous: neighbours.prev_id ? { id: neighbours.prev_id, start_date: neighbours.prev_start! } : null,
    next: neighbours.next_id ? { id: neighbours.next_id, start_date: neighbours.next_start! } : null,
  };
}

export async function getWorksheet(ctx: Ctx, periodId: string, tx: Db = db()): Promise<Worksheet> {
  requireReturnView(ctx);
  const period = await loadPeriod(tx, ctx, periodId);
  return buildWorksheet(tx, ctx, period);
}

// ---------------------------------------------------------------------------------- Overview

export interface PeriodSummary {
  id: string;
  start_date: string;
  end_date: string;
  frequency: string;
  filing_due_date: string;
  payment_due_date: string;
  status: "open" | "locked";
  lines: ReturnLines;
  /** Recorded in the app only (no outside entries): for companies that file with other software. */
  recorded: { salesBase: number; salesTax: number; itc: number; sales: number; purchases: number };
  activity: boolean;
  version: number | null;
  filed_on: string | null;
  paid: number;
  refunded: number;
  keep_until: string;
}

/** Every reporting period that has started, newest first, with its figures (approved ones as approved). */
export async function periodSummaries(ctx: Ctx, tx: Db = db()): Promise<PeriodSummary[]> {
  requireReturnView(ctx);
  const c = ctx.companyId;
  const today = todayIn(ctx.timezone);
  const [profile, rows, outside] = await Promise.all([
    loadProfile(tx, ctx),
    tx.many<{
      id: string;
      start_date: string;
      end_date: string;
      frequency: string;
      filing_due_date: string;
      payment_due_date: string;
      status: "open" | "locked";
      s_base: string;
      s_tax: string;
      s_n: number;
      p_itc: string;
      p_n: number;
      version: number | null;
      lines: ReturnLines | null;
      filed_on: string | null;
      paid: string;
      refunded: string;
    }>(sql`
      SELECT p.id, p.start_date, p.end_date, p.frequency, p.filing_due_date, p.payment_due_date, p.status,
             coalesce(s.base, 0)::text AS s_base, coalesce(s.tax, 0)::text AS s_tax, coalesce(s.n, 0)::int AS s_n,
             coalesce(q.itc, 0)::text AS p_itc, coalesce(q.n, 0)::int AS p_n,
             v.version, v.lines, f.filed_on,
             coalesce(r.paid, 0)::text AS paid, coalesce(r.refunded, 0)::text AS refunded
      FROM tax_reporting_period p
      LEFT JOIN (SELECT reporting_period_id, sum(base_cents) AS base, sum(tax_cents) AS tax, count(*) AS n
                 FROM sales_tax_event WHERE company_id = ${c} GROUP BY 1) s ON s.reporting_period_id = p.id
      LEFT JOIN (SELECT reporting_period_id, sum(itc_cents) AS itc, count(*) AS n
                 FROM purchase_tax_event WHERE company_id = ${c} GROUP BY 1) q ON q.reporting_period_id = p.id
      LEFT JOIN tax_return_version v ON v.reporting_period_id = p.id AND v.unlocked_at IS NULL
      LEFT JOIN tax_filing_record f ON f.return_version_id = v.id
      LEFT JOIN (SELECT return_version_id,
                        sum(amount_cents) FILTER (WHERE kind = 'payment') AS paid,
                        sum(amount_cents) FILTER (WHERE kind = 'refund') AS refunded
                 FROM tax_remittance WHERE company_id = ${c} AND status = 'recorded' GROUP BY 1) r
             ON r.return_version_id = v.id
      WHERE p.company_id = ${c} AND p.start_date <= ${today}::date
      ORDER BY p.start_date DESC`),
    tx.many<{ reporting_period_id: string; kind: OutsideKind; base: string; tax: string; n: number }>(sql`
      SELECT reporting_period_id, kind, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax,
             count(*)::int AS n
      FROM tax_external_entry WHERE company_id = ${c} AND status = 'accepted' GROUP BY 1, 2`),
  ]);
  const byPeriod = new Map<string, OutsideTotals>();
  for (const o of outside) {
    const t = byPeriod.get(o.reporting_period_id) ?? emptyOutside();
    t[o.kind] = { base: centsOf(o.base), tax: centsOf(o.tax), count: o.n };
    byPeriod.set(o.reporting_period_id, t);
  }
  return rows.map((r) => {
    const out = byPeriod.get(r.id) ?? emptyOutside();
    const lines =
      r.status === "locked" && r.lines
        ? r.lines
        : computeLines({
            salesBase: centsOf(r.s_base),
            salesTax: centsOf(r.s_tax),
            itc: centsOf(r.p_itc),
            outside: out,
          });
    return {
      id: r.id,
      start_date: r.start_date,
      end_date: r.end_date,
      frequency: r.frequency,
      filing_due_date: r.filing_due_date,
      payment_due_date: r.payment_due_date,
      status: r.status,
      lines,
      recorded: {
        salesBase: centsOf(r.s_base),
        salesTax: centsOf(r.s_tax),
        itc: centsOf(r.p_itc),
        sales: r.s_n,
        purchases: r.p_n,
      },
      activity: r.s_n + r.p_n + OUTSIDE_KINDS.reduce((s, k) => s + out[k].count, 0) > 0,
      version: r.version,
      filed_on: r.filed_on,
      paid: centsOf(r.paid),
      refunded: centsOf(r.refunded),
      keep_until: keepUntil(
        r.end_date,
        profile.fiscal_year_end_month,
        profile.fiscal_year_end_day,
        profile.retention_years,
      ),
    };
  });
}

// ---------------------------------------------------------------------------------- Registers

export interface ReturnFilters {
  customerId?: string | null;
  truckId?: string | null;
  jobId?: string | null;
  payeeId?: string | null;
}

export function hasFilters(f: ReturnFilters): boolean {
  return Boolean(f.customerId || f.truckId || f.jobId || f.payeeId);
}

export interface SalesRow {
  id: string;
  event_type: RegisterEventType;
  type_label: string;
  tax_date: string;
  document_number: string;
  invoice_id: string | null;
  invoice_number: string | null;
  credit_note_id: string | null;
  receipt_id: string | null;
  customer_id: string;
  customer_name: string;
  workslip_id: string | null;
  workslip_number: string | null;
  ticket_reference: string | null;
  truck_id: string | null;
  unit_number: string | null;
  job_id: string | null;
  job_name: string | null;
  tax_code: string;
  tax_rate: string;
  base_cents: number;
  tax_cents: number;
  trigger_note: string;
  flagged: boolean;
  review_note: string | null;
  reviewed_by_name: string | null;
}

export async function salesRows(ctx: Ctx, periodId: string, f: ReturnFilters = {}, tx: Db = db()) {
  requireReturnView(ctx);
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const rows = await tx.many<
    Omit<SalesRow, "base_cents" | "tax_cents" | "type_label" | "flagged"> & {
      base_cents: string;
      tax_cents: string;
    }
  >(sql`
    SELECT e.id, e.event_type, e.tax_date,
           coalesce(cn.number, CASE WHEN e.receipt_id IS NOT NULL THEN r.number END, i.number) AS document_number,
           e.invoice_id, i.number AS invoice_number, e.credit_note_id, e.receipt_id,
           e.customer_id, coalesce(i.customer_name, c.name) AS customer_name, e.workslip_id, w.number AS workslip_number,
           ap.ticket_reference, ap.truck_id, ap.unit_number, ap.job_id, jb.name AS job_name, e.tax_code, e.tax_rate, e.base_cents, e.tax_cents,
           e.trigger_note, rv.note AS review_note, ru.name AS reviewed_by_name
    FROM sales_tax_event e
    JOIN customer c ON c.id = e.customer_id
    LEFT JOIN invoice i ON i.id = e.invoice_id
    LEFT JOIN workslip w ON w.id = e.workslip_id
    LEFT JOIN invoice_line l ON l.id = e.invoice_line_id
    LEFT JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN job jb ON jb.id = ap.job_id
    LEFT JOIN credit_note cn ON cn.id = e.credit_note_id
    LEFT JOIN receipt r ON r.id = e.receipt_id
    LEFT JOIN tax_event_review rv ON rv.sales_tax_event_id = e.id
    LEFT JOIN auth_user ru ON ru.id = rv.reviewed_by
    WHERE e.company_id = ${ctx.companyId} AND e.reporting_period_id = ${periodId}
      ${f.customerId && isUuid(f.customerId) ? sql`AND e.customer_id = ${f.customerId}` : sql.empty}
      ${f.truckId && isUuid(f.truckId) ? sql`AND ap.truck_id = ${f.truckId}` : sql.empty}
      ${f.jobId && isUuid(f.jobId) ? sql`AND ap.job_id = ${f.jobId}` : sql.empty}
    ORDER BY e.tax_date, document_number, w.number NULLS FIRST`);
  return rows.map((r) => ({
    ...r,
    type_label: REGISTER_EVENT_LABEL[r.event_type],
    base_cents: centsOf(r.base_cents),
    tax_cents: centsOf(r.tax_cents),
    flagged: r.trigger_note.includes("Review:"),
  }));
}

export interface PurchaseRow {
  id: string;
  event_type: "itc_claimed" | "itc_reduced";
  tax_date: string;
  supplier_document_id: string;
  document_number: string;
  document_kind: string;
  document_date: string;
  payee_type: "driver" | "broker";
  payee_id: string;
  payee_name: string;
  base_cents: number;
  tax_cents: number;
  itc_cents: number;
  note: string;
  flagged: boolean;
  review_note: string | null;
  reviewed_by_name: string | null;
}

export async function purchaseRows(ctx: Ctx, periodId: string, f: ReturnFilters = {}, tx: Db = db()) {
  requireReturnView(ctx);
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const rows = await tx.many<
    Omit<PurchaseRow, "base_cents" | "tax_cents" | "itc_cents" | "flagged"> & {
      base_cents: string;
      tax_cents: string;
      itc_cents: string;
    }
  >(sql`
    SELECT e.id, e.event_type, e.tax_date, e.supplier_document_id, d.number AS document_number, d.kind AS document_kind,
           d.document_date, e.payee_type, coalesce(e.driver_id, e.broker_id) AS payee_id,
           coalesce(dr.display_name, b.display_name) AS payee_name, e.base_cents, e.tax_cents, e.itc_cents, e.note,
           rv.note AS review_note, ru.name AS reviewed_by_name
    FROM purchase_tax_event e
    JOIN supplier_document d ON d.id = e.supplier_document_id
    LEFT JOIN driver dr ON dr.id = e.driver_id
    LEFT JOIN broker b ON b.id = e.broker_id
    LEFT JOIN tax_event_review rv ON rv.purchase_tax_event_id = e.id
    LEFT JOIN auth_user ru ON ru.id = rv.reviewed_by
    WHERE e.company_id = ${ctx.companyId} AND e.reporting_period_id = ${periodId}
      ${f.payeeId && isUuid(f.payeeId) ? sql`AND coalesce(e.driver_id, e.broker_id) = ${f.payeeId}` : sql.empty}
    ORDER BY e.tax_date, d.number`);
  return rows.map((r) => ({
    ...r,
    base_cents: centsOf(r.base_cents),
    tax_cents: centsOf(r.tax_cents),
    itc_cents: centsOf(r.itc_cents),
    flagged: r.note.includes("Review:"),
  }));
}

export interface UnclaimedDoc {
  id: string;
  number: string;
  payee_name: string;
  document_date: string;
  tax_cents: number;
  itc_eligible_cents: number;
  itc_status: "ready" | "deferred";
  itc_missing: string[];
  itc_deadline: string | null;
}

/** Supplier documents dated by the period end whose credit is not claimed yet (eligible or deferred). */
export async function unclaimedDocuments(ctx: Ctx, period: { end_date: string }, tx: Db = db()) {
  requireReturnView(ctx);
  const rows = await tx.many<
    Omit<UnclaimedDoc, "tax_cents" | "itc_eligible_cents"> & { tax_cents: string; itc_eligible_cents: string }
  >(sql`
    SELECT d.id, d.number, coalesce(dr.display_name, b.display_name) AS payee_name, d.document_date, d.tax_cents,
           d.itc_eligible_cents, d.itc_status, d.itc_missing, d.itc_deadline
    FROM supplier_document d LEFT JOIN driver dr ON dr.id = d.driver_id LEFT JOIN broker b ON b.id = d.broker_id
    WHERE d.company_id = ${ctx.companyId} AND d.status = 'recorded' AND d.kind <> 'credit_note'
      AND d.document_date <= ${period.end_date}::date AND d.itc_status IN ('ready', 'deferred')
    ORDER BY d.document_date, d.number`);
  return rows.map((r) => ({
    ...r,
    tax_cents: centsOf(r.tax_cents),
    itc_eligible_cents: centsOf(r.itc_eligible_cents),
  }));
}

export interface OutsideEntry {
  id: string;
  kind: OutsideKind;
  reference: string;
  entry_date: string;
  description: string;
  base_cents: number;
  tax_cents: number;
  related_invoice_id: string | null;
  related_invoice_number: string | null;
  related_period_id: string | null;
  evidence_file_id: string | null;
  evidence_file_name: string | null;
  evidence_note: string | null;
  source: "manual" | "csv";
  status: "entered" | "accepted" | "withdrawn";
  entered_by_name: string;
  entered_at: Date;
  reviewed_by_name: string | null;
  review_note: string | null;
  withdrawn_reason: string | null;
  revision: number;
}

export async function outsideEntries(ctx: Ctx, periodId: string, tx: Db = db()): Promise<OutsideEntry[]> {
  requireReturnView(ctx);
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const rows = await tx.many<
    Omit<OutsideEntry, "base_cents" | "tax_cents"> & { base_cents: string; tax_cents: string }
  >(sql`
    SELECT x.id, x.kind, x.reference, x.entry_date, x.description, x.base_cents, x.tax_cents, x.related_invoice_id,
           i.number AS related_invoice_number, x.related_period_id, x.evidence_file_id,
           f.original_name AS evidence_file_name, x.evidence_note, x.source, x.status, eu.name AS entered_by_name,
           x.entered_at, ru.name AS reviewed_by_name, x.review_note, x.withdrawn_reason, x.revision
    FROM tax_external_entry x
    JOIN auth_user eu ON eu.id = x.entered_by
    LEFT JOIN auth_user ru ON ru.id = x.reviewed_by
    LEFT JOIN invoice i ON i.id = x.related_invoice_id
    LEFT JOIN stored_file f ON f.id = x.evidence_file_id
    WHERE x.company_id = ${ctx.companyId} AND x.reporting_period_id = ${periodId}
    ORDER BY x.status = 'withdrawn', x.entry_date, x.kind, x.reference`);
  return rows.map((r) => ({ ...r, base_cents: centsOf(r.base_cents), tax_cents: centsOf(r.tax_cents) }));
}

export interface ExceptionDetail {
  receipts: Array<{
    id: string;
    number: string;
    received_on: string;
    customer_name: string;
    unapplied: number;
  }>;
  advances: Array<{ id: string; number: string; reversed_on: string | null; customer_name: string }>;
}

export async function exceptionDetail(
  ctx: Ctx,
  period: ReturnPeriod,
  tx: Db = db(),
): Promise<ExceptionDetail> {
  requireReturnView(ctx);
  const c = ctx.companyId;
  const [receipts, advances] = await Promise.all([
    tx.many<{
      id: string;
      number: string;
      received_on: string;
      customer_name: string;
      unapplied: string;
    }>(sql`
      SELECT r.id, r.number, r.received_on, cu.name AS customer_name,
             (r.amount_cents - coalesce(x.applied, 0))::text AS unapplied
      FROM receipt r JOIN customer cu ON cu.id = r.customer_id
      LEFT JOIN ${appliedByReceipt(c)} x ON x.receipt_id = r.id
      WHERE r.company_id = ${c} AND r.status = 'posted' AND r.unapplied_treatment = 'review'
        AND r.received_on <= ${period.end_date}::date AND r.amount_cents > coalesce(x.applied, 0)
      ORDER BY r.received_on`),
    tx.many<{ id: string; number: string; reversed_on: string | null; customer_name: string }>(sql`
      SELECT r.id, r.number, r.reversed_on, cu.name AS customer_name
      FROM receipt r JOIN customer cu ON cu.id = r.customer_id
      WHERE r.company_id = ${c} AND r.status = 'reversed' AND r.unapplied_treatment = 'advance'
        AND r.advance_review IS NULL AND r.received_on <= ${period.end_date}::date
        AND (SELECT coalesce(sum(e.tax_cents), 0) FROM sales_tax_event e WHERE e.receipt_id = r.id) <> 0
      ORDER BY r.reversed_on`),
  ]);
  return {
    receipts: receipts.map((r) => ({ ...r, unapplied: centsOf(r.unapplied) })),
    advances,
  };
}

export interface CorrectionLink {
  side: "sales" | "purchases" | "outside";
  id: string;
  label: string;
  document: string;
  href: string;
  date: string;
  tax_cents: number;
  other_period_id: string | null;
  other_start: string | null;
  other_end: string | null;
  other_status: string | null;
  other_version: number | null;
  other_filed_on: string | null;
}

/**
 * Previously reported (T05, T06): entries in this period that correct documents reported in an
 * earlier period ("into"), and entries in later periods that correct documents reported here ("from").
 */
export async function correctionLinks(
  ctx: Ctx,
  period: ReturnPeriod,
  direction: "into" | "from",
  tx: Db = db(),
): Promise<CorrectionLink[]> {
  requireReturnView(ctx);
  const c = ctx.companyId;
  const here =
    direction === "into"
      ? sql`e.reporting_period_id = ${period.id}`
      : sql`o.reporting_period_id = ${period.id}`;
  const there = direction === "into" ? sql`o.reporting_period_id` : sql`e.reporting_period_id`;
  const order =
    direction === "into"
      ? sql`op.start_date < ${period.start_date}::date`
      : sql`op.start_date > ${period.end_date}::date`;
  const otherFacts = sql`
    op.id AS other_period_id, op.start_date AS other_start, op.end_date AS other_end, op.status AS other_status,
    (SELECT v.version FROM tax_return_version v WHERE v.reporting_period_id = op.id AND v.unlocked_at IS NULL) AS other_version,
    (SELECT f.filed_on FROM tax_filing_record f JOIN tax_return_version v ON v.id = f.return_version_id
       WHERE v.reporting_period_id = op.id AND v.unlocked_at IS NULL) AS other_filed_on`;
  const [sales, purchases, outside] = await Promise.all([
    tx.many<{
      id: string;
      event_type: RegisterEventType;
      date: string;
      document: string;
      invoice_id: string | null;
      receipt_id: string | null;
      tax_cents: string;
      other_period_id: string;
      other_start: string;
      other_end: string;
      other_status: string;
      other_version: number | null;
      other_filed_on: string | null;
    }>(sql`
      SELECT DISTINCT ON (e.id) e.id, e.event_type, e.tax_date AS date,
             coalesce(cn.number, r.number, i.number) AS document, e.invoice_id, e.receipt_id, e.tax_cents::text AS tax_cents,
             ${otherFacts}
      FROM sales_tax_event e
      JOIN sales_tax_event o ON o.company_id = e.company_id AND o.id <> e.id AND (
             (e.event_type = 'credit_note' AND o.event_type = 'invoice_issued' AND o.invoice_line_id = e.invoice_line_id)
          OR (e.event_type IN ('advance_applied', 'advance_restored', 'advance_cancelled')
              AND o.event_type = 'receipt_advance' AND o.receipt_id = e.receipt_id))
      JOIN tax_reporting_period op ON op.id = ${there}
      LEFT JOIN invoice i ON i.id = e.invoice_id
      LEFT JOIN credit_note cn ON cn.id = e.credit_note_id
      LEFT JOIN receipt r ON r.id = e.receipt_id AND e.credit_note_id IS NULL
      WHERE e.company_id = ${c} AND ${here} AND e.reporting_period_id <> o.reporting_period_id AND ${order}
      ORDER BY e.id, o.tax_date`),
    tx.many<{
      id: string;
      date: string;
      document: string;
      document_id: string;
      original: string;
      tax_cents: string;
      other_period_id: string;
      other_start: string;
      other_end: string;
      other_status: string;
      other_version: number | null;
      other_filed_on: string | null;
    }>(sql`
      SELECT e.id, e.tax_date AS date, d.number AS document, d.id AS document_id, od.number AS original,
             e.itc_cents::text AS tax_cents, ${otherFacts}
      FROM purchase_tax_event e
      JOIN supplier_document d ON d.id = e.supplier_document_id
      JOIN supplier_document od ON od.id = d.original_id
      JOIN purchase_tax_event o ON o.supplier_document_id = od.id AND o.event_type = 'itc_claimed'
      JOIN tax_reporting_period op ON op.id = ${there}
      WHERE e.company_id = ${c} AND e.event_type = 'itc_reduced' AND ${here}
        AND e.reporting_period_id <> o.reporting_period_id AND ${order}`),
    direction === "into"
      ? tx.many<{
          id: string;
          kind: OutsideKind;
          date: string;
          document: string;
          tax_cents: string;
          related_period_id: string | null;
          other_start: string | null;
          other_end: string | null;
          other_status: string | null;
        }>(sql`
          SELECT x.id, x.kind, x.entry_date AS date, x.reference AS document, x.tax_cents::text AS tax_cents,
                 x.related_period_id, op.start_date AS other_start, op.end_date AS other_end, op.status AS other_status
          FROM tax_external_entry x LEFT JOIN tax_reporting_period op ON op.id = x.related_period_id
          WHERE x.company_id = ${c} AND x.reporting_period_id = ${period.id} AND x.status = 'accepted'
            AND x.kind IN ('prior_itc', 'bad_debt', 'bad_debt_recovery')
          ORDER BY x.entry_date`)
      : Promise.resolve([]),
  ]);
  const out: CorrectionLink[] = [];
  for (const s of sales) {
    out.push({
      side: "sales",
      id: s.id,
      label: REGISTER_EVENT_LABEL[s.event_type],
      document: s.document,
      href:
        s.receipt_id && s.event_type !== "credit_note"
          ? `/receipts/${s.receipt_id}`
          : `/invoices/${s.invoice_id}`,
      date: s.date,
      tax_cents: centsOf(s.tax_cents),
      other_period_id: s.other_period_id,
      other_start: s.other_start,
      other_end: s.other_end,
      other_status: s.other_status,
      other_version: s.other_version,
      other_filed_on: s.other_filed_on,
    });
  }
  for (const p of purchases) {
    out.push({
      side: "purchases",
      id: p.id,
      label: `Supplier credit note on ${p.original}`,
      document: p.document,
      href: `/bills/supplier-invoices/${p.document_id}`,
      date: p.date,
      tax_cents: centsOf(p.tax_cents),
      other_period_id: p.other_period_id,
      other_start: p.other_start,
      other_end: p.other_end,
      other_status: p.other_status,
      other_version: p.other_version,
      other_filed_on: p.other_filed_on,
    });
  }
  for (const x of outside) {
    out.push({
      side: "outside",
      id: x.id,
      label: OUTSIDE_KIND[x.kind].label,
      document: x.document,
      href: `/gst-hst/${period.id}?tab=outside`,
      date: x.date,
      tax_cents: centsOf(x.tax_cents),
      other_period_id: x.related_period_id,
      other_start: x.other_start,
      other_end: x.other_end,
      other_status: x.other_status,
      other_version: null,
      other_filed_on: null,
    });
  }
  return out.sort((a, b) => compareDates(a.date, b.date));
}

// ---------------------------------------------------------------------------------- Outside entries

const KIND_ERROR = "Choose what kind of entry this is.";

interface EntryFields {
  kind: OutsideKind;
  reference: string;
  entry_date: string;
  description: string;
  base: number;
  tax: number;
  related_invoice: string | null;
  related_period_id: string | null;
  evidence_note: string | null;
}

const entrySchema = z.object({
  kind: enumField(OUTSIDE_KINDS, KIND_ERROR),
  reference: reqText("Enter the source reference, for example the journal entry or bill number.", 60),
  entry_date: reqDate("Enter the date of the source record."),
  description: reqText("Describe the entry.", 200),
  base: z.unknown().optional(),
  tax: z.unknown().optional(),
  related_invoice: optText(40),
  related_period_id: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.string().nullable()),
  evidence_note: optText(500),
});

function entryAmounts(
  kind: OutsideKind,
  baseRaw: unknown,
  taxRaw: unknown,
): { base: number; tax: number; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const base = OUTSIDE_KIND[kind].base === "none" ? 0 : parseMoneyInput(baseRaw);
  const tax = parseMoneyInput(taxRaw);
  if (base === "invalid") errors.base = "Enter an amount like 1250.00.";
  if (tax === "invalid") errors.tax = "Enter an amount like 162.50.";
  const b = typeof base === "number" ? base : 0;
  const t = typeof tax === "number" ? tax : 0;
  if (!errors.base && OUTSIDE_KIND[kind].base === "required" && b === 0 && t === 0)
    errors.base = "Enter the amount before tax.";
  if (!errors.tax && kind !== "other_sales" && t === 0)
    errors.tax =
      kind === "instalment" || kind === "rebate" ? "Enter the amount." : "Enter the GST/HST amount.";
  return { base: b, tax: t, errors };
}

/** Checks one outside entry against the period, existing entries and the app's own documents. */
async function checkEntry(
  tx: Db,
  ctx: Ctx,
  period: ReturnPeriod,
  e: EntryFields,
): Promise<{
  errors: FieldErrors;
  relatedInvoiceId: string | null;
  duplicateOf: { base: number; tax: number } | null;
}> {
  const errors: FieldErrors = {};
  const key = referenceKey(e.reference);
  if (compareDates(e.entry_date, period.end_date) > 0) {
    errors.entry_date = `The date is after this period (it ends ${formatDate(period.end_date)}).`;
  } else if (
    (e.kind === "other_sales" || e.kind === "addition") &&
    compareDates(e.entry_date, period.start_date) < 0
  ) {
    errors.entry_date = `Sales and additions belong to the period of their date (this one starts ${formatDate(period.start_date)}).`;
  } else if (e.kind === "prior_itc" && compareDates(e.entry_date, period.start_date) >= 0) {
    errors.entry_date =
      "A credit from an earlier period has a date before this period. Use “Other input tax credits”.";
  }
  if (e.kind === "other_sales") {
    const clash = await tx.maybeOne<{ number: string }>(sql`
      SELECT number FROM invoice WHERE company_id = ${ctx.companyId} AND number IS NOT NULL
        AND upper(regexp_replace(number, '\\s', '', 'g')) = ${key}
      UNION ALL
      SELECT number FROM credit_note WHERE company_id = ${ctx.companyId}
        AND upper(regexp_replace(number, '\\s', '', 'g')) = ${key}
      LIMIT 1`);
    if (clash) {
      errors.reference = `${clash.number} is a document issued in this app. Its tax is already in the sales register, so entering it again would count it twice.`;
    }
  }
  if (e.kind === "other_itc" || e.kind === "prior_itc") {
    const clash = await tx.maybeOne<{ number: string }>(sql`
      SELECT number FROM supplier_document WHERE company_id = ${ctx.companyId} AND status = 'recorded'
        AND upper(regexp_replace(number, '\\s', '', 'g')) = ${key} LIMIT 1`);
    if (clash) {
      errors.reference = `${clash.number} is a driver or broker document recorded in this app. Claim its credit there, not as an outside entry.`;
    }
  }
  let relatedInvoiceId: string | null = null;
  if (e.related_invoice) {
    const inv = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM invoice WHERE company_id = ${ctx.companyId} AND status IN ('issued', 'credited')
        AND upper(regexp_replace(number, '\\s', '', 'g')) = ${referenceKey(e.related_invoice)}`);
    if (!inv)
      errors.related_invoice =
        "No issued invoice with that number in this app. Leave it empty for older invoices.";
    else relatedInvoiceId = inv.id;
  }
  if (e.related_period_id) {
    const rp = isUuid(e.related_period_id)
      ? await tx.maybeOne<{ end_date: string }>(sql`
          SELECT end_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND id = ${e.related_period_id}`)
      : null;
    if (!rp || compareDates(rp.end_date, period.start_date) >= 0)
      errors.related_period_id = "Choose an earlier reporting period.";
  }
  let duplicateOf: { base: number; tax: number } | null = null;
  const existing = await tx.maybeOne<{
    base_cents: string;
    tax_cents: string;
    reporting_period_id: string;
    entry_date: string;
  }>(sql`
    SELECT base_cents, tax_cents, reporting_period_id, entry_date FROM tax_external_entry
    WHERE company_id = ${ctx.companyId} AND kind = ${e.kind} AND reference_key = ${key} AND status <> 'withdrawn'`);
  if (existing) {
    duplicateOf = { base: centsOf(existing.base_cents), tax: centsOf(existing.tax_cents) };
    errors.reference = `An entry of this kind with reference ${e.reference} is already recorded (${formatDate(existing.entry_date)}). It cannot be counted twice.`;
  }
  return { errors, relatedInvoiceId, duplicateOf };
}

async function openPeriodForChange(tx: Db, ctx: Ctx, periodId: string): Promise<ReturnPeriod> {
  const period = await loadPeriod(tx, ctx, periodId, true);
  if (period.status !== "open") {
    throw validation(
      "This period is approved and locked. Later changes go in the next open period with a review note.",
    );
  }
  return period;
}

/** Any change to the outside entries means they must be reconciled with the books again. */
async function resetReconciliation(tx: Db, ctx: Ctx, period: ReturnPeriod) {
  if (period.outside_status === "pending") return;
  await tx.exec(sql`
    UPDATE tax_reporting_period SET outside_status = 'pending', outside_by = NULL, outside_at = NULL,
      revision = revision + 1
    WHERE id = ${period.id}`);
}

export async function addOutsideEntry(
  ctx: Ctx,
  periodId: string,
  input: Record<string, unknown>,
  file: File | null,
  requestKey?: string | null,
) {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  const data = parseInput(entrySchema, input);
  const amounts = entryAmounts(data.kind, data.base, data.tax);
  if (!file && !data.evidence_note) {
    amounts.errors.evidence_note = "Attach the evidence or say where it is kept.";
  }
  if (Object.keys(amounts.errors).length) {
    throw validation(Object.values(amounts.errors)[0]!, amounts.errors);
  }
  const prepared = file ? await prepareUpload(ctx.companyId, file) : null;
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_external_entry.add",
        requestKey,
        body: { periodId, ...data, file: prepared?.sha256 ?? null },
        actor: ctx.userId,
      },
      async () => {
        const period = await openPeriodForChange(tx, ctx, periodId);
        const fields: EntryFields = { ...data, base: amounts.base, tax: amounts.tax };
        const check = await checkEntry(tx, ctx, period, fields);
        if (Object.keys(check.errors).length) throw validation(Object.values(check.errors)[0]!, check.errors);
        if (prepared) {
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName},
                    ${prepared.contentType}, ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
          await writeStoredFile(prepared.storageKey, prepared.bytes);
        }
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO tax_external_entry (company_id, reporting_period_id, kind, reference, reference_key, entry_date,
            description, base_cents, tax_cents, related_invoice_id, related_period_id, evidence_file_id, evidence_note,
            source, entered_by)
          VALUES (${ctx.companyId}, ${period.id}, ${data.kind}, ${data.reference}, ${referenceKey(data.reference)},
            ${data.entry_date}, ${data.description}, ${amounts.base}, ${amounts.tax}, ${check.relatedInvoiceId},
            ${data.related_period_id}, ${prepared?.fileId ?? null}, ${data.evidence_note}, 'manual', ${ctx.userId})
          RETURNING id`);
        await resetReconciliation(tx, ctx, period);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_external_entry.add",
          entityType: "tax_external_entry",
          entityId: row.id,
          details: {
            period: period.id,
            kind: data.kind,
            reference: data.reference,
            base: amounts.base,
            tax: amounts.tax,
          },
        });
        return { id: row.id };
      },
    ),
  );
}

export async function decideOutsideEntry(ctx: Ctx, entryId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      decision: z.enum(["accept", "withdraw"], { error: "Choose accept or withdraw." }),
      note: optText(500),
      revision: revisionField,
    }),
    input,
  );
  if (data.decision === "withdraw" && !data.note) {
    throw validation("Say why the entry is withdrawn.", { note: "Write the reason." });
  }
  if (!isUuid(entryId)) throw notFound("Outside entry");
  return withTx(async (tx) => {
    const entry = await tx.maybeOne<{
      reporting_period_id: string;
      status: string;
      revision: number;
      reference: string;
      kind: OutsideKind;
    }>(sql`
      SELECT reporting_period_id, status, revision, reference, kind FROM tax_external_entry
      WHERE company_id = ${ctx.companyId} AND id = ${entryId}`);
    if (!entry) throw notFound("Outside entry");
    const period = await openPeriodForChange(tx, ctx, entry.reporting_period_id);
    const locked = await tx.one<{ status: string; revision: number }>(sql`
      SELECT status, revision FROM tax_external_entry WHERE id = ${entryId} FOR UPDATE`);
    if (locked.revision !== data.revision)
      throw conflict("This entry changed since you opened it. Reload the page.");
    if (data.decision === "accept") {
      if (locked.status !== "entered") throw conflict("This entry was already decided. Reload the page.");
      await tx.exec(sql`
        UPDATE tax_external_entry SET status = 'accepted', reviewed_by = ${ctx.userId}, reviewed_at = now(),
          review_note = ${data.note}, revision = revision + 1
        WHERE id = ${entryId}`);
    } else {
      if (locked.status === "withdrawn") throw conflict("This entry was already withdrawn. Reload the page.");
      await tx.exec(sql`
        UPDATE tax_external_entry SET status = 'withdrawn', withdrawn_by = ${ctx.userId}, withdrawn_at = now(),
          withdrawn_reason = ${data.note}, revision = revision + 1
        WHERE id = ${entryId}`);
    }
    await resetReconciliation(tx, ctx, period);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: `tax_external_entry.${data.decision}`,
      entityType: "tax_external_entry",
      entityId: entryId,
      reason: data.note,
      details: { reference: entry.reference, kind: entry.kind },
    });
    return { status: data.decision === "accept" ? "accepted" : "withdrawn" };
  });
}

// CSV import ------------------------------------------------------------------------------

export const IMPORT_COLUMNS = [
  "kind",
  "reference",
  "date",
  "description",
  "amount_before_tax",
  "gst_hst",
  "evidence",
  "invoice",
] as const;

export const IMPORT_TEMPLATE = [
  IMPORT_COLUMNS.join(","),
  "other_itc,JE-2041,2026-03-14,Fuel card statement March,500.00,65.00,Fuel card statement in the March binder,",
  "other_sales,DEP-118,2026-03-20,Equipment rental to a neighbour,400.00,52.00,Deposit slip 118,",
  "instalment,CRA-INST-Q1,2026-03-31,Quarterly instalment,,1500.00,CRA payment confirmation,",
].join("\r\n");

export interface ImportRow {
  line: number;
  kind: string;
  reference: string;
  date: string;
  description: string;
  base: number;
  tax: number;
  status: "new" | "already" | "error";
  message: string | null;
}

export interface ImportPreview {
  fileName: string;
  sha256: string;
  rows: ImportRow[];
  headerErrors: string[];
  previous: { imported_at: Date; rows_added: number } | null;
  counts: { new: number; already: number; error: number };
}

const KIND_WORDS: Record<string, OutsideKind> = Object.fromEntries([
  ...OUTSIDE_KINDS.map((k) => [k, k]),
  ...OUTSIDE_KINDS.map((k) => [OUTSIDE_KIND[k].label.toLowerCase(), k]),
]);

function normalizeCsv(text: string) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

async function parseImport(
  tx: Db,
  ctx: Ctx,
  period: ReturnPeriod,
  fileName: string,
  text: string,
): Promise<
  ImportPreview & { valid: Array<EntryFields & { line: number; relatedInvoiceId: string | null }> }
> {
  const normalized = normalizeCsv(text);
  const sha256 = createHash("sha256").update(normalized).digest("hex");
  const parsed = Papa.parse<Record<string, string>>(normalized, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/[\s/-]+/g, "_"),
  });
  const headers = parsed.meta.fields ?? [];
  const headerErrors: string[] = [];
  for (const col of ["kind", "reference", "date", "description", "gst_hst"]) {
    if (!headers.includes(col)) headerErrors.push(`The file needs a ${col} column.`);
  }
  const unknown = headers.filter((h) => !(IMPORT_COLUMNS as readonly string[]).includes(h));
  if (unknown.length) headerErrors.push(`Unknown columns are ignored: ${unknown.join(", ")}.`);
  if (parsed.data.length > 500) headerErrors.push("Import up to 500 rows per file.");
  const previous = await tx.maybeOne<{ imported_at: Date; rows_added: number }>(sql`
    SELECT imported_at, rows_added FROM tax_external_import
    WHERE company_id = ${ctx.companyId} AND reporting_period_id = ${period.id} AND file_sha256 = ${sha256}`);
  const rows: ImportRow[] = [];
  const valid: Array<EntryFields & { line: number; relatedInvoiceId: string | null }> = [];
  const seen = new Set<string>();
  const fatal = headerErrors.some((h) => !h.startsWith("Unknown"));
  for (const [i, raw] of (fatal ? [] : parsed.data.slice(0, 500)).entries()) {
    const line = i + 2;
    const kind = KIND_WORDS[(raw.kind ?? "").trim().toLowerCase()];
    const reference = (raw.reference ?? "").trim();
    const date = (raw.date ?? "").trim();
    const description = (raw.description ?? "").trim();
    const base: ImportRow = {
      line,
      kind: kind ?? (raw.kind ?? "").trim(),
      reference,
      date,
      description,
      base: 0,
      tax: 0,
      status: "error",
      message: null,
    };
    if (!kind) {
      rows.push({ ...base, message: `Unknown kind. Use one of: ${OUTSIDE_KINDS.join(", ")}.` });
      continue;
    }
    const fields = entrySchema.safeParse({
      kind,
      reference,
      entry_date: date,
      description,
      base: raw.amount_before_tax,
      tax: raw.gst_hst,
      related_invoice: raw.invoice,
      related_period_id: null,
      evidence_note: raw.evidence || `Imported from ${fileName}, line ${line}`,
    });
    if (!fields.success) {
      rows.push({ ...base, message: fields.error.issues[0]?.message ?? "Check this row." });
      continue;
    }
    const amounts = entryAmounts(kind, raw.amount_before_tax ?? "", raw.gst_hst ?? "");
    const row = { ...base, base: amounts.base, tax: amounts.tax };
    if (Object.keys(amounts.errors).length) {
      rows.push({ ...row, message: Object.values(amounts.errors)[0]! });
      continue;
    }
    const entry: EntryFields = { ...fields.data, base: amounts.base, tax: amounts.tax };
    const key = `${kind}:${referenceKey(reference)}`;
    if (seen.has(key)) {
      rows.push({ ...row, message: "This reference appears twice in the file." });
      continue;
    }
    seen.add(key);
    const check = await checkEntry(tx, ctx, period, entry);
    if (
      check.duplicateOf &&
      check.duplicateOf.base === amounts.base &&
      check.duplicateOf.tax === amounts.tax
    ) {
      const { reference: _r, ...others } = check.errors;
      if (Object.keys(others).length === 0) {
        rows.push({ ...row, status: "already", message: "Already recorded with the same amounts. Skipped." });
        continue;
      }
    }
    if (Object.keys(check.errors).length) {
      rows.push({ ...row, message: Object.values(check.errors)[0]! });
      continue;
    }
    rows.push({ ...row, status: "new" });
    valid.push({ ...entry, line, relatedInvoiceId: check.relatedInvoiceId });
  }
  return {
    fileName,
    sha256,
    rows,
    headerErrors,
    previous,
    counts: {
      new: rows.filter((r) => r.status === "new").length,
      already: rows.filter((r) => r.status === "already").length,
      error: rows.filter((r) => r.status === "error").length,
    },
    valid,
  };
}

export async function previewOutsideImport(
  ctx: Ctx,
  periodId: string,
  fileName: string,
  text: string,
): Promise<ImportPreview> {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  const tx = db();
  const period = await loadPeriod(tx, ctx, periodId);
  if (period.status !== "open") throw validation("This period is approved and locked.");
  const { valid: _v, ...preview } = await parseImport(tx, ctx, period, fileName, text);
  return preview;
}

/** Adds the new rows of a checked CSV file. The same file again (or rows already recorded) changes nothing. */
export async function importOutsideEntries(
  ctx: Ctx,
  periodId: string,
  fileName: string,
  text: string,
  requestKey?: string | null,
) {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_external_entry.import",
        requestKey,
        body: { periodId, sha: createHash("sha256").update(normalizeCsv(text)).digest("hex") },
        actor: ctx.userId,
      },
      async () => {
        const period = await openPeriodForChange(tx, ctx, periodId);
        const p = await parseImport(tx, ctx, period, fileName, text);
        if (p.previous) {
          return { added: 0, already: p.rows.length, replay: true };
        }
        if (p.headerErrors.some((h) => !h.startsWith("Unknown")))
          throw validation(p.headerErrors.find((h) => !h.startsWith("Unknown"))!);
        if (p.counts.error) {
          throw validation(
            `${p.counts.error} row${p.counts.error === 1 ? " has" : "s have"} errors. Fix the file and check it again; nothing was imported.`,
          );
        }
        const file = prepareGenerated(
          ctx.companyId,
          Buffer.from(normalizeCsv(text), "utf8"),
          fileName || "outside-entries.csv",
          "text/csv",
        );
        await tx.exec(sql`
          INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
          VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
                  ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
        await writeStoredFile(file.storageKey, file.bytes);
        const batch = await tx.one<{ id: string }>(sql`
          INSERT INTO tax_external_import (company_id, reporting_period_id, file_id, file_sha256, file_name, rows_total,
            rows_added, rows_skipped, imported_by)
          VALUES (${ctx.companyId}, ${period.id}, ${file.fileId}, ${p.sha256}, ${file.originalName}, ${p.rows.length},
            ${p.valid.length}, ${p.counts.already}, ${ctx.userId})
          RETURNING id`);
        for (const e of p.valid) {
          await tx.exec(sql`
            INSERT INTO tax_external_entry (company_id, reporting_period_id, kind, reference, reference_key, entry_date,
              description, base_cents, tax_cents, related_invoice_id, evidence_file_id, evidence_note, source, import_id,
              entered_by)
            VALUES (${ctx.companyId}, ${period.id}, ${e.kind}, ${e.reference}, ${referenceKey(e.reference)}, ${e.entry_date},
              ${e.description}, ${e.base}, ${e.tax}, ${e.relatedInvoiceId}, ${file.fileId}, ${e.evidence_note}, 'csv',
              ${batch.id}, ${ctx.userId})`);
        }
        if (p.valid.length) await resetReconciliation(tx, ctx, period);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_external_entry.import",
          entityType: "tax_external_import",
          entityId: batch.id,
          details: {
            period: period.id,
            file: file.originalName,
            added: p.valid.length,
            already: p.counts.already,
          },
        });
        return { added: p.valid.length, already: p.counts.already, replay: false };
      },
    ),
  );
}

// Reconciliation -----------------------------------------------------------------------------

export async function reconcileOutside(ctx: Ctx, periodId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      decision: z.enum(["reconciled", "none", "pending"], { error: "Choose what to record." }),
      books_sales: z.unknown().optional(),
      books_tax: z.unknown().optional(),
      books_itc: z.unknown().optional(),
      note: optText(500),
      confirm: checkbox,
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const period = await openPeriodForChange(tx, ctx, periodId);
    if (period.revision !== data.revision)
      throw conflict("The period changed since you opened it. Reload the page and check again.");
    const totals = await periodTotals(tx, ctx.companyId, period.id);
    let books: { sales: number; tax: number; itc: number } | null = null;
    if (data.decision === "none") {
      const live = await tx.one<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM tax_external_entry
        WHERE reporting_period_id = ${period.id} AND status <> 'withdrawn'`);
      if (live.n)
        throw validation(
          "This period has outside entries. Reconcile them with your books instead of confirming there are none.",
        );
      if (!data.confirm)
        throw validation("Tick the box to confirm.", {
          confirm: "Confirm that your books have nothing else for this period.",
        });
    }
    if (data.decision === "reconciled") {
      if (totals.outsidePending)
        throw validation("Accept or withdraw every outside entry before reconciling.");
      const errors: FieldErrors = {};
      const read = (v: unknown, field: string) => {
        const c = parseMoneyInput(v);
        if (c === null || c === "invalid") {
          errors[field] = "Enter the total from your books (0.00 if none).";
          return 0;
        }
        return c;
      };
      books = {
        sales: read(data.books_sales, "books_sales"),
        tax: read(data.books_tax, "books_tax"),
        itc: read(data.books_itc, "books_itc"),
      };
      if (!Object.keys(errors).length) {
        const app = outsideCompare(totals);
        if (books.sales !== app.sales)
          errors.books_sales = `Accepted entries total ${formatCents(app.sales)}; your books say ${formatCents(books.sales)}.`;
        if (books.tax !== app.tax)
          errors.books_tax = `Accepted entries total ${formatCents(app.tax)}; your books say ${formatCents(books.tax)}.`;
        if (books.itc !== app.itc)
          errors.books_itc = `Accepted entries total ${formatCents(app.itc)}; your books say ${formatCents(books.itc)}.`;
      }
      if (Object.keys(errors).length)
        throw validation(
          "The outside entries do not match your books. Add or withdraw entries until they do.",
          errors,
        );
    }
    await tx.exec(sql`
      UPDATE tax_reporting_period SET outside_status = ${data.decision},
        outside_books_sales_cents = ${books?.sales ?? null}, outside_books_tax_cents = ${books?.tax ?? null},
        outside_books_itc_cents = ${books?.itc ?? null}, outside_note = ${data.note},
        outside_by = ${data.decision === "pending" ? null : ctx.userId},
        outside_at = ${data.decision === "pending" ? null : sql`now()`}, revision = revision + 1
      WHERE id = ${period.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: `tax_period.outside_${data.decision}`,
      entityType: "tax_reporting_period",
      entityId: period.id,
      revision: period.revision + 1,
      reason: data.note,
      details: books ? { books } : {},
    });
  });
}

// Reviews of flagged events ------------------------------------------------------------------

export async function reviewTaxEvent(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.review");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      side: z.enum(["sales", "purchases"], { error: "Choose the entry." }),
      event_id: z.uuid({ error: "Choose the entry." }),
      note: reqText("Write what you checked and why the entry stands.", 500),
    }),
    input,
  );
  return withTx(async (tx) => {
    const ev =
      data.side === "sales"
        ? await tx.maybeOne<{ period: string; flagged: boolean }>(sql`
            SELECT reporting_period_id AS period, trigger_note LIKE '%Review:%' AS flagged FROM sales_tax_event
            WHERE company_id = ${ctx.companyId} AND id = ${data.event_id}`)
        : await tx.maybeOne<{ period: string; flagged: boolean }>(sql`
            SELECT reporting_period_id AS period, note LIKE '%Review:%' AS flagged FROM purchase_tax_event
            WHERE company_id = ${ctx.companyId} AND id = ${data.event_id}`);
    if (!ev) throw notFound("Tax entry");
    if (!ev.flagged) throw validation("This entry is not flagged for review.");
    await openPeriodForChange(tx, ctx, ev.period);
    const col = sql.raw(data.side === "sales" ? "sales_tax_event_id" : "purchase_tax_event_id");
    const done = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM tax_event_review WHERE company_id = ${ctx.companyId} AND ${col} = ${data.event_id}`);
    if (done) throw conflict("This entry was already reviewed. Reload the page.");
    await tx.exec(sql`
      INSERT INTO tax_event_review (company_id, ${col}, note, reviewed_by)
      VALUES (${ctx.companyId}, ${data.event_id}, ${data.note}, ${ctx.userId})`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_event.review",
      entityType: data.side === "sales" ? "sales_tax_event" : "purchase_tax_event",
      entityId: data.event_id,
      reason: data.note,
    });
  });
}

// ---------------------------------------------------------------------------------- Approve and lock

export interface EvidenceItem {
  type: "invoice" | "credit_note" | "receipt" | "supplier_document" | "outside_entry" | "outside_import";
  id: string;
  document: string;
  date: string;
  file_id: string | null;
  file_name: string | null;
  sha256: string | null;
  note: string | null;
}

export async function evidenceIndex(tx: Db, companyId: string, periodId: string): Promise<EvidenceItem[]> {
  return tx.many<EvidenceItem>(sql`
    SELECT * FROM (
      SELECT DISTINCT 'invoice' AS type, i.id::text AS id, i.number AS document, i.invoice_date AS date,
             i.pdf_file_id::text AS file_id, f.original_name AS file_name, f.sha256, NULL::text AS note
      FROM sales_tax_event e JOIN invoice i ON i.id = e.invoice_id LEFT JOIN stored_file f ON f.id = i.pdf_file_id
      WHERE e.company_id = ${companyId} AND e.reporting_period_id = ${periodId} AND e.credit_note_id IS NULL
        AND e.event_type = 'invoice_issued'
      UNION
      SELECT DISTINCT 'credit_note', cn.id::text, cn.number, cn.credit_date, cn.pdf_file_id::text, f.original_name, f.sha256,
             'Credit for ' || i.number
      FROM sales_tax_event e JOIN credit_note cn ON cn.id = e.credit_note_id JOIN invoice i ON i.id = cn.invoice_id
      LEFT JOIN stored_file f ON f.id = cn.pdf_file_id
      WHERE e.company_id = ${companyId} AND e.reporting_period_id = ${periodId}
      UNION
      SELECT DISTINCT 'receipt', r.id::text, r.number, r.received_on, NULL, NULL, NULL,
             'Advance: ' || coalesce(r.treatment_reason, '')
      FROM sales_tax_event e JOIN receipt r ON r.id = e.receipt_id
      WHERE e.company_id = ${companyId} AND e.reporting_period_id = ${periodId} AND e.event_type = 'receipt_advance'
      UNION
      SELECT DISTINCT 'supplier_document', d.id::text, d.number, d.document_date, d.file_id::text, f.original_name,
             f.sha256, d.itc_note
      FROM purchase_tax_event e JOIN supplier_document d ON d.id = e.supplier_document_id
      LEFT JOIN stored_file f ON f.id = d.file_id
      WHERE e.company_id = ${companyId} AND e.reporting_period_id = ${periodId}
      UNION
      SELECT 'outside_entry', x.id::text, x.reference, x.entry_date, x.evidence_file_id::text, f.original_name, f.sha256,
             x.evidence_note
      FROM tax_external_entry x LEFT JOIN stored_file f ON f.id = x.evidence_file_id
      WHERE x.company_id = ${companyId} AND x.reporting_period_id = ${periodId} AND x.status = 'accepted'
    ) t ORDER BY type, date, document`);
}

export async function approveReturn(
  ctx: Ctx,
  periodId: string,
  input: Record<string, unknown>,
  render: (
    w: Worksheet,
    version: number,
    evidence: EvidenceItem[],
    tx: Db,
  ) => Promise<{ pdf: Buffer; csv: string }>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "period.close");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      fingerprint: reqText("Reload the page and review the worksheet again.", 64),
      confirm: checkbox,
      note: optText(500),
    }),
    input,
  );
  if (!data.confirm) {
    throw validation("Tick the box to confirm you reviewed the worksheet.", {
      confirm: "Confirm you reviewed the worksheet.",
    });
  }
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_return.approve",
        requestKey,
        body: { periodId, ...data },
        actor: ctx.userId,
      },
      async () => {
        // The period row is locked first; tax events take a share lock on it, so nothing can be
        // added to the period while the worksheet is read and stored.
        const period = await loadPeriod(tx, ctx, periodId, true);
        if (period.status !== "open")
          throw conflict("This period is already approved and locked. Reload the page.");
        const w = await buildWorksheet(tx, ctx, period);
        if (w.blockers.length) throw validation(`Not ready to close: ${w.blockers[0]!.message}`);
        if (w.fingerprint !== data.fingerprint) {
          throw conflict(
            "The worksheet changed since you opened it. Review the new figures and approve again.",
          );
        }
        const version = (w.versions[0]?.version ?? 0) + 1;
        const evidence = await evidenceIndex(tx, ctx.companyId, period.id);
        const { pdf, csv } = await render(w, version, evidence, tx);
        const stamp = `${period.start_date}-to-${period.end_date}-v${version}`;
        const pdfFile = prepareGenerated(
          ctx.companyId,
          pdf,
          `gst-hst-return-${stamp}.pdf`,
          "application/pdf",
        );
        const csvFile = prepareGenerated(
          ctx.companyId,
          Buffer.from(`\ufeff${csv}`, "utf8"),
          `gst-hst-return-detail-${stamp}.csv`,
          "text/csv",
        );
        for (const f of [pdfFile, csvFile]) {
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${f.fileId}, ${ctx.companyId}, ${f.storageKey}, ${f.originalName}, ${f.contentType},
                    ${f.sizeBytes}, ${f.sha256}, ${ctx.userId})`);
          await writeStoredFile(f.storageKey, f.bytes);
        }
        const control: ControlTotals = controlTotals(w);
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO tax_return_version (company_id, reporting_period_id, version, method, lines, control, evidence,
            fingerprint, pdf_file_id, csv_file_id, approval_note, approved_by)
          VALUES (${ctx.companyId}, ${period.id}, ${version}, 'regular', ${JSON.stringify(w.live)}::jsonb,
            ${JSON.stringify(control)}::jsonb, ${JSON.stringify(evidence)}::jsonb, ${w.fingerprint},
            ${pdfFile.fileId}, ${csvFile.fileId}, ${data.note}, ${ctx.userId})
          RETURNING id`);
        await tx.exec(sql`
          UPDATE tax_reporting_period SET status = 'locked', locked_at = now(), locked_by = ${ctx.userId},
            revision = revision + 1
          WHERE id = ${period.id}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_return.approve_lock",
          entityType: "tax_return_version",
          entityId: row.id,
          reason: data.note,
          details: {
            period: `${period.start_date} to ${period.end_date}`,
            version,
            line_109: w.live["109"],
            line_113C: w.live["113C"],
          },
        });
        return { versionId: row.id, version };
      },
    ),
  );
}

export function controlTotals(w: Worksheet): ControlTotals {
  return {
    sales_events: w.totals.sales.count,
    sales_base: w.totals.sales.base,
    sales_tax: w.totals.sales.tax,
    purchase_events: w.totals.purchases.count,
    itc: w.totals.purchases.itc,
    outside_entries: OUTSIDE_KINDS.reduce((s, k) => s + w.totals.outside[k].count, 0),
    outside_status: w.period.outside_status,
    books: {
      sales: w.period.outside_books_sales_cents,
      tax: w.period.outside_books_tax_cents,
      itc: w.period.outside_books_itc_cents,
    },
    outside_compare: outsideCompare(w.totals),
    warnings: w.warnings,
  };
}

export async function unlockReturn(ctx: Ctx, periodId: string, input: Record<string, unknown>) {
  if (!ctx.roles.includes("administrator")) {
    throw forbidden("Only an administrator can unlock an approved return.");
  }
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({ reason: reqText("Say why the approved return is unlocked.", 500), revision: revisionField }),
    input,
  );
  return withTx(async (tx) => {
    const period = await loadPeriod(tx, ctx, periodId, true);
    if (period.status !== "locked") throw conflict("This period is not locked. Reload the page.");
    if (period.revision !== data.revision)
      throw conflict("The period changed since you opened it. Reload the page.");
    const current = await tx.maybeOne<{ id: string; version: number; filed: boolean }>(sql`
      SELECT v.id, v.version, EXISTS (SELECT 1 FROM tax_filing_record f WHERE f.return_version_id = v.id) AS filed
      FROM tax_return_version v WHERE v.reporting_period_id = ${period.id} AND v.unlocked_at IS NULL`);
    if (!current) throw conflict("There is no approved version to unlock.");
    if (current.filed) {
      throw validation(
        "This return is recorded as filed, so it stays locked. Make corrections in a later period, or amend the return with the CRA outside the app.",
      );
    }
    const later = await tx.maybeOne<{ start_date: string }>(sql`
      SELECT start_date FROM tax_reporting_period
      WHERE company_id = ${ctx.companyId} AND status = 'locked' AND start_date > ${period.end_date}::date
      ORDER BY start_date LIMIT 1`);
    if (later)
      throw validation(`A later period (from ${formatDate(later.start_date)}) is locked. Unlock it first.`);
    await tx.exec(sql`
      UPDATE tax_return_version SET unlocked_at = now(), unlocked_by = ${ctx.userId}, unlock_reason = ${data.reason}
      WHERE id = ${current.id}`);
    await tx.exec(sql`
      UPDATE tax_reporting_period SET status = 'open', locked_at = NULL, locked_by = NULL, revision = revision + 1
      WHERE id = ${period.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_return.unlock",
      entityType: "tax_return_version",
      entityId: current.id,
      reason: data.reason,
      details: { period: `${period.start_date} to ${period.end_date}`, version: current.version },
    });
  });
}

// ---------------------------------------------------------------------------------- Filing and payment

async function currentLocked(tx: Db, ctx: Ctx, periodId: string) {
  const period = await loadPeriod(tx, ctx, periodId, true);
  if (period.status !== "locked")
    throw validation("Approve and lock the return before recording the filing.");
  const v = await tx.maybeOne<{ id: string; lines: ReturnLines }>(sql`
    SELECT id, lines FROM tax_return_version WHERE reporting_period_id = ${period.id} AND unlocked_at IS NULL`);
  if (!v) throw conflict("There is no approved version. Reload the page.");
  return { period, version: v };
}

export async function recordFiling(ctx: Ctx, periodId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "period.close");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      filed_on: reqDate("Enter the date the return was filed."),
      method: enumField(FILING_METHODS, "Choose how it was filed."),
      confirmation: reqText("Enter the CRA confirmation number.", 60),
      note: optText(500),
      reason: optText(500),
      revision: z.preprocess(
        (v) => (v === "" || v === undefined ? null : Number(v)),
        z.number().int().nullable(),
      ),
    }),
    input,
  );
  const today = todayIn(ctx.timezone);
  return withTx(async (tx) => {
    const { period, version } = await currentLocked(tx, ctx, periodId);
    if (compareDates(data.filed_on, period.end_date) <= 0)
      throw validation("A return is filed after its period ends.", {
        filed_on: "Use a date after the period.",
      });
    if (compareDates(data.filed_on, today) > 0)
      throw validation("The filing date cannot be in the future.", { filed_on: "Use today or earlier." });
    const existing = await tx.maybeOne<FilingRecord>(sql`
      SELECT id, filed_on, method, confirmation, note, revision FROM tax_filing_record
      WHERE return_version_id = ${version.id} FOR UPDATE`);
    if (existing) {
      if (data.revision !== existing.revision)
        throw conflict("The filing record changed since you opened it. Reload the page.");
      if (!data.reason)
        throw validation("Say why the filing record is corrected.", { reason: "Write the reason." });
      await tx.exec(sql`
        UPDATE tax_filing_record SET filed_on = ${data.filed_on}, method = ${data.method},
          confirmation = ${data.confirmation}, note = ${data.note}, revision = revision + 1
        WHERE id = ${existing.id}`);
      await audit(tx, {
        companyId: ctx.companyId,
        actorUserId: ctx.userId,
        operation: "tax_filing.correct",
        entityType: "tax_filing_record",
        entityId: existing.id,
        revision: existing.revision + 1,
        reason: data.reason,
        details: {
          before: {
            filed_on: existing.filed_on,
            method: existing.method,
            confirmation: existing.confirmation,
          },
          after: { filed_on: data.filed_on, method: data.method, confirmation: data.confirmation },
        },
      });
      return { corrected: true };
    }
    const row = await tx.one<{ id: string }>(sql`
      INSERT INTO tax_filing_record (company_id, reporting_period_id, return_version_id, filed_on, method, confirmation,
        note, recorded_by)
      VALUES (${ctx.companyId}, ${period.id}, ${version.id}, ${data.filed_on}, ${data.method}, ${data.confirmation},
        ${data.note}, ${ctx.userId})
      RETURNING id`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_filing.record",
      entityType: "tax_filing_record",
      entityId: row.id,
      details: {
        period: `${period.start_date} to ${period.end_date}`,
        filed_on: data.filed_on,
        method: data.method,
      },
    });
    return { corrected: false };
  });
}

export async function recordRemittance(
  ctx: Ctx,
  periodId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "period.close");
  await requireAppReturns(ctx);
  const data = parseInput(
    z.object({
      kind: z.enum(["payment", "refund"], { error: "Choose payment or refund." }),
      amount: z.unknown().optional(),
      paid_on: reqDate("Enter the date."),
      reference: reqText("Enter the payment or refund reference.", 60),
      note: optText(500),
    }),
    input,
  );
  const amount = parseMoneyInput(data.amount);
  if (amount === null || amount === "invalid" || amount <= 0)
    throw validation("Enter the amount, for example 1250.00.", { amount: "Enter an amount above zero." });
  if (compareDates(data.paid_on, todayIn(ctx.timezone)) > 0)
    throw validation("The date cannot be in the future.", { paid_on: "Use today or earlier." });
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_remittance.record",
        requestKey,
        body: { periodId, ...data, amount },
        actor: ctx.userId,
      },
      async () => {
        const { period, version } = await currentLocked(tx, ctx, periodId);
        const lines = version.lines;
        if (data.kind === "payment" && lines["115"] <= 0)
          throw validation("This return has nothing to pay.", { kind: "Nothing is owing on this return." });
        if (data.kind === "refund" && lines["114"] <= 0)
          throw validation("This return claims no refund.", { kind: "No refund is claimed on this return." });
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO tax_remittance (company_id, reporting_period_id, return_version_id, kind, amount_cents, paid_on,
            reference, note, recorded_by)
          VALUES (${ctx.companyId}, ${period.id}, ${version.id}, ${data.kind}, ${amount}, ${data.paid_on},
            ${data.reference}, ${data.note}, ${ctx.userId})
          RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: `tax_remittance.${data.kind}`,
          entityType: "tax_remittance",
          entityId: row.id,
          details: { period: `${period.start_date} to ${period.end_date}`, amount, paid_on: data.paid_on },
        });
        return { id: row.id };
      },
    ),
  );
}

export async function withdrawRemittance(ctx: Ctx, remittanceId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "period.close");
  await requireAppReturns(ctx);
  const data = parseInput(z.object({ reason: reqText("Say why it is withdrawn.", 500) }), input);
  if (!isUuid(remittanceId)) throw notFound("Payment record");
  return withTx(async (tx) => {
    const r = await tx.maybeOne<{ status: string; kind: string; amount_cents: string }>(sql`
      SELECT status, kind, amount_cents FROM tax_remittance
      WHERE company_id = ${ctx.companyId} AND id = ${remittanceId} FOR UPDATE`);
    if (!r) throw notFound("Payment record");
    if (r.status !== "recorded") throw conflict("This record was already withdrawn. Reload the page.");
    await tx.exec(sql`
      UPDATE tax_remittance SET status = 'withdrawn', withdrawn_by = ${ctx.userId}, withdrawn_at = now(),
        withdrawn_reason = ${data.reason}
      WHERE id = ${remittanceId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_remittance.withdraw",
      entityType: "tax_remittance",
      entityId: remittanceId,
      reason: data.reason,
      details: { kind: r.kind, amount: centsOf(r.amount_cents) },
    });
  });
}

// ---------------------------------------------------------------------------------- Helpers for pages

export async function periodOptions(ctx: Ctx, tx: Db = db()) {
  requireReturnView(ctx);
  return tx.many<{ id: string; start_date: string; end_date: string; status: string }>(sql`
    SELECT id, start_date, end_date, status FROM tax_reporting_period
    WHERE company_id = ${ctx.companyId} ORDER BY start_date DESC`);
}

/** The period to open by default: the latest one that has ended and is still open, else the current one. */
export async function defaultPeriodId(ctx: Ctx, tx: Db = db()): Promise<string | null> {
  requireReturnView(ctx);
  const today = todayIn(ctx.timezone);
  const row = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND start_date <= ${today}::date
    ORDER BY (status = 'open' AND end_date < ${today}::date) DESC, start_date DESC LIMIT 1`);
  return row?.id ?? null;
}

export { LINE_KEYS };

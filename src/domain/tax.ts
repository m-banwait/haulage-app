import { z } from "zod";
import { addDays, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import {
  findGaps,
  fiscalYearEnd,
  isGstNumber,
  normalizeGstNumber,
  planFiscalYear,
  type FilerType,
  type Frequency,
} from "@/lib/taxCalendar";
import { audit, diff } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { conflict, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import {
  checkbox,
  enumField,
  optDate,
  optInt,
  optText,
  parseInput,
  reqDate,
  revisionField,
} from "@/server/validation";
import { isUuid } from "./common";

/** T01 · Settings → GST/HST. Configuration only: no tax is calculated or filed in v0.1. */

export interface TaxProfile {
  company_id: string;
  legal_name: string | null;
  business_name: string | null;
  gst_hst_account: string | null;
  registration_effective_from: string | null;
  registration_effective_to: string | null;
  method: "unconfirmed" | "regular" | "quick";
  method_confirmed_on: string | null;
  method_confirmed_by_name: string | null;
  province: string;
  filer_type: FilerType;
  fiscal_year_end_month: number | null;
  fiscal_year_end_day: number | null;
  reviewer_user_id: string | null;
  reviewer_name: string | null;
  retention_years: number;
  /** 'app': returns are prepared, approved and recorded here. 'external': reporting only. */
  return_mode: ReturnMode;
  revision: number;
  updated_at: string;
}

export type ReturnMode = "app" | "external";

export const RETURN_MODE_LABEL: Record<ReturnMode, string> = {
  app: "Prepare returns in this app",
  external: "File with other software (QuickBooks Online or similar)",
};

export async function getTaxProfile(ctx: Ctx, tx: Db = db()): Promise<TaxProfile> {
  requirePermission(ctx, "tax.configure");
  const row = await tx.maybeOne<TaxProfile>(sql`
    SELECT p.*, cu.name AS method_confirmed_by_name, ru.name AS reviewer_name
    FROM company_tax_profile p
    LEFT JOIN auth_user cu ON cu.id = p.method_confirmed_by
    LEFT JOIN auth_user ru ON ru.id = p.reviewer_user_id
    WHERE p.company_id = ${ctx.companyId}`);
  if (!row) throw notFound("GST/HST settings");
  return row;
}

const profileSchema = z.object({
  legal_name: optText(),
  business_name: optText(),
  gst_hst_account: z.preprocess(
    (v) => normalizeGstNumber(typeof v === "string" ? v : null),
    z.string().nullable(),
  ),
  registration_effective_from: optDate,
  registration_effective_to: optDate,
  method: enumField(["unconfirmed", "regular", "quick"] as const, "Choose the GST/HST method."),
  method_confirmed_on: optDate,
  filer_type: enumField(["corporation", "individual"] as const, "Choose the business structure."),
  fiscal_year_end_month: optInt(1, 12),
  fiscal_year_end_day: optInt(1, 31),
  reviewer_user_id: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.string().nullable()),
  /** Blank keeps the current value. */
  retention_years: optInt(6, 99),
  revision: revisionField,
});

export async function updateTaxProfile(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(profileSchema, input);
  const errors: Record<string, string> = {};
  if (data.gst_hst_account && !isGstNumber(data.gst_hst_account)) {
    errors.gst_hst_account = "Enter 9 digits, RT and 4 digits, for example 123456789RT0001.";
  }
  if (data.method !== "unconfirmed" && !data.method_confirmed_on) {
    errors.method_confirmed_on =
      "Enter the date the method was confirmed (from the CRA account or your accountant).";
  }
  if ((data.fiscal_year_end_month === null) !== (data.fiscal_year_end_day === null)) {
    errors.fiscal_year_end_day = "Enter both the month and the day of the fiscal year-end.";
  }
  if (
    data.registration_effective_to &&
    data.registration_effective_from &&
    data.registration_effective_to <= data.registration_effective_from
  ) {
    errors.registration_effective_to = "The end must be after the start.";
  }
  if (Object.keys(errors).length)
    throw validation(`${Object.keys(errors).length} field(s) need attention.`, errors);
  return withTx(async (tx) => {
    const before = await tx.maybeOne<TaxProfile>(
      sql`SELECT * FROM company_tax_profile WHERE company_id = ${ctx.companyId} FOR UPDATE`,
    );
    if (!before) throw notFound("GST/HST settings");
    if (before.revision !== data.revision)
      throw conflict("Someone else changed the GST/HST settings. Reload to see their changes.");
    if (data.reviewer_user_id) {
      const member = await tx.maybeOne<{ ok: number }>(sql`
        SELECT 1 AS ok FROM membership WHERE company_id = ${ctx.companyId} AND user_id = ${data.reviewer_user_id} AND status = 'active'`);
      if (!member)
        throw validation("Choose a reviewer from this company's users.", {
          reviewer_user_id: "Choose a current user.",
        });
    }
    const { revision: _r, ...fields } = data;
    const methodChanged =
      before.method !== data.method || before.method_confirmed_on !== data.method_confirmed_on;
    await tx.exec(sql`
      UPDATE company_tax_profile SET legal_name = ${fields.legal_name}, business_name = ${fields.business_name},
        gst_hst_account = ${fields.gst_hst_account}, registration_effective_from = ${fields.registration_effective_from},
        registration_effective_to = ${fields.registration_effective_to}, method = ${fields.method},
        method_confirmed_on = ${fields.method === "unconfirmed" ? null : fields.method_confirmed_on},
        method_confirmed_by = ${fields.method === "unconfirmed" ? null : methodChanged ? ctx.userId : sql`coalesce(method_confirmed_by, ${ctx.userId})`},
        filer_type = ${fields.filer_type}, fiscal_year_end_month = ${fields.fiscal_year_end_month},
        fiscal_year_end_day = ${fields.fiscal_year_end_day}, reviewer_user_id = ${fields.reviewer_user_id},
        retention_years = coalesce(${fields.retention_years}::int, retention_years),
        revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_profile.update",
      entityType: "company_tax_profile",
      entityId: ctx.companyId,
      revision: before.revision + 1,
      details: diff(before as unknown as Record<string, unknown>, fields),
    });
  });
}

/**
 * Turn GST/HST return preparation on or off. Off keeps the sales tax and input tax credit
 * registers and reports; the worksheet, approval, filing and payment records are hidden and
 * refused (also by the database). Periods already locked stay locked.
 */
export async function updateReturnMode(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(
    z.object({
      return_mode: enumField(["app", "external"] as const, "Choose where GST/HST returns are prepared."),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const before = await tx.maybeOne<{ return_mode: ReturnMode; revision: number }>(sql`
      SELECT return_mode, revision FROM company_tax_profile WHERE company_id = ${ctx.companyId} FOR UPDATE`);
    if (!before) throw notFound("GST/HST settings");
    if (before.revision !== data.revision)
      throw conflict("Someone else changed the GST/HST settings. Reload to see their changes.");
    if (before.return_mode === data.return_mode) return { changed: false, mode: data.return_mode };
    await tx.exec(sql`
      UPDATE company_tax_profile SET return_mode = ${data.return_mode}, revision = revision + 1,
        updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_profile.return_mode",
      entityType: "company_tax_profile",
      entityId: ctx.companyId,
      revision: before.revision + 1,
      details: { from: before.return_mode, to: data.return_mode },
    });
    return { changed: true, mode: data.return_mode };
  });
}

// ---------------------------------------------------------------------------
// Filing frequency (dated) and reporting periods
// ---------------------------------------------------------------------------
export interface FrequencyRow {
  id: string;
  frequency: Frequency;
  effective_from: string;
  effective_to: string | null;
  confirmed: boolean;
  note: string | null;
  created_by_name: string | null;
}

export async function listFrequencies(ctx: Ctx, tx: Db = db()) {
  requirePermission(ctx, "tax.configure");
  return tx.many<FrequencyRow>(sql`
    SELECT f.id, f.frequency, f.effective_from, f.effective_to, f.confirmed, f.note, u.name AS created_by_name
    FROM tax_filing_frequency f LEFT JOIN auth_user u ON u.id = f.created_by
    WHERE f.company_id = ${ctx.companyId} ORDER BY f.effective_from DESC`);
}

export async function addFrequency(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(
    z.object({
      frequency: enumField(["monthly", "quarterly", "annual"] as const, "Choose the filing frequency."),
      effective_from: reqDate("Enter the date this frequency starts."),
      confirmed: checkbox,
      note: optText(300),
    }),
    input,
  );
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "tax_frequency.add", requestKey, body: data, actor: ctx.userId },
      async () => {
        await tx.exec(sql`
        UPDATE tax_filing_frequency SET effective_to = ${data.effective_from}
        WHERE company_id = ${ctx.companyId} AND effective_to IS NULL AND effective_from < ${data.effective_from}`);
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO tax_filing_frequency (company_id, frequency, effective_from, confirmed, note, created_by)
        VALUES (${ctx.companyId}, ${data.frequency}, ${data.effective_from}, ${data.confirmed}, ${data.note}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_frequency.add",
          entityType: "tax_filing_frequency",
          entityId: row.id,
          details: data,
        });
        return { id: row.id };
      },
    ),
  );
}

export interface PeriodRow {
  id: string;
  start_date: string;
  end_date: string;
  frequency: Frequency;
  filing_due_date: string;
  payment_due_date: string;
  status: "open" | "locked";
}

export async function listPeriods(ctx: Ctx, tx: Db = db()) {
  requirePermission(ctx, "tax.configure");
  return tx.many<PeriodRow>(sql`
    SELECT id, start_date, end_date, frequency, filing_due_date, payment_due_date, status
    FROM tax_reporting_period WHERE company_id = ${ctx.companyId} ORDER BY start_date`);
}

/**
 * Generates the reporting periods for one fiscal year from the confirmed settings. Periods must
 * follow on from existing ones without a gap; overlaps are refused by the database.
 */
export async function generatePeriods(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(
    z.object({ fiscal_year: z.preprocess((v) => Number(v), z.number().int().min(2000).max(2100)) }),
    input,
  );
  return withTx(async (tx) => {
    const profile = await tx.one<{
      fiscal_year_end_month: number | null;
      fiscal_year_end_day: number | null;
      filer_type: FilerType;
    }>(sql`
      SELECT fiscal_year_end_month, fiscal_year_end_day, filer_type FROM company_tax_profile WHERE company_id = ${ctx.companyId} FOR UPDATE`);
    if (!profile.fiscal_year_end_month || !profile.fiscal_year_end_day) {
      throw validation("Enter the fiscal year-end in the GST/HST settings first.");
    }
    const fyEnd = fiscalYearEnd(data.fiscal_year, profile.fiscal_year_end_month, profile.fiscal_year_end_day);
    let plan;
    try {
      // Use the frequency in effect at the start of the fiscal year.
      const probeStart = planFiscalYear(fyEnd, "annual", profile.filer_type)[0]!.start_date;
      const freq = await tx.maybeOne<{ frequency: Frequency }>(sql`
        SELECT frequency FROM tax_filing_frequency
        WHERE company_id = ${ctx.companyId} AND daterange(effective_from, effective_to) @> ${probeStart}::date`);
      if (!freq) throw validation(`Add the filing frequency that applies from ${probeStart} first.`);
      plan = planFiscalYear(fyEnd, freq.frequency, profile.filer_type);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Automatic periods")) throw validation(e.message);
      throw e;
    }
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_periods.generate",
        requestKey,
        body: { fyEnd },
        actor: ctx.userId,
      },
      async () => {
        const last = await tx.maybeOne<{ end_date: string }>(sql`
        SELECT end_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId} AND start_date < ${plan[0]!.start_date}
        ORDER BY end_date DESC LIMIT 1`);
        if (last && addDays(last.end_date, 1) !== plan[0]!.start_date) {
          throw validation(
            `Periods must follow on without a gap. The last period ends ${last.end_date}; generate the fiscal year that starts ${addDays(last.end_date, 1)} first.`,
          );
        }
        for (const p of plan) {
          await tx.exec(sql`
          INSERT INTO tax_reporting_period (company_id, start_date, end_date, frequency, filing_due_date, payment_due_date, created_by)
          VALUES (${ctx.companyId}, ${p.start_date}, ${p.end_date}, ${p.frequency}, ${p.filing_due_date}, ${p.payment_due_date}, ${ctx.userId})`);
        }
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_periods.generate",
          entityType: "tax_reporting_period",
          details: { fiscal_year_end: fyEnd, count: plan.length, frequency: plan[0]!.frequency },
        });
        return { count: plan.length };
      },
    );
  });
}

export async function updatePeriodDueDates(ctx: Ctx, periodId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(
    z.object({
      filing_due_date: reqDate("Enter the filing deadline."),
      payment_due_date: reqDate("Enter the payment deadline."),
    }),
    input,
  );
  if (!isUuid(periodId)) throw notFound("Reporting period");
  return withTx(async (tx) => {
    const p = await tx.maybeOne<PeriodRow>(sql`
      SELECT * FROM tax_reporting_period WHERE id = ${periodId} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!p) throw notFound("Reporting period");
    if (p.status !== "open") throw validation("Locked periods cannot be changed.");
    if (data.filing_due_date <= p.end_date || data.payment_due_date <= p.end_date) {
      throw validation("Deadlines must be after the period ends.", {
        filing_due_date: "Must be after the period end.",
      });
    }
    await tx.exec(sql`
      UPDATE tax_reporting_period SET filing_due_date = ${data.filing_due_date}, payment_due_date = ${data.payment_due_date}
      WHERE id = ${p.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "tax_period.due_dates",
      entityType: "tax_reporting_period",
      entityId: p.id,
      details: { from: { filing: p.filing_due_date, payment: p.payment_due_date }, to: data },
    });
  });
}

export interface TaxRateRow {
  id: string;
  code: string;
  label: string;
  province: string;
  rate: string;
  effective_from: string;
  effective_to: string | null;
  rule_version: string;
  source_url: string | null;
}

export async function listTaxRates(ctx: Ctx, tx: Db = db()) {
  requirePermission(ctx, "tax.configure");
  return tx.many<TaxRateRow>(sql`
    SELECT id, code, label, province, rate, effective_from, effective_to, rule_version, source_url
    FROM tax_rate WHERE company_id = ${ctx.companyId} ORDER BY code, effective_from DESC`);
}

export async function addTaxRateVersion(
  ctx: Ctx,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(
    z.object({
      code: z.preprocess(
        (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
        z.string().regex(/^[A-Z0-9-]{2,20}$/, "Use letters, digits and dashes."),
      ),
      label: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() : v),
        z.string().min(2, "Enter a label.").max(80),
      ),
      rate_percent: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() : v),
        z.string().regex(/^\d{1,2}(\.\d{1,3})?$/, "Enter a percentage such as 13."),
      ),
      effective_from: reqDate("Enter the date the rate starts."),
      rule_version: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() : v),
        z.string().min(2, "Enter a rule version.").max(40),
      ),
      source_url: optText(400),
    }),
    input,
  );
  const rate = (Number(data.rate_percent) / 100).toFixed(5);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "tax_rate.add", requestKey, body: data, actor: ctx.userId },
      async () => {
        await tx.exec(sql`
        UPDATE tax_rate SET effective_to = ${data.effective_from}
        WHERE company_id = ${ctx.companyId} AND code = ${data.code} AND effective_to IS NULL AND effective_from < ${data.effective_from}`);
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO tax_rate (company_id, code, label, province, rate, effective_from, rule_version, source_url, created_by)
        VALUES (${ctx.companyId}, ${data.code}, ${data.label}, 'ON', ${rate}, ${data.effective_from}, ${data.rule_version},
                ${data.source_url}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_rate.add",
          entityType: "tax_rate",
          entityId: row.id,
          details: { ...data, rate },
        });
        return { id: row.id };
      },
    ),
  );
}

// ---------------------------------------------------------------------------
// Missing setup report (section 5: tax configuration and missing setup report)
// ---------------------------------------------------------------------------
export interface SetupIssue {
  area: "Company" | "GST/HST" | "Drivers" | "Brokers" | "Fleet" | "Rates" | "Users";
  severity: "blocker" | "warning";
  message: string;
  href: string;
}

export async function setupIssues(ctx: Ctx, tx: Db = db()): Promise<SetupIssue[]> {
  const today = todayIn(ctx.timezone);
  const issues: SetupIssue[] = [];
  const company = await tx.one<{
    address_line1: string | null;
    city: string | null;
    postal_code: string | null;
  }>(sql`
    SELECT address_line1, city, postal_code FROM company WHERE id = ${ctx.companyId}`);
  if (!company.address_line1 || !company.city || !company.postal_code) {
    issues.push({
      area: "Company",
      severity: "warning",
      message: "The company address is incomplete (it will print on invoices).",
      href: "/settings/company",
    });
  }
  const p = await tx.one<TaxProfile>(
    sql`SELECT * FROM company_tax_profile WHERE company_id = ${ctx.companyId}`,
  );
  if (!p.gst_hst_account)
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "The GST/HST program account number is missing.",
      href: "/settings/gst-hst",
    });
  if (!p.registration_effective_from)
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "The GST/HST registration effective date is missing.",
      href: "/settings/gst-hst",
    });
  if (p.method === "unconfirmed") {
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message:
        "The GST/HST method (regular or Quick Method) is not confirmed. Live posting will be blocked until it is.",
      href: "/settings/gst-hst",
    });
  } else if (p.method === "quick") {
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message:
        "Quick Method selected: regular-method results are disabled for this company. Resolve the calculation approach with your accountant before launch.",
      href: "/settings/gst-hst",
    });
  }
  if (!p.fiscal_year_end_month)
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "The fiscal year-end is missing.",
      href: "/settings/gst-hst",
    });
  if (!p.reviewer_user_id && p.return_mode === "app")
    issues.push({
      area: "GST/HST",
      severity: "warning",
      message: "No GST/HST reviewer is assigned.",
      href: "/settings/gst-hst",
    });
  const freq = await tx.maybeOne<{ confirmed: boolean }>(sql`
    SELECT confirmed FROM tax_filing_frequency WHERE company_id = ${ctx.companyId}
      AND daterange(effective_from, effective_to) @> ${today}::date`);
  if (!freq)
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "No filing frequency covers today.",
      href: "/settings/gst-hst",
    });
  else if (!freq.confirmed)
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "The filing frequency is not confirmed. Do not guess it — check the CRA account.",
      href: "/settings/gst-hst",
    });
  const periods = await tx.many<{ start_date: string; end_date: string }>(sql`
    SELECT start_date, end_date FROM tax_reporting_period WHERE company_id = ${ctx.companyId}`);
  if (!periods.some((x) => x.start_date <= today && x.end_date >= today)) {
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: "No reporting period covers today. Generate the periods for this fiscal year.",
      href: "/settings/gst-hst",
    });
  }
  for (const g of findGaps(periods)) {
    issues.push({
      area: "GST/HST",
      severity: "blocker",
      message: `Reporting periods have a gap from ${g.from} to ${g.to}.`,
      href: "/settings/gst-hst",
    });
  }
  const payees = await tx.many<{
    type: "driver" | "broker";
    id: string;
    name: string;
    status: string | null;
    verified_on: string | null;
  }>(sql`
    SELECT 'driver' AS type, d.id, d.display_name AS name, r.status, r.verified_on FROM driver d
    LEFT JOIN payee_tax_registration r ON r.driver_id = d.id AND daterange(r.effective_from, r.effective_to) @> ${today}::date
    WHERE d.company_id = ${ctx.companyId} AND d.status = 'active'
    UNION ALL
    SELECT 'broker', b.id, b.display_name, r.status, r.verified_on FROM broker b
    LEFT JOIN payee_tax_registration r ON r.broker_id = b.id AND daterange(r.effective_from, r.effective_to) @> ${today}::date
    WHERE b.company_id = ${ctx.companyId} AND b.status = 'active'
    ORDER BY 1, 3`);
  for (const x of payees) {
    const area = x.type === "driver" ? "Drivers" : "Brokers";
    const href = `/${x.type}s/${x.id}`;
    if (!x.status || x.status === "unknown") {
      issues.push({
        area,
        severity: "warning",
        message: `${x.name}: GST/HST registration status is unknown.`,
        href,
      });
    } else if (x.status === "registered" && !x.verified_on) {
      issues.push({
        area,
        severity: "warning",
        message: `${x.name}: GST/HST number has not been verified.`,
        href,
      });
    }
  }
  const unassigned = await tx.many<{ id: string; unit_number: string | null }>(sql`
    SELECT t.id, (SELECT unit_number FROM truck_unit_number n WHERE n.truck_id = t.id AND n.valid_to IS NULL LIMIT 1) AS unit_number
    FROM truck t WHERE t.company_id = ${ctx.companyId} AND t.status = 'active' AND t.ownership = 'brokered'
      AND NOT EXISTS (SELECT 1 FROM truck_assignment a WHERE a.truck_id = t.id AND a.valid_during @> now())
    ORDER BY 2`);
  // Company trucks need no default driver: each ticket names who drove.
  for (const t of unassigned) {
    issues.push({
      area: "Fleet",
      severity: "warning",
      message: `Brokered truck ${t.unit_number ?? "?"} has no current broker assignment.`,
      href: `/fleet/${t.id}?tab=assignments`,
    });
  }
  if (ctx.permissions.has("rates.view")) {
    const noCustomerRate = await tx.many<{ id: string; name: string }>(sql`
      SELECT c.id, c.name FROM customer c WHERE c.company_id = ${ctx.companyId} AND c.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM customer_rate r WHERE r.customer_id = c.id AND daterange(r.effective_from, r.effective_to) @> ${today}::date)
      ORDER BY c.name`);
    for (const c of noCustomerRate) {
      issues.push({
        area: "Rates",
        severity: "warning",
        message: `${c.name}: no current customer rate.`,
        href: `/settings/rates?customer=${c.id}`,
      });
    }
    const noPayRate = await tx.many<{ type: string; id: string; name: string }>(sql`
      SELECT 'driver' AS type, d.id, d.display_name AS name FROM driver d WHERE d.company_id = ${ctx.companyId} AND d.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM payee_rate r WHERE r.driver_id = d.id AND daterange(r.effective_from, r.effective_to) @> ${today}::date)
      UNION ALL
      SELECT 'broker', b.id, b.display_name FROM broker b WHERE b.company_id = ${ctx.companyId} AND b.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM payee_rate r WHERE r.broker_id = b.id AND daterange(r.effective_from, r.effective_to) @> ${today}::date)
      ORDER BY 1, 3`);
    for (const x of noPayRate) {
      issues.push({
        area: "Rates",
        severity: "warning",
        message: `${x.name}: no current pay rate.`,
        href: `/settings/rates?tab=pay`,
      });
    }
  }
  return issues;
}

/** Setup checklist for a new company (shown on Overview until complete). */
export async function setupChecklist(ctx: Ctx, tx: Db = db()) {
  const c = await tx.one<{
    has_address: boolean;
    has_tax: boolean;
    has_periods: boolean;
    users: number;
    customers: number;
    payees: number;
    trucks: number;
    rates: number;
  }>(sql`
    SELECT
      (co.address_line1 IS NOT NULL AND co.city IS NOT NULL) AS has_address,
      (p.gst_hst_account IS NOT NULL AND p.method <> 'unconfirmed') AS has_tax,
      EXISTS (SELECT 1 FROM tax_reporting_period x WHERE x.company_id = co.id) AS has_periods,
      (SELECT count(*)::int FROM membership m WHERE m.company_id = co.id AND m.status = 'active') AS users,
      (SELECT count(*)::int FROM customer x WHERE x.company_id = co.id) AS customers,
      (SELECT count(*)::int FROM driver x WHERE x.company_id = co.id) + (SELECT count(*)::int FROM broker x WHERE x.company_id = co.id) AS payees,
      (SELECT count(*)::int FROM truck x WHERE x.company_id = co.id) AS trucks,
      (SELECT count(*)::int FROM customer_rate x WHERE x.company_id = co.id) AS rates
    FROM company co JOIN company_tax_profile p ON p.company_id = co.id WHERE co.id = ${ctx.companyId}`);
  return [
    { label: "Company details and address", done: c.has_address, href: "/settings/company" },
    { label: "GST/HST account and method", done: c.has_tax, href: "/settings/gst-hst" },
    { label: "GST/HST reporting periods", done: c.has_periods, href: "/settings/gst-hst" },
    { label: "Add the people who use the app", done: c.users > 1, href: "/settings/users" },
    { label: "Add customers", done: c.customers > 0, href: "/customers" },
    { label: "Add drivers and brokers", done: c.payees > 0, href: "/drivers" },
    { label: "Add trucks", done: c.trucks > 0, href: "/fleet" },
    { label: "Add customer rates", done: c.rates > 0, href: "/settings/rates" },
  ];
}

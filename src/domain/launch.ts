import { z } from "zod";
import { addDays, compareDates, formatDate, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { centsOf } from "@/lib/money";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { conflict, validation } from "@/server/errors";
import { parseInput, reqText } from "@/server/validation";
import { backupStatus, type BackupStatus } from "./backups";
import { openingStatus } from "./openingBalances";
import { appliedByLine, appliedByReceipt } from "./receipts";
import { setupIssues } from "./tax";

/**
 * L03–L05 · Launch: the cutover date, what the app checks by itself, what people sign off,
 * who owns each kind of open item, the go-live authorization, and the daily reconciliation
 * through the first reporting period.
 *
 * Going live records an authorization; it does not switch posting on or off. Every record the
 * app keeps is real from the start, so rehearsals belong in the demo company.
 */

export type LaunchStatus = "setup" | "live";

export interface LaunchRow {
  cutover_date: string | null;
  status: LaunchStatus;
  live_at: Date | null;
  live_by_name: string | null;
  live_note: string | null;
  checklist_hidden_at: Date | null;
  revision: number;
}

export async function getLaunch(companyId: string, tx: Db = db()): Promise<LaunchRow> {
  const r = await tx.maybeOne<LaunchRow>(sql`
    SELECT l.cutover_date, l.status, l.live_at, u.name AS live_by_name, l.live_note, l.checklist_hidden_at, l.revision
    FROM company_launch l LEFT JOIN auth_user u ON u.id = l.live_by WHERE l.company_id = ${companyId}`);
  return (
    r ?? {
      cutover_date: null,
      status: "setup",
      live_at: null,
      live_by_name: null,
      live_note: null,
      checklist_hidden_at: null,
      revision: 0,
    }
  );
}

async function lockLaunch(tx: Db, companyId: string) {
  await tx.exec(sql`
    INSERT INTO company_launch (company_id) VALUES (${companyId}) ON CONFLICT (company_id) DO NOTHING`);
  return tx.one<{ cutover_date: string | null; status: LaunchStatus; revision: number }>(sql`
    SELECT cutover_date, status, revision FROM company_launch WHERE company_id = ${companyId} FOR UPDATE`);
}

// ---------------------------------------------------------------------------
// Sign-offs: business review, accountant validation, external filing and deployment.
// ---------------------------------------------------------------------------
export type SignoffGroup = "business" | "accountant" | "filing" | "deployment";
export type SignoffOutcome = "done" | "not_applicable" | "reopened";

export const SIGNOFF_GROUP_LABEL: Record<SignoffGroup, string> = {
  business: "Business review",
  accountant: "Accountant validation",
  filing: "External filing",
  deployment: "Actual deployment",
};

export interface SignoffDef {
  item: string;
  group: SignoffGroup;
  phase: "before" | "after";
  label: string;
  detail: string;
  /** Needed before going live. */
  required: boolean;
}

export const SIGNOFFS: SignoffDef[] = [
  {
    item: "sample_documents",
    group: "business",
    phase: "before",
    required: true,
    label: "Sample invoice and receipt checked",
    detail:
      "Issue a sample invoice and post a sample receipt in the demo company. Check the PDF, numbers, terms, GST/HST and totals look right for your customers.",
  },
  {
    item: "parallel_rehearsal",
    group: "business",
    phase: "before",
    required: true,
    label: "Parallel rehearsal with no unexplained differences",
    detail:
      "Enter one recent week or month in the demo company as well as your current system. Compare invoices, receipts, pay and GST/HST. Write down every difference and why.",
  },
  {
    item: "training",
    group: "business",
    phase: "before",
    required: true,
    label: "People trained on their own tasks",
    detail: "Office clerks, reviewers and finance have each done their own steps in the demo company.",
  },
  {
    item: "restore_rehearsed",
    group: "business",
    phase: "before",
    required: true,
    label: "Restore and rollback rehearsed",
    detail:
      "Follow Settings → Backups: run the restore check, read the restore and rollback steps, and confirm who would do them.",
  },
  {
    item: "opening_none",
    group: "business",
    phase: "before",
    required: false,
    label: "No opening balances to bring in",
    detail:
      "Only if nothing was open at cutover: no unpaid invoices, no unapplied money and no unpaid driver or broker pay. Otherwise import them.",
  },
  {
    item: "accountant_validation",
    group: "accountant",
    phase: "before",
    required: true,
    label: "Accountant checked opening balances and settings",
    detail:
      "Your accountant compared the opening invoices, unapplied money and pay owing with the previous system, and checked the GST/HST settings and a sample report.",
  },
  {
    item: "cra_details",
    group: "accountant",
    phase: "before",
    required: true,
    label: "GST/HST method and filing frequency confirmed",
    detail:
      "The method, filing frequency and reporting periods match the CRA account (My Business Account or your accountant).",
  },
  {
    item: "first_invoice_checked",
    group: "business",
    phase: "after",
    required: false,
    label: "First live invoice checked",
    detail: "Open the first invoice issued after going live and check it before or after it is sent.",
  },
  {
    item: "first_receipt_checked",
    group: "business",
    phase: "after",
    required: false,
    label: "First live receipt checked",
    detail: "Check the first receipt posted after going live against the bank deposit.",
  },
  {
    item: "first_bill_checked",
    group: "business",
    phase: "after",
    required: false,
    label: "First live driver or broker bill checked",
    detail: "Check the first bill approved after going live against the tickets and pay rates.",
  },
  {
    item: "first_filing",
    group: "filing",
    phase: "after",
    required: false,
    label: "First GST/HST return filed outside the app",
    detail:
      "File the first return yourself in CRA My Business Account or through your accountant, then record the filing in GST/HST. The app never files.",
  },
  {
    item: "deployment",
    group: "deployment",
    phase: "before",
    required: false,
    label: "Hosting approved and set up",
    detail:
      "The app runs on this computer. Moving it to hosted servers needs your written approval of the monthly cost and setup (see infra/RUNBOOK.md). Until then, keep the daily backups.",
  },
];

const SIGNOFF_ITEMS = new Set(SIGNOFFS.map((s) => s.item));

export interface SignoffState {
  def: SignoffDef;
  outcome: SignoffOutcome | null;
  note: string | null;
  signed_by_name: string | null;
  signed_at: Date | null;
  history: Array<{ outcome: SignoffOutcome; note: string | null; signed_by_name: string; signed_at: Date }>;
}

async function signoffStates(tx: Db, companyId: string): Promise<SignoffState[]> {
  const rows = await tx.many<{
    item: string;
    outcome: SignoffOutcome;
    note: string | null;
    signed_by_name: string;
    signed_at: Date;
  }>(sql`
    SELECT s.item, s.outcome, s.note, u.name AS signed_by_name, s.signed_at
    FROM launch_signoff s JOIN auth_user u ON u.id = s.signed_by
    WHERE s.company_id = ${companyId} ORDER BY s.signed_at DESC`);
  return SIGNOFFS.map((def) => {
    const history = rows.filter((r) => r.item === def.item);
    const latest = history[0];
    const live = latest && latest.outcome !== "reopened" ? latest : null;
    return {
      def,
      outcome: live?.outcome ?? null,
      note: live?.note ?? null,
      signed_by_name: live?.signed_by_name ?? null,
      signed_at: live?.signed_at ?? null,
      history: history.map(({ outcome, note, signed_by_name, signed_at }) => ({
        outcome,
        note,
        signed_by_name,
        signed_at,
      })),
    };
  });
}

export async function signOff(ctx: Ctx, input: { item: unknown; outcome: unknown; note?: unknown }) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      item: z.string().refine((v) => SIGNOFF_ITEMS.has(v), "Unknown check."),
      outcome: z.enum(["done", "not_applicable", "reopened"], { error: "Choose an outcome." }),
      note: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() || null : null),
        z.string().max(1000).nullable(),
      ),
    }),
    input,
  );
  if (data.outcome !== "done" && !data.note) {
    throw validation(
      data.outcome === "reopened" ? "Say why it is being reopened." : "Say why this does not apply.",
      { note: "Enter a note." },
    );
  }
  return withTx(async (tx) => {
    await lockLaunch(tx, ctx.companyId);
    const def = SIGNOFFS.find((s) => s.item === data.item)!;
    await tx.exec(sql`
      INSERT INTO launch_signoff (company_id, item, outcome, note, signed_by)
      VALUES (${ctx.companyId}, ${data.item}, ${data.outcome}, ${data.note}, ${ctx.userId})`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: `launch.signoff.${data.outcome}`,
      entityType: "launch_signoff",
      entityId: ctx.companyId,
      reason: data.note,
      details: { item: data.item, label: def.label },
    });
  });
}

// ---------------------------------------------------------------------------
// Owners of open items after launch.
// ---------------------------------------------------------------------------
export const OWNER_AREAS = [
  "tax_items",
  "unpaid_work",
  "unmatched_receipts",
  "backups",
  "period_close",
] as const;
export type OwnerArea = (typeof OWNER_AREAS)[number];
export const OWNER_AREA_LABEL: Record<OwnerArea, { label: string; detail: string }> = {
  tax_items: {
    label: "Unresolved GST/HST items",
    detail: "Flagged tax events, unclassified money and blockers.",
  },
  unpaid_work: { label: "Unpaid work", detail: "Approved tickets not invoiced, and overdue invoices." },
  unmatched_receipts: { label: "Unmatched receipts", detail: "Money received but not applied to tickets." },
  backups: { label: "Backups", detail: "Daily backups, monthly restore checks and the off-site copy." },
  period_close: { label: "Period close", detail: "Reviewing and locking each GST/HST period." },
};

export async function setOwner(ctx: Ctx, input: { area: unknown; user_id: unknown }) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      area: z.enum(OWNER_AREAS, { error: "Choose an area." }),
      user_id: reqText("Choose a person.", 100),
    }),
    input,
  );
  return withTx(async (tx) => {
    const member = await tx.maybeOne<{ name: string }>(sql`
      SELECT u.name FROM membership m JOIN auth_user u ON u.id = m.user_id
      WHERE m.company_id = ${ctx.companyId} AND m.user_id = ${data.user_id} AND m.status = 'active'`);
    if (!member)
      throw validation("Choose an active person in this company.", { user_id: "Choose a person." });
    await tx.exec(sql`
      INSERT INTO launch_owner (company_id, area, user_id, set_by)
      VALUES (${ctx.companyId}, ${data.area}, ${data.user_id}, ${ctx.userId})
      ON CONFLICT (company_id, area) DO UPDATE SET user_id = EXCLUDED.user_id, set_by = EXCLUDED.set_by, set_at = now()`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "launch.owner",
      entityType: "company_launch",
      entityId: ctx.companyId,
      details: { area: data.area, owner: member.name },
    });
  });
}

// ---------------------------------------------------------------------------
// Cutover date
// ---------------------------------------------------------------------------
export async function setCutoverDate(ctx: Ctx, input: { cutover_date: unknown; revision: unknown }) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      cutover_date: z.iso.date({ error: "Enter the cutover date." }),
      revision: z.preprocess((v) => Number(v), z.number().int().min(0)),
    }),
    input,
  );
  return withTx(async (tx) => {
    const l = await lockLaunch(tx, ctx.companyId);
    if (l.revision !== Math.max(1, data.revision)) {
      throw conflict("The launch settings changed after you opened them. Reload and try again.");
    }
    if (l.status === "live") throw validation("The company is live. The cutover date can no longer change.");
    const posted = await tx.maybeOne<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM opening_batch WHERE company_id = ${ctx.companyId}`);
    if (posted && posted.n > 0 && l.cutover_date !== data.cutover_date) {
      throw validation(
        "Opening balances were already posted for this cutover date. It can no longer change.",
      );
    }
    const today = todayIn(ctx.timezone);
    if (compareDates(data.cutover_date, addDays(today, 366)) > 0) {
      throw validation("Choose a cutover date within the next year.", { cutover_date: "Too far ahead." });
    }
    await tx.exec(sql`
      UPDATE company_launch SET cutover_date = ${data.cutover_date}, revision = revision + 1, updated_at = now(),
        updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "launch.cutover",
      entityType: "company_launch",
      entityId: ctx.companyId,
      revision: l.revision + 1,
      details: { from: l.cutover_date, to: data.cutover_date },
    });
  });
}

// ---------------------------------------------------------------------------
// Automated checks
// ---------------------------------------------------------------------------
export interface AutoCheck {
  key: string;
  label: string;
  ok: boolean;
  required: boolean;
  detail: string;
  href: string;
}

export async function automatedChecks(
  ctx: Ctx,
  tx: Db = db(),
  pre?: { backups?: BackupStatus; launch?: LaunchRow },
): Promise<AutoCheck[]> {
  const today = todayIn(ctx.timezone);
  const [issues, counts, dupes, backups, launch, opening, signoffs, owners, period] = await Promise.all([
    setupIssues(ctx, tx),
    tx.one<{
      customers: number;
      drivers: number;
      brokers: number;
      own: number;
      brokered: number;
      sites: number;
      jobs: number;
      rates: number;
      pay_rates: number;
      members: number;
      finance: number;
    }>(sql`
      SELECT
        (SELECT count(*)::int FROM customer WHERE company_id = ${ctx.companyId} AND status = 'active') AS customers,
        (SELECT count(*)::int FROM driver WHERE company_id = ${ctx.companyId} AND status = 'active') AS drivers,
        (SELECT count(*)::int FROM broker WHERE company_id = ${ctx.companyId} AND status = 'active') AS brokers,
        (SELECT count(*)::int FROM truck WHERE company_id = ${ctx.companyId} AND status = 'active' AND ownership = 'own') AS own,
        (SELECT count(*)::int FROM truck WHERE company_id = ${ctx.companyId} AND status = 'active' AND ownership = 'brokered') AS brokered,
        (SELECT count(*)::int FROM site WHERE company_id = ${ctx.companyId}) AS sites,
        (SELECT count(*)::int FROM job WHERE company_id = ${ctx.companyId}) AS jobs,
        (SELECT count(*)::int FROM customer_rate WHERE company_id = ${ctx.companyId}) AS rates,
        (SELECT count(*)::int FROM payee_rate WHERE company_id = ${ctx.companyId}) AS pay_rates,
        (SELECT count(*)::int FROM membership WHERE company_id = ${ctx.companyId} AND status = 'active') AS members,
        (SELECT count(DISTINCT m.id)::int FROM membership m JOIN membership_role r ON r.membership_id = m.id
          WHERE m.company_id = ${ctx.companyId} AND m.status = 'active' AND r.role IN ('finance', 'administrator')) AS finance`),
    tx.many<{ kind: string; name: string; n: number }>(sql`
      SELECT 'customer' AS kind, lower(btrim(name)) AS name, count(*)::int AS n FROM customer
        WHERE company_id = ${ctx.companyId} AND status = 'active' GROUP BY 2 HAVING count(*) > 1
      UNION ALL
      SELECT 'driver', lower(btrim(display_name)), count(*)::int FROM driver
        WHERE company_id = ${ctx.companyId} AND status = 'active' GROUP BY 2 HAVING count(*) > 1
      UNION ALL
      SELECT 'broker', lower(btrim(display_name)), count(*)::int FROM broker
        WHERE company_id = ${ctx.companyId} AND status = 'active' GROUP BY 2 HAVING count(*) > 1`),
    pre?.backups ? Promise.resolve(pre.backups) : backupStatus(tx),
    pre?.launch ? Promise.resolve(pre.launch) : getLaunch(ctx.companyId, tx),
    openingStatus(ctx, tx),
    signoffStates(tx, ctx.companyId),
    tx.many<{ area: string }>(sql`
      SELECT o.area FROM launch_owner o JOIN membership m ON m.user_id = o.user_id AND m.company_id = o.company_id
      WHERE o.company_id = ${ctx.companyId} AND m.status = 'active'`),
    tx.maybeOne<{ status: string }>(sql`
      SELECT status FROM tax_reporting_period
      WHERE company_id = ${ctx.companyId} AND ${today}::date BETWEEN start_date AND end_date`),
  ]);
  const blockers = issues.filter((i) => i.severity === "blocker");
  const companyBlockers = blockers.filter((i) => i.area === "Company");
  const taxBlockers = blockers.filter((i) => i.area === "GST/HST");
  const otherBlockers = blockers.filter((i) => i.area !== "Company" && i.area !== "GST/HST");
  const openingNone = signoffs.find((s) => s.def.item === "opening_none")?.outcome === "done";
  const ownersSet = new Set(owners.map((o) => o.area));
  const missingOwners = OWNER_AREAS.filter((a) => !ownersSet.has(a));
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  return [
    {
      key: "company",
      label: "Company details",
      ok: companyBlockers.length === 0,
      required: true,
      detail: companyBlockers.length
        ? companyBlockers.map((b) => b.message).join(" ")
        : "Legal name and address are set.",
      href: "/settings/company",
    },
    {
      key: "gst",
      label: "GST/HST settings",
      ok: taxBlockers.length === 0,
      required: true,
      detail: taxBlockers.length
        ? taxBlockers.map((b) => b.message).join(" ")
        : "Account, method and rates are set.",
      href: "/settings/gst-hst",
    },
    {
      key: "period",
      label: "Open GST/HST period for today",
      ok: period?.status === "open",
      required: true,
      detail: period
        ? period.status === "open"
          ? "Today's sales can be recorded."
          : "Today's period is locked."
        : "No reporting period covers today. Generate this year's periods.",
      href: "/settings/gst-hst",
    },
    {
      key: "people",
      label: "People and roles",
      ok: counts.members > 1 && counts.finance > 0,
      required: false,
      detail:
        counts.members > 1
          ? `${plural(counts.members, "person", "people")} can sign in; ${plural(counts.finance, "has", "have")} Finance or Administrator rights.`
          : "Only one person can sign in. Add the people who enter, review and bill work.",
      href: "/settings/users",
    },
    {
      key: "directory",
      label: "Customers, drivers and brokers",
      ok: counts.customers > 0 && counts.drivers + counts.brokers > 0,
      required: true,
      detail: `${plural(counts.customers, "customer")}, ${plural(counts.drivers, "driver")}, ${plural(counts.brokers, "broker")}.`,
      href: "/settings/imports",
    },
    {
      key: "fleet",
      label: "Trucks",
      ok: counts.own + counts.brokered > 0,
      required: true,
      detail: `${plural(counts.own, "company truck")} and ${plural(counts.brokered, "brokered truck")}.${counts.own > 0 && counts.brokered > 0 ? "" : " Add both kinds if you use both."}`,
      href: "/fleet",
    },
    {
      key: "sites_jobs",
      label: "Sites and jobs",
      ok: counts.sites > 0,
      required: false,
      detail: `${plural(counts.sites, "site")} and ${plural(counts.jobs, "job")}. Optional, but invoices read better with them.`,
      href: "/settings/imports",
    },
    {
      key: "rates",
      label: "Customer and pay rates",
      ok: counts.rates > 0 && counts.pay_rates > 0,
      required: true,
      detail: `${plural(counts.rates, "customer rate")} and ${plural(counts.pay_rates, "pay rate")}.`,
      href: "/settings/rates",
    },
    {
      key: "duplicates",
      label: "No duplicate names",
      ok: dupes.length === 0,
      required: true,
      detail: dupes.length
        ? `Same name used more than once: ${dupes.map((d) => `${d.kind} "${d.name}" (${d.n})`).join(", ")}. Rename or archive one.`
        : "Every active customer, driver and broker has its own name.",
      href: "/customers",
    },
    {
      key: "other_setup",
      label: "Other setup problems",
      ok: otherBlockers.length === 0,
      required: true,
      detail: otherBlockers.length ? otherBlockers.map((b) => b.message).join(" ") : "None found.",
      href: "/",
    },
    {
      key: "cutover",
      label: "Cutover date",
      ok: launch.cutover_date !== null,
      required: true,
      detail: launch.cutover_date
        ? `The app keeps the records from ${formatDate(launch.cutover_date)}. Earlier open items come in as opening balances.`
        : "Choose the day the app takes over from the previous system.",
      href: "/settings/launch#cutover",
    },
    {
      key: "opening",
      label: "Opening balances",
      ok: openingNone || (opening.batches > 0 && opening.unverified === 0),
      required: true,
      detail: openingNone
        ? "Signed off: nothing was open at cutover."
        : opening.batches === 0
          ? "Import what was still open at cutover, or sign off that nothing was."
          : opening.unverified > 0
            ? `${plural(opening.unverified, "batch", "batches")} not yet checked against the previous system.`
            : `${plural(opening.tickets, "ticket")} brought in and checked.`,
      href: "/settings/launch/opening",
    },
    {
      key: "backup",
      label: "Recent backup",
      ok: backups.backupFresh,
      required: true,
      detail: backups.lastBackup
        ? `Last backup ${backups.backupAgeHours} hours ago (${backups.lastBackup.backup_name}).`
        : "No backup has been recorded yet.",
      href: "/settings/backups",
    },
    {
      key: "restore_check",
      label: "Restore check in the last 30 days",
      ok: backups.restoreCheckFresh,
      required: true,
      detail: backups.lastRestoreCheck
        ? `Last restore check passed on ${formatDate(new Date(backups.lastRestoreCheck.recorded_at).toISOString().slice(0, 10))}.`
        : "Run the restore check to prove a backup can be restored.",
      href: "/settings/backups",
    },
    {
      key: "owners",
      label: "Owners for open items",
      ok: missingOwners.length === 0,
      required: true,
      detail: missingOwners.length
        ? `No owner yet for: ${missingOwners.map((a) => OWNER_AREA_LABEL[a].label.toLowerCase()).join(", ")}.`
        : "Every kind of open item has someone responsible.",
      href: "/settings/launch#owners",
    },
  ];
}

// ---------------------------------------------------------------------------
// Daily reconciliation (L05)
// ---------------------------------------------------------------------------
export interface DailyFigure {
  key: "open_invoices" | "unapplied" | "bills_owing" | "tax_period";
  label: string;
  aLabel: string;
  bLabel: string;
  a: number;
  b: number;
  difference: number;
}

export async function dailyFigures(ctx: Ctx, date: string, tx: Db = db()): Promise<DailyFigure[]> {
  const c = ctx.companyId;
  const tz = ctx.timezone;
  const [inv, cash, bills, tax] = await Promise.all([
    tx.one<{ by_invoice: string; by_line: string }>(sql`
      WITH live AS (
        SELECT i.id, i.gross_cents FROM invoice i
        WHERE i.company_id = ${c} AND i.status IN ('issued', 'credited') AND i.invoice_date <= ${date}::date
          AND NOT EXISTS (SELECT 1 FROM credit_note n WHERE n.invoice_id = i.id AND n.credit_date <= ${date}::date)
      ),
      paid AS (
        SELECT a.invoice_id, sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v
                 WHERE v.allocation_id = a.id AND v.reversed_on <= ${date}::date), 0)) AS applied
        FROM receipt_allocation a WHERE a.company_id = ${c} AND a.applied_on <= ${date}::date GROUP BY a.invoice_id
      )
      SELECT
        coalesce((SELECT sum(live.gross_cents - coalesce(paid.applied, 0)) FROM live LEFT JOIN paid ON paid.invoice_id = live.id), 0)::text AS by_invoice,
        coalesce((SELECT sum(l.gross_cents - coalesce(ap.applied, 0)) FROM invoice_line l
                  JOIN live ON live.id = l.invoice_id
                  LEFT JOIN ${appliedByLine(c, date)} ap ON ap.invoice_line_id = l.id
                  WHERE l.status IN ('issued', 'credited')), 0)::text AS by_line`),
    tx.one<{ by_receipt: string; by_total: string }>(sql`
      WITH r AS (
        SELECT id, amount_cents FROM receipt
        WHERE company_id = ${c} AND received_on <= ${date}::date AND (reversed_on IS NULL OR reversed_on > ${date}::date)
      )
      SELECT
        coalesce((SELECT sum(r.amount_cents - coalesce(x.applied, 0)) FROM r LEFT JOIN ${appliedByReceipt(c, date)} x ON x.receipt_id = r.id), 0)::text AS by_receipt,
        (coalesce((SELECT sum(amount_cents) FROM r), 0)
          - coalesce((SELECT sum(a.amount_cents) FROM receipt_allocation a JOIN r ON r.id = a.receipt_id WHERE a.applied_on <= ${date}::date), 0)
          + coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v JOIN receipt_allocation a ON a.id = v.allocation_id
                      JOIN r ON r.id = a.receipt_id WHERE a.applied_on <= ${date}::date AND v.reversed_on <= ${date}::date), 0))::text AS by_total`),
    tx.one<{ by_bill: string; by_line: string }>(sql`
      WITH owing AS (
        SELECT b.id, b.approved_gross_cents FROM bill b
        WHERE b.company_id = ${c} AND b.status IN ('approved', 'settled')
          AND (b.approved_at AT TIME ZONE ${tz})::date <= ${date}::date
          AND NOT EXISTS (SELECT 1 FROM bill_settlement s WHERE s.bill_id = b.id AND s.corrected_at IS NULL
                          AND s.settled_on <= ${date}::date)
      )
      SELECT coalesce((SELECT sum(approved_gross_cents) FROM owing), 0)::text AS by_bill,
             coalesce((SELECT sum(l.gross_cents) FROM bill_line l JOIN owing ON owing.id = l.bill_id
                       WHERE l.status = 'active'), 0)::text AS by_line`),
    tx.maybeOne<{ start_date: string; by_document: string; by_register: string }>(sql`
      WITH p AS (
        SELECT id, start_date FROM tax_reporting_period
        WHERE company_id = ${c} AND ${date}::date BETWEEN start_date AND end_date
      )
      SELECT p.start_date,
        (coalesce((SELECT sum(l.tax_cents - l.reported_before_tax_cents) FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
                   WHERE i.company_id = ${c} AND i.status IN ('issued', 'credited') AND l.status IN ('issued', 'credited')
                     AND i.invoice_date BETWEEN p.start_date AND ${date}::date), 0)
         - coalesce((SELECT sum(n.tax_cents) FROM credit_note n
                     WHERE n.company_id = ${c} AND n.credit_date BETWEEN p.start_date AND ${date}::date), 0))::text AS by_document,
        coalesce((SELECT sum(e.tax_cents) FROM sales_tax_event e
                  WHERE e.company_id = ${c} AND e.event_type IN ('invoice_issued', 'credit_note')
                    AND e.tax_date BETWEEN p.start_date AND ${date}::date), 0)::text AS by_register
      FROM p`),
  ]);
  const fig = (
    key: DailyFigure["key"],
    label: string,
    aLabel: string,
    bLabel: string,
    a: string,
    b: string,
  ): DailyFigure => {
    const x = centsOf(a);
    const y = centsOf(b);
    return { key, label, aLabel, bLabel, a: x, b: y, difference: Math.abs(x - y) };
  };
  return [
    fig(
      "open_invoices",
      "Owed by customers",
      "Invoice totals less money applied",
      "Ticket lines less money applied",
      inv.by_invoice,
      inv.by_line,
    ),
    fig(
      "unapplied",
      "Money received, not yet applied",
      "Receipt by receipt",
      "All receipts less all applied",
      cash.by_receipt,
      cash.by_total,
    ),
    fig(
      "bills_owing",
      "Approved bills not yet paid",
      "Bill totals",
      "Bill lines",
      bills.by_bill,
      bills.by_line,
    ),
    fig(
      "tax_period",
      tax ? `GST/HST on sales since ${formatDate(tax.start_date)}` : "GST/HST on sales this period",
      "Invoices less credit notes",
      "Sales tax register",
      tax?.by_document ?? "0",
      tax?.by_register ?? "0",
    ),
  ];
}

export async function recordDailyReconciliation(ctx: Ctx, input: { check_date: unknown; note?: unknown }) {
  requirePermission(ctx, "period.close");
  const data = parseInput(
    z.object({
      check_date: z.iso.date({ error: "Choose the date." }),
      note: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() || null : null),
        z.string().max(1000).nullable(),
      ),
    }),
    input,
  );
  const today = todayIn(ctx.timezone);
  if (compareDates(data.check_date, today) > 0)
    throw validation("You can only reconcile today or earlier days.");
  return withTx(async (tx) => {
    const l = await lockLaunch(tx, ctx.companyId);
    if (!l.cutover_date) throw validation("Set the cutover date first.");
    if (compareDates(data.check_date, l.cutover_date) < 0) {
      throw validation("Reconcile days from the cutover date onwards.");
    }
    const exists = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM daily_reconciliation WHERE company_id = ${ctx.companyId} AND check_date = ${data.check_date}`);
    if (exists) throw validation(`${formatDate(data.check_date)} was already reconciled.`);
    const figures = await dailyFigures(ctx, data.check_date, tx);
    const difference = figures.reduce((s, f) => s + f.difference, 0);
    if (difference > 0 && !data.note) {
      throw validation("The figures do not agree. Explain the difference before saving.", {
        note: "Explain the difference.",
      });
    }
    const row = await tx.one<{ id: string }>(sql`
      INSERT INTO daily_reconciliation (company_id, check_date, figures, difference_cents, note, recorded_by)
      VALUES (${ctx.companyId}, ${data.check_date}, ${JSON.stringify(figures)}::jsonb, ${difference}, ${data.note},
        ${ctx.userId})
      RETURNING id`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "launch.daily_reconciliation",
      entityType: "daily_reconciliation",
      entityId: row.id,
      reason: data.note,
      details: { check_date: data.check_date, difference_cents: difference },
    });
    return { id: row.id, difference };
  });
}

export interface ReconciliationRow {
  id: string;
  check_date: string;
  difference_cents: string;
  note: string | null;
  recorded_by_name: string;
  recorded_at: Date;
}

async function reconciliations(tx: Db, companyId: string) {
  return tx.many<ReconciliationRow>(sql`
    SELECT d.id, d.check_date, d.difference_cents::text, d.note, u.name AS recorded_by_name, d.recorded_at
    FROM daily_reconciliation d JOIN auth_user u ON u.id = d.recorded_by
    WHERE d.company_id = ${companyId} ORDER BY d.check_date DESC LIMIT 120`);
}

// ---------------------------------------------------------------------------
// Going live and the checks after it
// ---------------------------------------------------------------------------
export interface FirstDocument {
  kind: "invoice" | "receipt" | "bill";
  label: string;
  id: string | null;
  number: string | null;
  at: Date | null;
  href: string | null;
  signoff: string;
}

async function firstDocuments(tx: Db, companyId: string, since: Date | null): Promise<FirstDocument[]> {
  const after = since ?? new Date("2999-01-01T00:00:00Z");
  const [inv, rec, bill] = await Promise.all([
    tx.maybeOne<{ id: string; number: string; at: Date }>(sql`
      SELECT id, number, issued_at AS at FROM invoice
      WHERE company_id = ${companyId} AND origin = 'app' AND status IN ('issued', 'credited') AND issued_at >= ${after}
      ORDER BY issued_at LIMIT 1`),
    tx.maybeOne<{ id: string; number: string; at: Date }>(sql`
      SELECT id, number, posted_at AS at FROM receipt
      WHERE company_id = ${companyId} AND origin = 'app' AND posted_at >= ${after} ORDER BY posted_at LIMIT 1`),
    tx.maybeOne<{ id: string; number: string; at: Date }>(sql`
      SELECT id, number, approved_at AS at FROM bill
      WHERE company_id = ${companyId} AND approved_at >= ${after} AND number IS NOT NULL ORDER BY approved_at LIMIT 1`),
  ]);
  return [
    {
      kind: "invoice",
      label: "First invoice",
      id: inv?.id ?? null,
      number: inv?.number ?? null,
      at: inv?.at ?? null,
      href: inv ? `/invoices/${inv.id}` : null,
      signoff: "first_invoice_checked",
    },
    {
      kind: "receipt",
      label: "First receipt",
      id: rec?.id ?? null,
      number: rec?.number ?? null,
      at: rec?.at ?? null,
      href: rec ? `/receipts/${rec.id}` : null,
      signoff: "first_receipt_checked",
    },
    {
      kind: "bill",
      label: "First driver or broker bill",
      id: bill?.id ?? null,
      number: bill?.number ?? null,
      at: bill?.at ?? null,
      href: bill ? `/bills/${bill.id}` : null,
      signoff: "first_bill_checked",
    },
  ];
}

export interface ReadinessGroup {
  key: "automated" | SignoffGroup;
  label: string;
  done: number;
  total: number;
  state: "complete" | "open" | "not_started";
  note: string;
}

export interface LaunchPage {
  launch: LaunchRow;
  isDemo: boolean;
  today: string;
  checks: AutoCheck[];
  signoffs: SignoffState[];
  owners: Array<{ area: OwnerArea; user_id: string | null; name: string | null }>;
  members: Array<{ user_id: string; name: string }>;
  backups: BackupStatus;
  canGoLive: boolean;
  goLiveBlockers: string[];
  otherLive: string | null;
  firstDocs: FirstDocument[];
  firstPeriod: { start: string; end: string } | null;
  daysToReconcile: string[];
  reconciliations: ReconciliationRow[];
  readiness: ReadinessGroup[];
}

export async function launchPage(ctx: Ctx, tx: Db = db()): Promise<LaunchPage> {
  requirePermission(ctx, "company.configure");
  const today = todayIn(ctx.timezone);
  const [launch, backups, company, members, ownerRows, otherLive] = await Promise.all([
    getLaunch(ctx.companyId, tx),
    backupStatus(tx),
    tx.one<{ is_demo: boolean }>(sql`SELECT is_demo FROM company WHERE id = ${ctx.companyId}`),
    tx.many<{ user_id: string; name: string }>(sql`
      SELECT u.id AS user_id, u.name FROM membership m JOIN auth_user u ON u.id = m.user_id
      WHERE m.company_id = ${ctx.companyId} AND m.status = 'active' ORDER BY u.name`),
    tx.many<{ area: OwnerArea; user_id: string; name: string }>(sql`
      SELECT o.area, o.user_id, u.name FROM launch_owner o JOIN auth_user u ON u.id = o.user_id
      WHERE o.company_id = ${ctx.companyId}`),
    tx.maybeOne<{ name: string }>(sql`
      SELECT coalesce(c.trade_name, c.legal_name) AS name FROM company_launch l JOIN company c ON c.id = l.company_id
      WHERE l.status = 'live' AND NOT c.is_demo AND l.company_id <> ${ctx.companyId} LIMIT 1`),
  ]);
  const [checks, signoffs, firstDocs, recs] = await Promise.all([
    automatedChecks(ctx, tx, { backups, launch }),
    signoffStates(tx, ctx.companyId),
    firstDocuments(tx, ctx.companyId, launch.live_at),
    reconciliations(tx, ctx.companyId),
  ]);
  const owners = OWNER_AREAS.map((area) => {
    const o = ownerRows.find((r) => r.area === area);
    return { area, user_id: o?.user_id ?? null, name: o?.name ?? null };
  });
  const goLiveBlockers: string[] = [];
  for (const c of checks) if (c.required && !c.ok) goLiveBlockers.push(c.label);
  for (const s of signoffs) {
    if (s.def.required && s.def.phase === "before" && s.outcome === null) goLiveBlockers.push(s.def.label);
  }
  if (otherLive && !company.is_demo) {
    goLiveBlockers.push(`${otherLive} is already live here. Launch one company at a time.`);
  }

  // First reporting period after going live, and the days still to reconcile in it.
  let firstPeriod: { start: string; end: string } | null = null;
  const daysToReconcile: string[] = [];
  if (launch.status === "live" && launch.live_at) {
    const liveDay = todayIn(ctx.timezone, new Date(launch.live_at));
    const p = await tx.maybeOne<{ start_date: string; end_date: string }>(sql`
      SELECT start_date, end_date FROM tax_reporting_period
      WHERE company_id = ${ctx.companyId} AND ${liveDay}::date BETWEEN start_date AND end_date`);
    if (p) {
      firstPeriod = { start: p.start_date, end: p.end_date };
      const done = new Set(recs.map((r) => r.check_date));
      const from = compareDates(launch.cutover_date!, liveDay) > 0 ? launch.cutover_date! : liveDay;
      const last = compareDates(p.end_date, today) < 0 ? p.end_date : today;
      for (let d = from; compareDates(d, last) <= 0; d = addDays(d, 1)) {
        if (!done.has(d)) daysToReconcile.push(d);
      }
    }
  }

  const group = (g: SignoffGroup): ReadinessGroup => {
    const items = signoffs.filter((s) => s.def.group === g && s.def.item !== "opening_none");
    const done = items.filter((s) => s.outcome !== null).length;
    return {
      key: g,
      label: SIGNOFF_GROUP_LABEL[g],
      done,
      total: items.length,
      state: done === items.length ? "complete" : done === 0 ? "not_started" : "open",
      note:
        g === "business"
          ? "Signed by your own people after checking the app against your business."
          : g === "accountant"
            ? "Needs your accountant. The app cannot sign this for them."
            : g === "filing"
              ? "Returns are filed by you or your accountant in CRA's own systems. The app never files."
              : "The app runs on this computer. Hosting needs your approval and is not done.",
    };
  };
  const autoPassed = checks.filter((c) => c.ok).length;
  const readiness: ReadinessGroup[] = [
    {
      key: "automated",
      label: "Automated checks",
      done: autoPassed,
      total: checks.length,
      state: autoPassed === checks.length ? "complete" : autoPassed === 0 ? "not_started" : "open",
      note: "Worked out by the app from your records, every time this page opens.",
    },
    group("business"),
    group("accountant"),
    group("filing"),
    group("deployment"),
  ];

  return {
    launch,
    isDemo: company.is_demo,
    today,
    checks,
    signoffs,
    owners,
    members,
    backups,
    canGoLive: launch.status === "setup" && goLiveBlockers.length === 0,
    goLiveBlockers,
    otherLive: otherLive?.name ?? null,
    firstDocs,
    firstPeriod,
    daysToReconcile,
    reconciliations: recs,
    readiness,
  };
}

export async function goLive(ctx: Ctx, input: { note: unknown }) {
  requirePermission(ctx, "company.configure");
  const note = parseInput(z.object({ note: reqText("Say who authorized going live.", 1000) }), input).note;
  return withTx(async (tx) => {
    const l = await lockLaunch(tx, ctx.companyId);
    if (l.status === "live") throw validation("This company is already live.");
    const page = await launchPage(ctx, tx);
    if (page.goLiveBlockers.length) {
      throw validation(`Not ready to go live: ${page.goLiveBlockers.join("; ")}.`);
    }
    await tx.exec(sql`
      UPDATE company_launch SET status = 'live', live_at = now(), live_by = ${ctx.userId}, live_note = ${note},
        revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "launch.go_live",
      entityType: "company_launch",
      entityId: ctx.companyId,
      revision: l.revision + 1,
      reason: note,
      details: { cutover_date: l.cutover_date, demo: page.isDemo },
    });
  });
}

/** The Overview's setup checklist can be hidden; it comes back on Settings → Launch. */
export async function setChecklistHidden(ctx: Ctx, hidden: boolean) {
  if (!can(ctx, "company.configure")) requirePermission(ctx, "company.configure");
  return withTx(async (tx) => {
    await lockLaunch(tx, ctx.companyId);
    await tx.exec(sql`
      UPDATE company_launch SET checklist_hidden_at = ${hidden ? new Date() : null},
        checklist_hidden_by = ${hidden ? ctx.userId : null}, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: hidden ? "launch.checklist_hidden" : "launch.checklist_shown",
      entityType: "company_launch",
      entityId: ctx.companyId,
    });
  });
}

// ---------------------------------------------------------------------------
// Monitoring (C02): open financial exceptions, by company.
// ---------------------------------------------------------------------------
export interface ExceptionCounts {
  payable_exceptions: number;
  payable_holds: number;
  receipts_to_classify: number;
  tax_flags_unreviewed: number;
  approved_not_invoiced_30d: number;
  invoices_overdue: number;
}

export async function exceptionCounts(
  companyId: string,
  today: string,
  tx: Db = db(),
): Promise<ExceptionCounts> {
  return tx.one<ExceptionCounts>(sql`
    SELECT
      (SELECT count(*)::int FROM payable_exception WHERE company_id = ${companyId} AND resolved_at IS NULL) AS payable_exceptions,
      (SELECT count(*)::int FROM payable_hold WHERE company_id = ${companyId} AND resolved_at IS NULL) AS payable_holds,
      (SELECT count(*)::int FROM receipt r WHERE r.company_id = ${companyId} AND r.status = 'posted'
         AND r.unapplied_treatment = 'review'
         AND r.amount_cents > coalesce((SELECT x.applied FROM ${appliedByReceipt(companyId)} x WHERE x.receipt_id = r.id), 0)) AS receipts_to_classify,
      (SELECT count(*)::int FROM sales_tax_event e WHERE e.company_id = ${companyId} AND e.trigger_note LIKE '%Review:%'
         AND NOT EXISTS (SELECT 1 FROM tax_event_review v WHERE v.sales_tax_event_id = e.id)) AS tax_flags_unreviewed,
      (SELECT count(*)::int FROM workslip_approval ap JOIN workslip w ON w.id = ap.workslip_id
         WHERE ap.company_id = ${companyId} AND ap.superseded_at IS NULL AND w.status = 'approved'
           AND ap.service_date < ${addDays(today, -30)}::date
           AND NOT EXISTS (SELECT 1 FROM invoice_line l WHERE l.workslip_id = w.id AND l.status IN ('reserved', 'issued', 'credited'))) AS approved_not_invoiced_30d,
      (SELECT count(*)::int FROM invoice i WHERE i.company_id = ${companyId} AND i.status = 'issued' AND i.due_date < ${today}::date
         AND i.gross_cents > coalesce((SELECT sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v
               WHERE v.allocation_id = a.id), 0)) FROM receipt_allocation a WHERE a.invoice_id = i.id), 0)) AS invoices_overdue`);
}

export function totalExceptions(c: ExceptionCounts): number {
  return (
    c.payable_exceptions +
    c.payable_holds +
    c.receipts_to_classify +
    c.tax_flags_unreviewed +
    c.approved_not_invoiced_30d +
    c.invoices_overdue
  );
}

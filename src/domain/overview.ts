import { addDays } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { centsOf } from "@/lib/money";
import type { Ctx } from "@/server/context";
import { openInvoicesAsOf } from "./collections";
import { getLaunch } from "./launch";
import { canSeeBills } from "./payables";
import { setupChecklist } from "./tax";

/**
 * UI06 · Overview figures at a cutoff date: 13 weeks of invoicing and receipts ending on the
 * cutoff, what was owed at the cutoff, and the driver and broker bills still in draft then.
 */

export interface WeekMoney {
  start: string;
  end: string;
  invoiced: number;
  received: number;
}

/** Invoiced (with tax, less credit notes) and received (less reversals) per week, oldest first. */
export async function weeklyMoney(ctx: Ctx, cutoff: string, weeks = 13, tx: Db = db()): Promise<WeekMoney[]> {
  const first = addDays(cutoff, -(weeks * 7 - 1));
  const rows = await tx.many<{ wk: number; invoiced: string; received: string }>(sql`
    WITH w AS (SELECT generate_series(0, ${weeks - 1}) AS wk),
    inv AS (
      SELECT invoice_date AS d, gross_cents AS v FROM invoice
      WHERE company_id = ${ctx.companyId} AND status IN ('issued', 'credited')
        AND invoice_date BETWEEN ${first}::date AND ${cutoff}::date
      UNION ALL
      SELECT credit_date, -gross_cents FROM credit_note
      WHERE company_id = ${ctx.companyId} AND credit_date BETWEEN ${first}::date AND ${cutoff}::date
    ),
    rec AS (
      SELECT received_on AS d, amount_cents AS v FROM receipt
      WHERE company_id = ${ctx.companyId} AND origin = 'app' AND received_on BETWEEN ${first}::date AND ${cutoff}::date
      UNION ALL
      SELECT reversed_on, -amount_cents FROM receipt
      WHERE company_id = ${ctx.companyId} AND origin = 'app' AND status = 'reversed'
        AND reversed_on BETWEEN ${first}::date AND ${cutoff}::date
    )
    SELECT w.wk,
      coalesce((SELECT sum(v) FROM inv WHERE (inv.d - ${first}::date) / 7 = w.wk), 0)::text AS invoiced,
      coalesce((SELECT sum(v) FROM rec WHERE (rec.d - ${first}::date) / 7 = w.wk), 0)::text AS received
    FROM w ORDER BY w.wk`);
  return rows.map((r) => {
    const start = addDays(first, r.wk * 7);
    return { start, end: addDays(start, 6), invoiced: centsOf(r.invoiced), received: centsOf(r.received) };
  });
}

export interface CutoffBalances {
  open: { invoices: number; amount: number; overdue: number } | null;
  draftBills: { bills: number; gross: number; drivers: number; brokers: number } | null;
}

export async function cutoffBalances(ctx: Ctx, cutoff: string, tx: Db = db()): Promise<CutoffBalances> {
  const seesMoney =
    ctx.permissions.has("invoice.manage") ||
    ctx.permissions.has("receipt.post") ||
    ctx.permissions.has("receipt.reverse");
  const [open, drafts] = await Promise.all([
    seesMoney ? openInvoicesAsOf(ctx, cutoff, {}, tx) : Promise.resolve(null),
    canSeeBills(ctx)
      ? tx.one<{ bills: number; gross: string; drivers: number; brokers: number }>(sql`
          SELECT count(DISTINCT b.id)::int AS bills, coalesce(sum(l.gross_cents), 0)::text AS gross,
            count(DISTINCT b.payee_key) FILTER (WHERE b.payee_type = 'driver')::int AS drivers,
            count(DISTINCT b.payee_key) FILTER (WHERE b.payee_type = 'broker')::int AS brokers
          FROM bill b LEFT JOIN bill_line l ON l.bill_id = b.id AND l.status = 'active'
          WHERE b.company_id = ${ctx.companyId} AND b.status <> 'cancelled'
            AND (b.created_at AT TIME ZONE ${ctx.timezone})::date <= ${cutoff}::date
            AND (b.approved_at IS NULL OR (b.approved_at AT TIME ZONE ${ctx.timezone})::date > ${cutoff}::date)`)
      : Promise.resolve(null),
  ]);
  return {
    open: open
      ? {
          invoices: open.length,
          amount: open.reduce((s, i) => s + i.open, 0),
          overdue: open.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open, 0),
        }
      : null,
    draftBills: drafts
      ? {
          bills: drafts.bills,
          gross: centsOf(drafts.gross),
          drivers: drafts.drivers,
          brokers: drafts.brokers,
        }
      : null,
  };
}

/** The Overview's setup and launch checklist; null once hidden or every item is done. */
export async function launchChecklist(ctx: Ctx, tx: Db = db()) {
  const [setup, launch, opening] = await Promise.all([
    setupChecklist(ctx, tx),
    getLaunch(ctx.companyId, tx),
    tx.one<{ batches: number; unverified: number }>(sql`
      SELECT count(*)::int AS batches, count(*) FILTER (WHERE status = 'posted')::int AS unverified
      FROM opening_batch WHERE company_id = ${ctx.companyId}`),
  ]);
  const openingNone = await tx.maybeOne<{ outcome: string }>(sql`
    SELECT outcome FROM launch_signoff WHERE company_id = ${ctx.companyId} AND item = 'opening_none'
    ORDER BY signed_at DESC LIMIT 1`);
  const items = [
    ...setup,
    {
      label: "Choose the cutover date",
      done: launch.cutover_date !== null,
      href: "/settings/launch#cutover",
    },
    {
      label: "Bring in and check opening balances",
      done: openingNone?.outcome === "done" || (opening.batches > 0 && opening.unverified === 0),
      href: "/settings/launch/opening",
    },
    { label: "Go live", done: launch.status === "live", href: "/settings/launch" },
  ];
  return { items, hidden: launch.checklist_hidden_at !== null, complete: items.every((i) => i.done) };
}

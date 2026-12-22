import Decimal from "decimal.js";
import { compareDates, isIsoDate, monthRange, todayIn } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { centsOf } from "@/lib/money";
import { can, requirePermission, type Ctx } from "@/server/context";
import { csvMoney, csvText } from "@/server/exports";
import { isUuid } from "./common";
import { unappliedAsOf } from "./collections";
import { canSeeBills, expectedPay } from "./payables";
import { appliedByLine } from "./receipts";

/**
 * FL04 · Fleet comparison (v1.0). One row per truck for the same selection of approved tickets,
 * with company totals worked out separately and compared with the sum of the rows.
 *
 * - "Work" view: tickets with a service date in the period; money as it stood at the cutoff.
 * - "Activity" view: money moved in the period by transaction date (invoice, payment applied,
 *   payee paid), whatever the service date.
 *
 * Money is joined ticket by ticket through each issued line and each payee obligation, never by
 * copying a document total to a truck. Unapplied customer money has no truck and is shown apart.
 */

export type FleetView = "work" | "activity";
export type Ownership = "all" | "own" | "brokered";
export type TruckState = "all" | "active" | "archived";

export interface FleetFilters {
  view: FleetView;
  from: string;
  to: string;
  cutoff: string;
  ownership: Ownership;
  status: TruckState;
  customerId: string | null;
}

export interface FleetRights {
  sales: boolean;
  collections: boolean;
  costs: boolean;
  margin: boolean;
}

export function fleetRights(ctx: Ctx): FleetRights {
  const sales = can(ctx, "invoice.manage");
  const collections = sales || can(ctx, "receipt.post") || can(ctx, "receipt.reverse");
  const costs = canSeeBills(ctx);
  return { sales, collections, costs, margin: sales && costs && can(ctx, "rates.view") };
}

export function anyMoney(r: FleetRights) {
  return r.sales || r.collections || r.costs;
}

export function parseFleetFilters(ctx: Ctx, p: Record<string, string | undefined>): FleetFilters {
  const today = todayIn(ctx.timezone);
  const month = monthRange(today.slice(0, 7));
  const from = isIsoDate(p.from) ? p.from : month.start;
  let to = isIsoDate(p.to) ? p.to : month.end;
  if (compareDates(to, from) < 0) to = from;
  const view: FleetView = p.view === "activity" ? "activity" : "work";
  // The cutoff defaults to today, and never before the end of the period it reports on.
  let cutoff = isIsoDate(p.cutoff) ? p.cutoff : compareDates(to, today) < 0 ? to : today;
  if (compareDates(cutoff, to) < 0) cutoff = to;
  return {
    view,
    from,
    to,
    cutoff: view === "activity" ? to : cutoff,
    ownership: p.ownership === "own" || p.ownership === "brokered" ? p.ownership : "all",
    status: p.status === "active" || p.status === "archived" ? p.status : "all",
    customerId: isUuid(p.customer) ? p.customer : null,
  };
}

export interface FleetRow {
  truck_id: string;
  unit_number: string;
  previous_numbers: string | null;
  ownership: "own" | "brokered";
  truck_status: "active" | "archived";
  broker_name: string | null;
  tickets: number;
  hours: string;
  tonnes: string;
  loads: string;
  unbilled: number;
  invoiced_tickets: number;
  net: number;
  tax: number;
  gross: number;
  collected: number;
  open: number;
  cost: number;
  cost_missing: number;
  margin_sales: number;
  margin_cost: number;
  margin_excluded: number;
  paid_out: number;
}

export type FleetTotals = Omit<
  FleetRow,
  "truck_id" | "unit_number" | "previous_numbers" | "ownership" | "truck_status" | "broker_name"
> & { trucks: number };

export interface ReconLine {
  key: string;
  label: string;
  rows: number;
  company: number;
  difference: number;
  note: string;
}

export interface FleetReport {
  filters: FleetFilters;
  rights: FleetRights;
  rows: FleetRow[];
  subtotals: { own: FleetTotals; brokered: FleetTotals };
  total: FleetTotals;
  reconciliation: ReconLine[];
  context: {
    invoices: number;
    invoicesGross: number;
    otherTicketsGross: number;
    unapplied: number;
    idleTrucks: number;
  };
}

const empty = (): FleetTotals => ({
  trucks: 0,
  tickets: 0,
  hours: "0",
  tonnes: "0",
  loads: "0",
  unbilled: 0,
  invoiced_tickets: 0,
  net: 0,
  tax: 0,
  gross: 0,
  collected: 0,
  open: 0,
  cost: 0,
  cost_missing: 0,
  margin_sales: 0,
  margin_cost: 0,
  margin_excluded: 0,
  paid_out: 0,
});

const NUMERIC_KEYS = [
  "tickets",
  "unbilled",
  "invoiced_tickets",
  "net",
  "tax",
  "gross",
  "collected",
  "open",
  "cost",
  "cost_missing",
  "margin_sales",
  "margin_cost",
  "margin_excluded",
  "paid_out",
] as const;

function addInto(t: FleetTotals, r: FleetTotals | FleetRow) {
  for (const k of NUMERIC_KEYS) t[k] += r[k];
  t.hours = new Decimal(t.hours).plus(r.hours).toString();
  t.tonnes = new Decimal(t.tonnes).plus(r.tonnes).toString();
  t.loads = new Decimal(t.loads).plus(r.loads).toString();
}

/** The selected tickets: approved, current approval, service date in the period. */
function population(ctx: Ctx, f: FleetFilters) {
  return sql`
    SELECT ap.workslip_id, ap.truck_id, ap.normalized_quantity, ap.normalized_unit
    FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id AND w.status = 'approved'
    JOIN truck t ON t.id = ap.truck_id
    WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL
      AND ap.service_date BETWEEN ${f.from}::date AND ${f.to}::date
      ${f.ownership !== "all" ? sql`AND t.ownership = ${f.ownership}` : sql.empty}
      ${f.status !== "all" ? sql`AND t.status = ${f.status}` : sql.empty}
      ${f.customerId ? sql`AND ap.customer_id = ${f.customerId}` : sql.empty}`;
}

/** Issued lines of the selected tickets that were live on the cutoff (issued by then, not yet credited). */
function liveLines(ctx: Ctx, f: FleetFilters) {
  return sql`
    SELECT l.id, l.workslip_id, l.invoice_id, l.net_cents, l.tax_cents, l.gross_cents
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
    WHERE l.company_id = ${ctx.companyId} AND l.status IN ('issued', 'credited')
      AND i.invoice_date <= ${f.cutoff}::date
      AND l.workslip_id IN (SELECT workslip_id FROM pop)
      AND NOT EXISTS (SELECT 1 FROM credit_note n WHERE n.invoice_id = l.invoice_id AND n.credit_date <= ${f.cutoff}::date)`;
}

interface TicketFact {
  workslip_id: string;
  truck_id: string;
  normalized_quantity: string;
  normalized_unit: string;
  lines: number;
  net: string | null;
  tax: string | null;
  gross: string | null;
  applied: string;
  paid_out: string;
  agreed: string | null;
}

interface TruckInfo {
  truck_id: string;
  unit_number: string | null;
  previous_numbers: string | null;
  ownership: "own" | "brokered";
  truck_status: "active" | "archived";
  broker_name: string | null;
}

async function truckInfo(tx: Db, ctx: Ctx, f: FleetFilters, onDate: string): Promise<TruckInfo[]> {
  return tx.many<TruckInfo>(sql`
    WITH nums AS (
      SELECT DISTINCT ON (truck_id) truck_id, unit_number
      FROM truck_unit_number WHERE company_id = ${ctx.companyId}
      ORDER BY truck_id, (daterange(valid_from, valid_to) @> ${onDate}::date) DESC, valid_from DESC
    )
    SELECT t.id AS truck_id, nums.unit_number, t.ownership, t.status AS truck_status, b.display_name AS broker_name,
      (SELECT string_agg(o.unit_number, ', ' ORDER BY o.valid_from) FROM truck_unit_number o
        WHERE o.truck_id = t.id AND o.unit_number <> nums.unit_number) AS previous_numbers
    FROM truck t LEFT JOIN nums ON nums.truck_id = t.id LEFT JOIN broker b ON b.id = t.broker_id
    WHERE t.company_id = ${ctx.companyId}
      ${f.ownership !== "all" ? sql`AND t.ownership = ${f.ownership}` : sql.empty}
      ${f.status !== "all" ? sql`AND t.status = ${f.status}` : sql.empty}`);
}

const unitSort = (u: string) => u.replace(/\d+/g, (d) => d.padStart(8, "0"));

function sortRows(rows: FleetRow[]) {
  rows.sort(
    (a, b) =>
      (a.ownership === b.ownership ? 0 : a.ownership === "own" ? -1 : 1) ||
      (a.broker_name ?? "").localeCompare(b.broker_name ?? "") ||
      unitSort(a.unit_number).localeCompare(unitSort(b.unit_number)),
  );
}

function hide(rights: FleetRights, t: FleetTotals | FleetRow) {
  if (!rights.sales) {
    t.net = t.tax = t.gross = t.invoiced_tickets = 0;
  }
  if (!rights.collections) t.collected = t.open = 0;
  if (!rights.costs) t.cost = t.cost_missing = t.paid_out = 0;
  if (!rights.margin) t.margin_sales = t.margin_cost = t.margin_excluded = 0;
}

async function workReport(ctx: Ctx, f: FleetFilters, rights: FleetRights, tx: Db): Promise<FleetReport> {
  const facts = await tx.many<TicketFact>(sql`
    WITH pop AS (${population(ctx, f)}),
    ln AS (${liveLines(ctx, f)}),
    paid AS (
      SELECT ln.workslip_id, sum(x.applied) AS applied
      FROM ln JOIN ${appliedByLine(ctx.companyId, f.cutoff)} x ON x.invoice_line_id = ln.id
      GROUP BY ln.workslip_id
    ),
    payout AS (
      SELECT bl.workslip_id, bl.gross_cents AS amount
      FROM bill_line bl
      JOIN bill_settlement s ON s.bill_id = bl.bill_id AND s.corrected_at IS NULL AND s.settled_on <= ${f.cutoff}::date
      WHERE bl.company_id = ${ctx.companyId} AND bl.status = 'active' AND bl.workslip_id IN (SELECT workslip_id FROM pop)
      UNION ALL
      SELECT o.workslip_id, s.amount_cents
      FROM obligation_settlement s JOIN payable_obligation o ON o.id = s.obligation_id
      WHERE s.company_id = ${ctx.companyId} AND s.corrected_at IS NULL AND s.settled_on <= ${f.cutoff}::date
        AND o.workslip_id IN (SELECT workslip_id FROM pop)
    )
    SELECT p.workslip_id, p.truck_id, p.normalized_quantity::text, p.normalized_unit,
      (SELECT count(*)::int FROM ln WHERE ln.workslip_id = p.workslip_id) AS lines,
      (SELECT sum(ln.net_cents) FROM ln WHERE ln.workslip_id = p.workslip_id)::text AS net,
      (SELECT sum(ln.tax_cents) FROM ln WHERE ln.workslip_id = p.workslip_id)::text AS tax,
      (SELECT sum(ln.gross_cents) FROM ln WHERE ln.workslip_id = p.workslip_id)::text AS gross,
      coalesce((SELECT applied FROM paid WHERE paid.workslip_id = p.workslip_id), 0)::text AS applied,
      coalesce((SELECT sum(amount) FROM payout WHERE payout.workslip_id = p.workslip_id), 0)::text AS paid_out,
      (SELECT coalesce(bl.net_cents, o.net_cents) FROM payable_obligation o
         LEFT JOIN bill_line bl ON bl.obligation_id = o.id AND bl.status = 'active'
        WHERE o.company_id = ${ctx.companyId} AND o.workslip_id = p.workslip_id LIMIT 1)::text AS agreed
    FROM pop p`);

  // Agreed pay not yet on an obligation comes from the payee rate in force on the work date.
  if (rights.costs) {
    const missing = facts.filter((t) => t.agreed === null).map((t) => t.workslip_id);
    const expected = await expectedPay(tx, ctx.companyId, missing);
    for (const t of facts) {
      if (t.agreed === null) {
        const e = expected.get(t.workslip_id);
        // No pay rate yet: the ticket stays "without agreed pay" instead of counting as $0.
        if (e && e.net !== null && e.net !== undefined) t.agreed = String(e.net);
      }
    }
  }

  const info = await truckInfo(tx, ctx, f, f.to);
  const byTruck = new Map<string, FleetRow>();
  for (const t of info) {
    byTruck.set(t.truck_id, {
      ...t,
      unit_number: t.unit_number ?? "—",
      ...empty(),
    } as FleetRow);
  }
  for (const t of facts) {
    const row = byTruck.get(t.truck_id);
    if (!row) continue;
    row.tickets += 1;
    const q = new Decimal(t.normalized_quantity);
    if (t.normalized_unit === "h") row.hours = q.plus(row.hours).toString();
    else if (t.normalized_unit === "t") row.tonnes = q.plus(row.tonnes).toString();
    else if (t.normalized_unit === "load") row.loads = q.plus(row.loads).toString();
    const invoiced = t.lines > 0;
    if (!invoiced) row.unbilled += 1;
    const gross = centsOf(t.gross);
    const net = centsOf(t.net);
    const collected = centsOf(t.applied);
    if (invoiced) {
      row.invoiced_tickets += 1;
      row.net += net;
      row.tax += centsOf(t.tax);
      row.gross += gross;
      row.collected += collected;
      row.open += gross - collected;
    }
    const agreed = t.agreed === null ? null : centsOf(t.agreed);
    if (agreed === null) row.cost_missing += 1;
    else row.cost += agreed;
    if (invoiced) {
      if (agreed === null) row.margin_excluded += 1;
      else {
        row.margin_sales += net;
        row.margin_cost += agreed;
      }
    }
    row.paid_out += centsOf(t.paid_out);
  }
  const rows = [...byTruck.values()].filter((r) => r.tickets > 0);
  sortRows(rows);

  // Company totals for the same tickets, worked out from the source records directly.
  const company = await tx.one<{
    tickets: number;
    net: string;
    tax: string;
    gross: string;
    applied: string;
    reversed: string;
    payout: string;
    invoices: number;
    invoices_gross: string;
  }>(sql`
    WITH pop AS (${population(ctx, f)}), ln AS (${liveLines(ctx, f)})
    SELECT (SELECT count(*)::int FROM pop) AS tickets,
      coalesce((SELECT sum(net_cents) FROM ln), 0)::text AS net,
      coalesce((SELECT sum(tax_cents) FROM ln), 0)::text AS tax,
      coalesce((SELECT sum(gross_cents) FROM ln), 0)::text AS gross,
      coalesce((SELECT sum(a.amount_cents) FROM receipt_allocation a
                 WHERE a.company_id = ${ctx.companyId} AND a.applied_on <= ${f.cutoff}::date
                   AND a.invoice_line_id IN (SELECT id FROM ln)), 0)::text AS applied,
      coalesce((SELECT sum(r.amount_cents) FROM allocation_reversal r JOIN receipt_allocation a ON a.id = r.allocation_id
                 WHERE r.company_id = ${ctx.companyId} AND r.reversed_on <= ${f.cutoff}::date
                   AND a.applied_on <= ${f.cutoff}::date AND r.invoice_line_id IN (SELECT id FROM ln)), 0)::text AS reversed,
      coalesce((SELECT sum(s.amount_cents) FROM bill_settlement s
                 WHERE s.company_id = ${ctx.companyId} AND s.corrected_at IS NULL AND s.settled_on <= ${f.cutoff}::date
                   AND s.bill_id IN (SELECT bl.bill_id FROM bill_line bl WHERE bl.status = 'active'
                                     AND bl.workslip_id IN (SELECT workslip_id FROM pop))
                   AND NOT EXISTS (SELECT 1 FROM bill_line x WHERE x.bill_id = s.bill_id AND x.status = 'active'
                                   AND x.workslip_id NOT IN (SELECT workslip_id FROM pop))), 0)
       + coalesce((SELECT sum(bl.gross_cents) FROM bill_line bl
                 JOIN bill_settlement s ON s.bill_id = bl.bill_id AND s.corrected_at IS NULL AND s.settled_on <= ${f.cutoff}::date
                 WHERE bl.company_id = ${ctx.companyId} AND bl.status = 'active' AND bl.workslip_id IN (SELECT workslip_id FROM pop)
                   AND EXISTS (SELECT 1 FROM bill_line x WHERE x.bill_id = bl.bill_id AND x.status = 'active'
                               AND x.workslip_id NOT IN (SELECT workslip_id FROM pop))), 0)
       + coalesce((SELECT sum(s.amount_cents) FROM obligation_settlement s JOIN payable_obligation o ON o.id = s.obligation_id
                 WHERE s.company_id = ${ctx.companyId} AND s.corrected_at IS NULL AND s.settled_on <= ${f.cutoff}::date
                   AND o.workslip_id IN (SELECT workslip_id FROM pop)), 0) AS payout,
      (SELECT count(DISTINCT invoice_id)::int FROM ln) AS invoices,
      coalesce((SELECT sum(i.gross_cents) FROM invoice i WHERE i.id IN (SELECT invoice_id FROM ln)), 0)::text AS invoices_gross`);

  const subtotals = { own: empty(), brokered: empty() };
  const total = empty();
  for (const r of rows) {
    addInto(subtotals[r.ownership], r);
    subtotals[r.ownership].trucks += 1;
    addInto(total, r);
    total.trucks += 1;
  }
  const cGross = centsOf(company.gross);
  const cCollected = centsOf(company.applied) - centsOf(company.reversed);
  const recon: ReconLine[] = [
    {
      key: "tickets",
      label: "Approved tickets",
      rows: total.tickets,
      company: company.tickets,
      difference: total.tickets - company.tickets,
      note: "Counted from the approvals, not from the invoices.",
    },
  ];
  if (rights.sales) {
    recon.push(
      {
        key: "net",
        label: "Invoiced before tax",
        rows: total.net,
        company: centsOf(company.net),
        difference: total.net - centsOf(company.net),
        note: "Sum of the issued invoice lines for these tickets, live on the cutoff.",
      },
      {
        key: "gross",
        label: "Invoiced with GST/HST",
        rows: total.gross,
        company: cGross,
        difference: total.gross - cGross,
        note: "Each ticket's own line; invoice totals are never copied to a truck.",
      },
    );
  }
  if (rights.collections) {
    recon.push(
      {
        key: "collected",
        label: "Customer money applied",
        rows: total.collected,
        company: cCollected,
        difference: total.collected - cCollected,
        note: "Allocations less reversals dated on or before the cutoff.",
      },
      {
        key: "open",
        label: "Still owed by customers",
        rows: total.open,
        company: cGross - cCollected,
        difference: total.open - (cGross - cCollected),
        note: "Invoiced with tax less money applied.",
      },
    );
  }
  if (rights.costs) {
    recon.push({
      key: "paid_out",
      label: "Paid to drivers and brokers",
      rows: total.paid_out,
      company: centsOf(company.payout),
      difference: total.paid_out - centsOf(company.payout),
      note: "Bill payments and payments made before the customer paid, on or before the cutoff.",
    });
  }
  const unapplied = rights.collections
    ? (await unappliedAsOf(ctx, f.cutoff, { customerId: f.customerId }, tx)).reduce(
        (s, u) => s + u.unapplied,
        0,
      )
    : 0;
  for (const r of rows) hide(rights, r);
  hide(rights, subtotals.own);
  hide(rights, subtotals.brokered);
  hide(rights, total);
  return {
    filters: f,
    rights,
    rows,
    subtotals,
    total,
    reconciliation: recon,
    context: {
      invoices: rights.sales ? company.invoices : 0,
      invoicesGross: rights.sales ? centsOf(company.invoices_gross) : 0,
      otherTicketsGross: rights.sales ? centsOf(company.invoices_gross) - cGross : 0,
      unapplied,
      idleTrucks: info.length - rows.length,
    },
  };
}

/** Money moved in the period by its own date, credited to the truck of each ticket. */
async function activityReport(ctx: Ctx, f: FleetFilters, rights: FleetRights, tx: Db): Promise<FleetReport> {
  const moves = await tx.many<{
    truck_id: string;
    kind: string;
    amount: string;
    net: string;
    tax: string;
    n: number;
  }>(sql`
    SELECT ap.truck_id, 'invoiced' AS kind, sum(l.gross_cents)::text AS amount, sum(l.net_cents)::text AS net,
           sum(l.tax_cents)::text AS tax, count(*)::int AS n
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id JOIN workslip_approval ap ON ap.id = l.approval_id
    WHERE l.company_id = ${ctx.companyId} AND l.status IN ('issued', 'credited')
      AND i.invoice_date BETWEEN ${f.from}::date AND ${f.to}::date
      ${f.customerId ? sql`AND l.customer_id = ${f.customerId}` : sql.empty}
    GROUP BY ap.truck_id
    UNION ALL
    SELECT ap.truck_id, 'credited', (-sum(l.gross_cents))::text, (-sum(l.net_cents))::text, (-sum(l.tax_cents))::text, 0
    FROM credit_note n JOIN invoice_line l ON l.invoice_id = n.invoice_id AND l.status = 'credited'
    JOIN workslip_approval ap ON ap.id = l.approval_id
    WHERE n.company_id = ${ctx.companyId} AND n.credit_date BETWEEN ${f.from}::date AND ${f.to}::date
      ${f.customerId ? sql`AND l.customer_id = ${f.customerId}` : sql.empty}
    GROUP BY ap.truck_id
    UNION ALL
    SELECT ap.truck_id, 'applied', sum(a.amount_cents)::text, '0', '0', count(*)::int
    FROM receipt_allocation a JOIN invoice_line l ON l.id = a.invoice_line_id JOIN workslip_approval ap ON ap.id = l.approval_id
    WHERE a.company_id = ${ctx.companyId} AND a.applied_on BETWEEN ${f.from}::date AND ${f.to}::date
      ${f.customerId ? sql`AND l.customer_id = ${f.customerId}` : sql.empty}
    GROUP BY ap.truck_id
    UNION ALL
    SELECT ap.truck_id, 'reversed', (-sum(r.amount_cents))::text, '0', '0', 0
    FROM allocation_reversal r JOIN invoice_line l ON l.id = r.invoice_line_id JOIN workslip_approval ap ON ap.id = l.approval_id
    WHERE r.company_id = ${ctx.companyId} AND r.reversed_on BETWEEN ${f.from}::date AND ${f.to}::date
      ${f.customerId ? sql`AND l.customer_id = ${f.customerId}` : sql.empty}
    GROUP BY ap.truck_id
    UNION ALL
    SELECT bl.truck_id, 'paid_out', sum(bl.gross_cents)::text, '0', '0', count(*)::int
    FROM bill_line bl JOIN bill_settlement s ON s.bill_id = bl.bill_id AND s.corrected_at IS NULL
    WHERE bl.company_id = ${ctx.companyId} AND bl.status = 'active' AND s.settled_on BETWEEN ${f.from}::date AND ${f.to}::date
    GROUP BY bl.truck_id
    UNION ALL
    SELECT ap.truck_id, 'paid_out', sum(s.amount_cents)::text, '0', '0', count(*)::int
    FROM obligation_settlement s JOIN payable_obligation o ON o.id = s.obligation_id
    JOIN workslip_approval ap ON ap.id = o.approval_id
    WHERE s.company_id = ${ctx.companyId} AND s.corrected_at IS NULL AND s.settled_on BETWEEN ${f.from}::date AND ${f.to}::date
    GROUP BY ap.truck_id`);
  const info = await truckInfo(tx, ctx, f, f.to);
  const byTruck = new Map<string, FleetRow>(
    info.map((t) => [t.truck_id, { ...t, unit_number: t.unit_number ?? "—", ...empty() } as FleetRow]),
  );
  const touched = new Set<string>();
  for (const m of moves) {
    const row = byTruck.get(m.truck_id);
    if (!row) continue;
    touched.add(m.truck_id);
    const amount = centsOf(m.amount);
    if (m.kind === "invoiced" || m.kind === "credited") {
      row.gross += amount;
      row.net += centsOf(m.net);
      row.tax += centsOf(m.tax);
      row.invoiced_tickets += m.n;
    } else if (m.kind === "applied" || m.kind === "reversed") row.collected += amount;
    else if (m.kind === "paid_out") row.paid_out += amount;
  }
  const rows = [...byTruck.values()].filter((r) => touched.has(r.truck_id));
  sortRows(rows);
  const subtotals = { own: empty(), brokered: empty() };
  const total = empty();
  for (const r of rows) {
    addInto(subtotals[r.ownership], r);
    subtotals[r.ownership].trucks += 1;
    addInto(total, r);
    total.trucks += 1;
  }
  const company = await tx.one<{ received: string; reversed_receipts: string }>(sql`
    SELECT coalesce(sum(amount_cents) FILTER (WHERE received_on BETWEEN ${f.from}::date AND ${f.to}::date
                                               AND origin = 'app'), 0)::text AS received,
           coalesce(sum(amount_cents) FILTER (WHERE status = 'reversed'
                                               AND reversed_on BETWEEN ${f.from}::date AND ${f.to}::date), 0)::text AS reversed_receipts
    FROM receipt WHERE company_id = ${ctx.companyId}
      ${f.customerId ? sql`AND customer_id = ${f.customerId}` : sql.empty}`);
  const received = centsOf(company.received) - centsOf(company.reversed_receipts);
  const recon: ReconLine[] = rights.collections
    ? [
        {
          key: "received",
          label: "Money received less receipts reversed",
          rows: total.collected,
          company: received,
          difference: total.collected - received,
          note: "A difference is money received but applied on another date, or not applied to a ticket yet. It has no truck.",
        },
      ]
    : [];
  for (const r of rows) hide(rights, r);
  hide(rights, subtotals.own);
  hide(rights, subtotals.brokered);
  hide(rights, total);
  return {
    filters: f,
    rights,
    rows,
    subtotals,
    total,
    reconciliation: recon,
    context: {
      invoices: 0,
      invoicesGross: 0,
      otherTicketsGross: 0,
      unapplied: 0,
      idleTrucks: info.length - rows.length,
    },
  };
}

export async function fleetReport(ctx: Ctx, f: FleetFilters, tx: Db = db()): Promise<FleetReport> {
  requirePermission(ctx, "reports.view");
  const rights = fleetRights(ctx);
  return f.view === "activity" ? activityReport(ctx, f, rights, tx) : workReport(ctx, f, rights, tx);
}

export function fleetBasisLabel(f: FleetFilters): string {
  return f.view === "activity"
    ? `Activity by transaction date, ${f.from} to ${f.to}`
    : `Work with a service date ${f.from} to ${f.to}; money as of ${f.cutoff}`;
}

/** CSV with the same rows, subtotals, total and checks as the screen; every row states its date basis. */
export function fleetCsv(r: FleetReport, timezone: string): string {
  const { rights: x, filters: f } = r;
  const basis = `${fleetBasisLabel(f)} (${timezone})`;
  const money = (c: number) => csvMoney(c);
  const head = ["Row", "Truck", "Ownership", "Status", "Broker", "Tickets", "Hours", "Tonnes", "Loads"];
  const work = f.view === "work";
  if (work) head.push("Not invoiced");
  if (x.sales)
    head.push("Invoiced tickets", "Invoiced before tax (CAD)", "GST/HST (CAD)", "Invoiced with tax (CAD)");
  if (x.collections) head.push("Collected (CAD)");
  if (x.collections && work) head.push("Open (CAD)");
  if (x.costs && work) head.push("Agreed pay (CAD)", "Tickets without agreed pay");
  if (x.margin && work)
    head.push(
      "Margin sales (CAD)",
      "Margin pay (CAD)",
      "Estimated margin (CAD)",
      "Tickets left out of margin",
    );
  if (x.costs) head.push("Paid to payee (CAD)");
  head.push("Date basis");
  const line = (kind: string, label: string, t: FleetTotals | FleetRow, extra: Partial<FleetRow> = {}) => {
    const out: Array<string | number> = [
      kind,
      label,
      extra.ownership ?? "",
      extra.truck_status ?? "",
      extra.broker_name ?? "",
      t.tickets,
      t.hours,
      t.tonnes,
      t.loads,
    ];
    if (work) out.push(t.unbilled);
    if (x.sales) out.push(t.invoiced_tickets, money(t.net), money(t.tax), money(t.gross));
    if (x.collections) out.push(money(t.collected));
    if (x.collections && work) out.push(money(t.open));
    if (x.costs && work) out.push(money(t.cost), t.cost_missing);
    if (x.margin && work)
      out.push(
        money(t.margin_sales),
        money(t.margin_cost),
        money(t.margin_sales - t.margin_cost),
        t.margin_excluded,
      );
    if (x.costs) out.push(money(t.paid_out));
    out.push(basis);
    return out;
  };
  const rows: Array<Array<string | number>> = [head];
  for (const t of r.rows) rows.push(line("Truck", t.unit_number, t, t));
  rows.push(line("Subtotal", "My trucks", r.subtotals.own));
  rows.push(line("Subtotal", "Brokered trucks", r.subtotals.brokered));
  rows.push(line("Total", "All trucks", r.total));
  for (const c of r.reconciliation) {
    rows.push([
      "Check",
      c.label,
      "",
      "",
      "",
      c.key === "tickets" ? c.rows : money(c.rows),
      `Company: ${c.key === "tickets" ? c.company : money(c.company)}`,
      `Difference: ${c.key === "tickets" ? c.difference : money(c.difference)}`,
      c.note,
    ]);
  }
  return csvText(rows);
}

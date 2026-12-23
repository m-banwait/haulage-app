import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { updateCustomerTaxRule } from "@/domain/billingSettings";
import { recordBackupRun } from "@/domain/backups";
import { companyDataExport } from "@/domain/dataExport";
import { addTaxRegistration, createCustomer } from "@/domain/directory";
import { commitDirectoryImport, previewDirectoryImport } from "@/domain/directoryImport";
import { addAssignment, archiveTruck, renumberTruck } from "@/domain/fleet";
import { fleetCsv, fleetReport, parseFleetFilters } from "@/domain/fleetReport";
import { creditInvoice } from "@/domain/invoices";
import {
  dailyFigures,
  goLive,
  launchPage,
  OWNER_AREAS,
  recordDailyReconciliation,
  setCutoverDate,
  setOwner,
  signOff,
  SIGNOFFS,
} from "@/domain/launch";
import { cutoffBalances, weeklyMoney } from "@/domain/overview";
import {
  getOpeningBatch,
  listOpeningBatches,
  postOpening,
  previewOpening,
  verifyOpeningBatch,
} from "@/domain/openingBalances";
import { approveBill, recordSettlement } from "@/domain/payables";
import { addCustomerRate, addPayeeRate } from "@/domain/rates";
import { listPaymentMethods, postReceipt } from "@/domain/receipts";
import { monthRange } from "@/lib/dates";
import { withTx } from "@/lib/db";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import { canExportFinancial, setExportPolicy } from "@/server/exports";
import { unzip } from "@/server/zip";
import { ago, approved, billingCompany, issued, revisionOf, today, year } from "./billing-helpers";
import { db, join, newUser, sql } from "./helpers";

type Company = Awaited<ReturnType<typeof billingCompany>>;
const FROM = `${year - 1}-01-01`;
const yesterday = ago(1);

async function eft(ctx: Ctx): Promise<string> {
  return (await listPaymentMethods(ctx)).find((m) => m.name === "EFT")!.id;
}

async function receive(ctx: Ctx, customerId: string, amount: string, allocations: Array<[string, string]>) {
  return postReceipt(
    ctx,
    {
      customer_id: customerId,
      received_on: today,
      payment_method_id: await eft(ctx),
      reference: `EFT-${randomUUID().slice(0, 8)}`,
      amount,
      allocations: JSON.stringify(allocations.map(([line_id, a]) => ({ line_id, amount: a }))),
      duplicate_reason: "A separate test payment of the same amount",
    },
    null,
  );
}

async function expectError(p: Promise<unknown>, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).message).toMatch(pattern);
}

async function registration(ctx: Ctx, type: "driver" | "broker", id: string) {
  await addTaxRegistration(ctx, type, id, {
    status: "not_registered",
    gst_hst_number: "",
    effective_from: FROM,
    verified_on: FROM,
    evidence_note: "Synthetic test record",
  });
}

async function payRate(ctx: Ctx, type: "driver" | "broker", id: string, unitId: string, rate: string) {
  await addPayeeRate(ctx, {
    payee_type: type,
    payee_id: id,
    basis: "per_unit",
    unit_id: unitId,
    rate,
    effective_from: FROM,
  });
}

/** A customer documented as exempt, so the arithmetic has no tax in it. */
async function exemptCustomer(c: Company, name: string) {
  const id = (await createCustomer(c.ctx, { name })).id;
  await updateCustomerTaxRule(c.ctx, id, {
    tax_treatment: "exempt",
    tax_treatment_reason: "Synthetic arithmetic fixture (no tax)",
    tax_treatment_evidence: "Test data only",
  });
  await addCustomerRate(c.ctx, { customer_id: id, unit_id: c.f.hours, rate: "100", effective_from: FROM });
  return id;
}

async function billsOf(companyId: string) {
  return db().many<{ id: string; payee_key: string; status: string; revision: number; net: number }>(sql`
    SELECT b.id, b.payee_key, b.status, b.revision,
      coalesce(sum(l.net_cents) FILTER (WHERE l.status = 'active'), 0)::int AS net
    FROM bill b LEFT JOIN bill_line l ON l.bill_id = b.id
    WHERE b.company_id = ${companyId} GROUP BY b.id ORDER BY b.created_at`);
}

async function truckRevision(id: string) {
  return (await db().one<{ revision: number }>(sql`SELECT revision FROM truck WHERE id = ${id}`)).revision;
}

// ---------------------------------------------------------------------------
// FL04 · fleet comparison
// ---------------------------------------------------------------------------

describe("FL04 fleet comparison: trucks 07 and 08 on one invoice", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  const cust = await exemptCustomer(c, "Fleet Example Aggregates");
  await payRate(ctx, "driver", f.driverA, f.hours, "60");
  await payRate(ctx, "driver", f.driverB, f.hours, "60");
  await registration(ctx, "driver", f.driverA);
  await registration(ctx, "driver", f.driverB);
  const workDay = ago(40);
  const month = monthRange(workDay.slice(0, 7));
  const hours = { customer_id: cust, unit_id: f.hours, billing_basis: "hour" };
  const t07 = await approved(ctx, f, f.own07, workDay, { ...hours, quantity: "5" });
  const t08 = await approved(ctx, f, f.own08, workDay, { ...hours, quantity: "4" });
  const inv = await issued(ctx, cust, [t07, t08], { invoiceDate: ago(30) });
  await receive(ctx, cust, "550", [
    [inv.line(t07), "500"],
    [inv.line(t08), "50"],
  ]);
  const report = (x: Ctx, p: Record<string, string>) =>
    fleetReport(x, parseFleetFilters(x, { from: month.start, to: month.end, ...p }));
  const row = (r: Awaited<ReturnType<typeof report>>, id: string) => r.rows.find((x) => x.truck_id === id)!;

  it("joins money ticket by ticket: 07 collected $500, 08 collected $50 with $350 open", async () => {
    const r = await report(ctx, { cutoff: today });
    expect([row(r, f.own07).gross, row(r, f.own07).collected, row(r, f.own07).open]).toEqual([
      50000, 50000, 0,
    ]);
    expect([row(r, f.own08).gross, row(r, f.own08).collected, row(r, f.own08).open]).toEqual([
      40000, 5000, 35000,
    ]);
    expect(r.subtotals.own.collected).toBe(55000);
    expect(r.reconciliation.map((l) => [l.key, l.difference])).toEqual(
      r.reconciliation.map((l) => [l.key, 0]),
    );
  });

  it("drafts a bill for 07's driver only", async () => {
    const list = await billsOf(c.companyId);
    expect(list.map((b) => [b.payee_key, b.status, b.net])).toEqual([[f.driverA, "draft", 30000]]);
  });

  it("keeps the earlier driver and number after a new driver, a renumber and the settlement", async () => {
    await addAssignment(ctx, f.own07, { driver_id: f.driverB, start_date: today });
    await renumberTruck(ctx, f.own07, {
      unit_number: "17",
      effective_from: today,
      reason: "Repainted",
      revision: await truckRevision(f.own07),
    });
    const [bill] = await billsOf(c.companyId);
    await approveBill(ctx, bill!.id, { revision: bill!.revision });
    await recordSettlement(ctx, bill!.id, {
      settled_on: today,
      payment_method_id: await eft(ctx),
      reference: "CHQ-0701",
      amount: "300.00",
    });
    const snap = await db().one<{ unit_number: string; driver_id: string }>(sql`
      SELECT unit_number, driver_id FROM workslip_approval WHERE workslip_id = ${t07} AND superseded_at IS NULL`);
    expect(snap).toEqual({ unit_number: "07", driver_id: f.driverA });

    const r = await report(ctx, { cutoff: today });
    expect(row(r, f.own07).unit_number).toBe("07");
    expect(row(r, f.own07).previous_numbers).toBe("17");
    expect(row(r, f.own07).paid_out).toBe(30000);
    expect(r.reconciliation.every((l) => l.difference === 0)).toBe(true);

    // The same service month, as of the day before the payments: nothing collected or paid out yet.
    const before = await report(ctx, { cutoff: yesterday });
    expect([
      row(before, f.own07).gross,
      row(before, f.own07).collected,
      row(before, f.own07).paid_out,
    ]).toEqual([50000, 0, 0]);
    expect(row(before, f.own08).open).toBe(40000);

    // By transaction date, this month's activity shows the settlement on its posting date.
    const now = monthRange(today.slice(0, 7));
    const activity = await fleetReport(
      ctx,
      parseFleetFilters(ctx, { view: "activity", from: now.start, to: now.end }),
    );
    expect(row(activity, f.own07).paid_out).toBe(30000);
    expect(activity.reconciliation.every((l) => l.difference === 0)).toBe(true);
  });

  it("keeps archived trucks in the comparison", async () => {
    await archiveTruck(ctx, f.own08, {
      last_day: yesterday,
      reason: "Sold",
      revision: await truckRevision(f.own08),
    });
    const all = await report(ctx, { cutoff: today });
    expect(row(all, f.own08).truck_status).toBe("archived");
    expect(row(all, f.own08).open).toBe(35000);
    const archived = await report(ctx, { cutoff: today, status: "archived" });
    expect(archived.rows.map((x) => x.truck_id)).toEqual([f.own08]);
    expect(all.reconciliation.every((l) => l.difference === 0)).toBe(true);
  });

  it("shows a non-finance user no money on screen or in the export", async () => {
    const clerk = await join(c.companyId, await newUser("Clerk"), ["office_clerk"]);
    const r = await report(clerk, { cutoff: today });
    expect(r.rights).toEqual({ sales: false, collections: false, costs: false, margin: false });
    expect(row(r, f.own07).tickets).toBe(1);
    for (const x of [...r.rows, r.total, r.subtotals.own, r.subtotals.brokered]) {
      expect([x.net, x.gross, x.collected, x.open, x.cost, x.paid_out]).toEqual([0, 0, 0, 0, 0, 0]);
    }
    expect(r.reconciliation.map((l) => l.key)).toEqual(["tickets"]);
    const csv = fleetCsv(r, "America/Toronto");
    expect(csv).not.toMatch(/CAD|Collected|Paid to payee|Invoiced/);
    expect(csv).toMatch(/Approved tickets/);
  });
});

describe("FL04 with tickets that have no pay rate yet", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  await approved(ctx, f, f.own07, ago(3));

  it("counts them as without agreed pay instead of failing", async () => {
    const r = await fleetReport(ctx, parseFleetFilters(ctx, { from: ago(10), to: today }));
    const row = r.rows.find((x) => x.truck_id === f.own07)!;
    expect([row.tickets, row.cost, row.cost_missing]).toEqual([1, 0, 1]);
  });
});

// ---------------------------------------------------------------------------
// L02 · opening balances at cutover
// ---------------------------------------------------------------------------

const HEADER =
  "type,customer,document,date,due_date,ticket,service_date,truck,broker,driver,quantity,unit,net,tax,paid_before_cutover,tax_reported_before,payee_paid_before,payee_paid_amount,amount,note";

describe("L02 opening balances", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  for (const d of [f.driverA, f.driverB]) {
    await registration(ctx, "driver", d);
    await payRate(ctx, "driver", d, f.hours, "60");
  }
  await registration(ctx, "broker", f.north);
  await payRate(ctx, "broker", f.north, f.tonnes, "35");
  const d1 = ago(50); // tax already reported in the previous system
  const d2 = ago(10); // tax not yet reported: goes to this period
  const file = [
    HEADER,
    `ticket,Sample Paving Co.,OLD-1001,${d1},,T-9001,${d1},07,,,8,h,800.00,104.00,0,yes,no,,,`,
    `ticket,Sample Paving Co.,OLD-1001,${d1},,T-9002,${d1},08,,,8,h,800.00,104.00,404.00,yes,yes,480.00,,`,
    `ticket,Sample Paving Co.,OLD-1002,${d2},,T-9003,${d2},07,North Test Broker Ltd.,,10,t,1000.00,130.00,0,no,no,,,`,
    `ticket,Sample Paving Co.,OLD-1003,${d1},,T-9004,${d1},08,,,2,h,200.00,26.00,0,yes,no,,,`,
    `unapplied_cash,Sample Paving Co.,CHQ-2211,${d2},,,,,,,,,,,,,,,250.00,Cheque not applied`,
  ].join("\n");

  const invoice = (number: string) =>
    db().one<{
      id: string;
      status: string;
      origin: string;
      gross_cents: string;
      pdf_file_id: string | null;
    }>(sql`
      SELECT id, status, origin, gross_cents, pdf_file_id FROM invoice WHERE company_id = ${c.companyId} AND number = ${number}`);
  const ticketId = async (ref: string) =>
    (
      await db().one<{ workslip_id: string }>(sql`
        SELECT workslip_id FROM workslip_approval
        WHERE company_id = ${c.companyId} AND ticket_reference = ${ref} AND superseded_at IS NULL`)
    ).workslip_id;
  const holds = async (ref: string) =>
    (
      await db().one<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM payable_hold h JOIN payable_obligation o ON o.id = h.obligation_id
        WHERE o.workslip_id = ${await ticketId(ref)} AND h.resolved_at IS NULL`)
    ).n;

  it("needs a cutover date before anything is checked", async () => {
    const p = await previewOpening(ctx, "opening.csv", file);
    expect(p.headerErrors.join(" ")).toMatch(/cutover/i);
    await setCutoverDate(ctx, { cutover_date: today, revision: 0 });
  });

  it("previews every row with totals and no errors", async () => {
    const p = await previewOpening(ctx, "opening.csv", file);
    expect(p.rows.filter((r) => r.errors.length).map((r) => [r.rowNumber, r.errors])).toEqual([]);
    expect(p.counts).toEqual({ new: 5, already_imported: 0, error: 0 });
    expect(p.totals).toMatchObject({
      tickets: 4,
      invoices: 3,
      gross: 90400 * 2 + 113000 + 22600,
      paidBefore: 40400,
      taxReportedBefore: 10400 * 2 + 2600,
      taxToReport: 13000,
      payeesPaid: 1,
      payeesHeld: 3,
      unappliedCash: 25000,
    });
  });

  it("refuses the whole file while any row has an error", async () => {
    const bad = `${file}\nticket,Nobody Ltd.,OLD-1009,${d1},,T-9009,${d1},07,,,1,h,100.00,13.00,0,yes,no,,,`;
    await expectError(postOpening(ctx, "bad.csv", bad), /errors\. Nothing was posted/);
    expect(await listOpeningBatches(ctx)).toEqual([]);
  });

  it("posts original invoices, keeps reported tax out of the register and applies only what was paid", async () => {
    const r = await postOpening(ctx, "opening.csv", file);
    expect(r).toMatchObject({ invoices: 3, tickets: 4, receipts: 2 });
    const old1 = await invoice("OLD-1001");
    expect([old1.status, old1.origin, Number(old1.gross_cents)]).toEqual(["issued", "opening", 180800]);
    expect(old1.pdf_file_id).not.toBeNull();

    const events = await db().many<{ number: string; tax_cents: string; tax_date: string }>(sql`
      SELECT i.number, e.tax_cents, e.tax_date::text FROM sales_tax_event e JOIN invoice i ON i.id = e.invoice_id
      WHERE e.company_id = ${c.companyId}`);
    expect(events.map((e) => [e.number, Number(e.tax_cents), e.tax_date])).toEqual([["OLD-1002", 13000, d2]]);
    const marked = await db().many<{ reported: string }>(sql`
      SELECT l.reported_before_tax_cents::text AS reported FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
      WHERE i.number = 'OLD-1001' AND i.company_id = ${c.companyId}`);
    expect(marked.map((m) => Number(m.reported))).toEqual([10400, 10400]);

    const allocations = await db().many<{ ticket: string; amount: string; applied_on: string }>(sql`
      SELECT ap.ticket_reference AS ticket, a.amount_cents::text AS amount, a.applied_on::text
      FROM receipt_allocation a JOIN invoice_line l ON l.id = a.invoice_line_id
      JOIN workslip_approval ap ON ap.workslip_id = l.workslip_id AND ap.superseded_at IS NULL
      WHERE a.company_id = ${c.companyId}`);
    expect(allocations).toEqual([{ ticket: "T-9002", amount: "40400", applied_on: yesterday }]);
    const cash = await db().one<{ amount_cents: string; treatment: string }>(sql`
      SELECT amount_cents::text, unapplied_treatment AS treatment FROM receipt WHERE company_id = ${c.companyId} AND reference = 'CHQ-2211'`);
    expect([Number(cash.amount_cents), cash.treatment]).toEqual([25000, "overpayment"]);
  });

  it("records pay already made and holds the rest until the batch is checked", async () => {
    expect(await holds("T-9002")).toBe(0);
    const paid = await db().one<{ amount: string }>(sql`
      SELECT s.amount_cents::text AS amount FROM obligation_settlement s JOIN payable_obligation o ON o.id = s.obligation_id
      WHERE o.workslip_id = ${await ticketId("T-9002")}`);
    expect(paid.amount).toBe("48000");
    expect(await holds("T-9001")).toBe(1);
    expect(await holds("T-9003")).toBe(1);

    // The customer pays T-9001 in full after cutover: still no draft while the import is unchecked.
    const old1 = await invoice("OLD-1001");
    const line = await db().one<{ id: string }>(sql`
      SELECT id FROM invoice_line WHERE invoice_id = ${old1.id} AND workslip_id = ${await ticketId("T-9001")}`);
    await receive(ctx, f.customer, "904", [[line.id, "904"]]);
    expect(await billsOf(c.companyId)).toEqual([]);
  });

  it("never posts the same file or the same row twice", async () => {
    const register = async () =>
      await db().one<{ n: number; tax: string }>(sql`
          SELECT count(*)::int AS n, coalesce(sum(tax_cents), 0)::text AS tax FROM sales_tax_event
          WHERE company_id = ${c.companyId}`);
    const before = await register();
    await expectError(postOpening(ctx, "opening.csv", file), /already posted/);
    const again = `${file}\n`; // a different file with the same rows
    const p = await previewOpening(ctx, "again.csv", again);
    expect(p.counts).toEqual({ new: 0, already_imported: 5, error: 0 });
    await expectError(postOpening(ctx, "again.csv", again), /already in the app/);
    const extra = `${HEADER}\nticket,Sample Paving Co.,OLD-1001,${d1},,T-9010,${d1},07,,,1,h,100.00,13.00,0,yes,no,,,`;
    const q = await previewOpening(ctx, "extra.csv", extra);
    expect(q.rows[0]!.errors.join(" ")).toMatch(/OLD-1001 is already in the app/);
    expect(await register()).toEqual(before);
  });

  it("drafts pay only after someone checks the batch", async () => {
    const [batch] = await listOpeningBatches(ctx);
    await expectError(verifyOpeningBatch(ctx, batch!.id, { note: "" }), /./);
    await verifyOpeningBatch(ctx, batch!.id, { note: "Agreed to the previous system's aged receivables" });
    expect(await holds("T-9001")).toBe(0);
    const list = await billsOf(c.companyId);
    expect(list.map((b) => [b.payee_key, b.status, b.net])).toEqual([[f.driverA, "draft", 48000]]);
    const detail = await getOpeningBatch(ctx, batch!.id);
    expect(detail.batch.status).toBe("verified");
    expect(detail.items).toHaveLength(5);
  });

  it("credits a reported opening invoice once, in the current period", async () => {
    const old3 = await invoice("OLD-1003");
    await creditInvoice(ctx, old3.id, {
      reason: "Billed twice in the old system",
      revision: await revisionOf(old3.id),
    });
    const credits = await db().many<{ tax_cents: string }>(sql`
      SELECT tax_cents::text FROM sales_tax_event WHERE invoice_id = ${old3.id}`);
    expect(credits.map((e) => Number(e.tax_cents))).toEqual([-2600]);
    await expectError(
      creditInvoice(ctx, old3.id, { reason: "Again", revision: await revisionOf(old3.id) }),
      /already been credited/,
    );
  });

  it("keeps opening receipts out of the period's money received", async () => {
    const weeks = await weeklyMoney(ctx, today);
    expect(weeks.reduce((s, w) => s + w.received, 0)).toBe(90400);
    const balances = await cutoffBalances(ctx, today);
    expect(balances.open!.invoices).toBe(2);
    expect(balances.draftBills).toEqual({ bills: 1, gross: 48000, drivers: 1, brokers: 0 });
  });

  it("balances every daily figure both ways", async () => {
    const figures = await dailyFigures(ctx, today);
    expect(figures.map((x) => [x.key, x.difference])).toEqual(figures.map((x) => [x.key, 0]));
    const tax = figures.find((x) => x.key === "tax_period")!;
    expect(tax.a).toBe(13000 - 2600);
  });

  it("is only for administrators", async () => {
    const finance = await join(c.companyId, await newUser("Finance"), ["finance"]);
    await expectError(previewOpening(finance, "opening.csv", file), /permission|not allowed|cannot/i);
  });
});

// ---------------------------------------------------------------------------
// L01 · directory imports
// ---------------------------------------------------------------------------

describe("L01 directory imports", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const customers = `name,legal_name,contact_name,email,phone,address_line1,address_line2,city,province,postal_code,notes,status
Imported Aggregates,Imported Aggregates Ltd.,Pat Lee,ap@example.test,905-555-0100,1 Quarry Rd,,Milton,ON,L9T 1A1,,active
Old Imported Paving,,,,,,,,,,,archived
`;

  it("previews, creates once, and recognises a replayed file", async () => {
    const p = await previewDirectoryImport(ctx, "customers", "customers.csv", customers);
    expect(p.counts).toMatchObject({ new: 2, error: 0 });
    const r = await commitDirectoryImport(ctx, "customers", "customers.csv", customers);
    expect(r).toEqual({ created: 2, skipped: 0, failed: [] });
    const rows = await db().many<{ name: string; status: string }>(sql`
      SELECT name, status FROM customer WHERE company_id = ${c.companyId} AND name LIKE '%Imported%' ORDER BY name`);
    expect(rows).toEqual([
      { name: "Imported Aggregates", status: "active" },
      { name: "Old Imported Paving", status: "archived" },
    ]);
    const again = await previewDirectoryImport(ctx, "customers", "customers.csv", customers);
    expect(again.counts).toMatchObject({ new: 0, already_imported: 2 });
    const r2 = await commitDirectoryImport(ctx, "customers", "customers.csv", customers);
    expect(r2.created).toBe(0);
  });

  it("flags names already in the app and rows with bad references", async () => {
    const dup = `name\nimported aggregates\n`;
    const p = await previewDirectoryImport(ctx, "customers", "dup.csv", dup);
    expect(p.rows[0]!.status).toBe("exists");
    const rates = `customer,job,material,unit,rate,tax_inclusive,effective_from,reason
Imported Aggregates,,,h,125.00,no,${FROM},Rate sheet
Nobody Ltd.,,,h,125.00,no,${FROM},
`;
    const q = await previewDirectoryImport(ctx, "customer_rates", "rates.csv", rates);
    expect(q.rows.map((r) => r.status)).toEqual(["new", "error"]);
    const r = await commitDirectoryImport(ctx, "customer_rates", "rates.csv", rates);
    expect(r.created).toBe(1);
  });

  it("imports sites and then jobs that name them", async () => {
    await commitDirectoryImport(
      ctx,
      "sites",
      "sites.csv",
      `name,address,province,notes,status\nImport Pit,1 Pit Rd,ON,,active\n`,
    );
    const jobs = `customer,code,name,description,pickup_site,dropoff_site,start_date,end_date,status
Imported Aggregates,J-1,Import job,,Import Pit,,${FROM},,active
`;
    const p = await previewDirectoryImport(ctx, "jobs", "jobs.csv", jobs);
    expect(p.rows.map((r) => [r.status, r.errors])).toEqual([["new", []]]);
    expect((await commitDirectoryImport(ctx, "jobs", "jobs.csv", jobs)).created).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// L05 · launch rules
// ---------------------------------------------------------------------------

describe("L05 launch: cutover, sign-offs and going live", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;

  it("guards the cutover date", async () => {
    await setCutoverDate(ctx, { cutover_date: today, revision: 0 });
    await expectError(setCutoverDate(ctx, { cutover_date: today, revision: 0 }), /changed after you opened/);
    const page = await launchPage(ctx);
    await expectError(
      setCutoverDate(ctx, { cutover_date: `${year + 3}-01-01`, revision: page.launch.revision }),
      /within the next year/,
    );
  });

  it("needs a note when a check is not needed", async () => {
    await expectError(signOff(ctx, { item: "training", outcome: "not_applicable" }), /./);
    await expectError(signOff(ctx, { item: "no_such_check", outcome: "done" }), /./);
  });

  it("refuses to go live until every required check passes, then records who authorized it", async () => {
    await expectError(goLive(ctx, { note: "Owner approved" }), /Not ready to go live/);

    await registration(ctx, "driver", f.driverA);
    await registration(ctx, "driver", f.driverB);
    await registration(ctx, "broker", f.north);
    await registration(ctx, "broker", f.west);
    await payRate(ctx, "driver", f.driverA, f.hours, "60");
    for (const area of OWNER_AREAS) await setOwner(ctx, { area, user_id: c.admin });
    for (const s of SIGNOFFS) {
      if (s.phase === "before" && (s.required || s.item === "opening_none")) {
        await signOff(ctx, { item: s.item, outcome: "done", note: "Checked in the test" });
      }
    }
    await withTx(async (tx) => {
      await recordBackupRun(tx, { kind: "backup", ok: true, backupName: "haulage-test-backup" });
      await recordBackupRun(tx, { kind: "restore_check", ok: true, backupName: "haulage-test-backup" });
    });
    const page = await launchPage(ctx);
    expect(page.goLiveBlockers).toEqual([]);
    await goLive(ctx, { note: "Owner approved on the phone" });
    const after = await launchPage(ctx);
    expect(after.launch.status).toBe("live");
    expect(after.daysToReconcile.length).toBeGreaterThan(0);
    await expectError(
      setCutoverDate(ctx, { cutover_date: yesterday, revision: after.launch.revision }),
      /live/,
    );
  });

  it("launches one company at a time", async () => {
    const other = await billingCompany();
    const page = await launchPage(other.ctx);
    expect(page.goLiveBlockers.join(" ")).toMatch(/already live here/);
  });

  it("records one daily reconciliation per day and needs a note only for differences", async () => {
    const figures = await dailyFigures(ctx, today);
    expect(figures.every((x) => x.difference === 0)).toBe(true);
    await recordDailyReconciliation(ctx, { check_date: today });
    await expectError(recordDailyReconciliation(ctx, { check_date: today }), /already/);
    await expectError(recordDailyReconciliation(ctx, { check_date: ago(400) }), /cutover/);
  });

  it("is for administrators only", async () => {
    const clerk = await join(c.companyId, await newUser("Clerk"), ["office_clerk"]);
    await expectError(signOff(clerk, { item: "training", outcome: "done" }), /./);
    await expectError(launchPage(clerk), /./);
  });
});

// ---------------------------------------------------------------------------
// L04 · exports
// ---------------------------------------------------------------------------

describe("L04 export rights and the company data export", async () => {
  const c = await billingCompany();
  const { ctx } = c;

  it("lets an administrator limit financial downloads to administrators", async () => {
    const finance = await join(c.companyId, await newUser("Finance"), ["finance"]);
    expect(await canExportFinancial(finance)).toBe(true);
    await setExportPolicy(ctx, { export_policy: "administrators" });
    expect(await canExportFinancial(finance)).toBe(false);
    expect(await canExportFinancial(ctx)).toBe(true);
    await expectError(setExportPolicy(finance, { export_policy: "viewers" }), /./);
    await setExportPolicy(ctx, { export_policy: "viewers" });
    expect(await canExportFinancial(finance)).toBe(true);
  });

  it("exports every company table with a manifest that matches the files", async () => {
    // v1.1: a company API key never leaves the app, not even encrypted.
    const { saveApiKey } = await import("@/domain/apiKeys");
    await saveApiKey(ctx, { api_key: "sk-ant-api03-invented-export-test-key-0000" });
    const out = await companyDataExport(ctx);
    const files = unzip(out.data);
    const manifest = JSON.parse(files.find((x) => x.name === "manifest.json")!.data.toString("utf8")) as {
      files: Array<{ file: string; rows: number; sha256: string }>;
    };
    const names = files.map((x) => x.name);
    expect(names).toContain("tables/customer.csv");
    expect(names).toContain("tables/truck.csv");
    expect(names.some((n) => /request_log|session|company_secret/.test(n))).toBe(false);
    expect(files.some((x) => x.data.toString("utf8").includes("invented-export-test-key"))).toBe(false);
    const { createHash } = await import("node:crypto");
    for (const m of manifest.files) {
      const body = files.find((x) => x.name === m.file)!.data;
      expect(createHash("sha256").update(body).digest("hex")).toBe(m.sha256);
    }
    const trucks = manifest.files.find((m) => m.file === "tables/truck.csv")!;
    expect(trucks.rows).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// C02 · monitoring status
// ---------------------------------------------------------------------------

describe("C02 monitoring status", () => {
  it("reports database, migrations, backups and open financial exceptions as counts", async () => {
    const { opsLogLine, opsStatus } = await import("@/domain/ops");
    const s = await opsStatus({ backupSource: "app" });
    expect(s.database.ok).toBe(true);
    expect(s.database.migrations_missing).toEqual([]);
    expect(s.backups.source).toBe("app");
    expect(s.companies.length).toBeGreaterThan(0);
    const log = JSON.parse(opsLogLine(s)) as Record<string, unknown>;
    expect(log).toMatchObject({ ops_check_run: 1, ok: s.ok, financial_exceptions: s.financial_exceptions });
    expect(JSON.stringify(log)).not.toMatch(/Test Haulage/);

    const aws = await opsStatus({ backupSource: "aws" });
    expect(aws.backups.backup_fresh).toBeNull();
    expect(aws.problems.some((p) => /backup|restore/i.test(p))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// L04 · restore verification: files, locked returns and counts
// ---------------------------------------------------------------------------

describe("L04 restore verification", async () => {
  const { renameSync } = await import("node:fs");
  const path = await import("node:path");
  const { verifyRestore } = await import("../../scripts/restore-verify");
  const { getWorksheet, reconcileOutside } = await import("@/domain/taxReturns");
  const { approveAndLock } = await import("@/domain/taxReturnExports");
  const c = await billingCompany();
  const { ctx, f } = c;
  const day = ago(70);
  const period = await db().one<{ id: string; revision: number }>(sql`
    SELECT id, revision FROM tax_reporting_period
    WHERE company_id = ${c.companyId} AND ${day}::date BETWEEN start_date AND end_date`);
  const ws = await approved(ctx, f, f.own07, day);
  const inv = await issued(ctx, f.customer, [ws], { invoiceDate: day });
  await reconcileOutside(ctx, period.id, { decision: "none", confirm: "on", revision: period.revision });
  const sheet = await getWorksheet(ctx, period.id);
  await approveAndLock(ctx, period.id, { fingerprint: sheet.fingerprint, confirm: "on" }, randomUUID());
  const filesDir = process.env.FILE_STORAGE_DIR!;
  const restoreUrl = process.env.TEST_DATABASE_URL!;

  it("passes when every file and locked return matches", async () => {
    const r = await verifyRestore({ restoreUrl, filesDir, meta: { backup: "haulage-test" } });
    const d = r.details as { returns: { locked: number; matching: number }; problems: string[] };
    expect(d.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(d.returns.locked).toBeGreaterThan(0);
    expect(d.returns.matching).toBe(d.returns.locked);
  });

  it("fails when an invoice PDF is missing", async () => {
    const key = (
      await db().one<{ storage_key: string }>(sql`
        SELECT f.storage_key FROM invoice i JOIN stored_file f ON f.id = i.pdf_file_id WHERE i.id = ${inv.id}`)
    ).storage_key;
    const file = path.join(filesDir, ...key.split("/"));
    renameSync(file, `${file}.moved`);
    try {
      const r = await verifyRestore({ restoreUrl, filesDir, meta: { backup: "haulage-test" } });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r.details)).toMatch(/missing/);
    } finally {
      renameSync(`${file}.moved`, file);
    }
  });
});

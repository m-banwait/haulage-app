import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { updateCustomerTaxRule } from "@/domain/billingSettings";
import { addTaxRegistration, createCustomer, createPayee } from "@/domain/directory";
import { createTruck } from "@/domain/fleet";
import { creditInvoice } from "@/domain/invoices";
import {
  approveBill,
  cancelBill,
  correctSettlement,
  getBillSettings,
  holdBillLine,
  recordEarlySettlement,
  recordSettlement,
  releaseBillHold,
  releaseHold,
  setObligationAmount,
  setPurchaseTaxRule,
  updateBillSettings,
} from "@/domain/payables";
import { addCustomerRate, addPayeeRate } from "@/domain/rates";
import {
  decideItc,
  getSupplierDocument,
  listSupplierDocuments,
  recordSupplierDocument,
} from "@/domain/supplierDocs";
import { applyReceipt, listPaymentMethods, postReceipt, reverseAllocation } from "@/domain/receipts";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import { ago, approved, billingCompany, issued, revisionOf, today, year } from "./billing-helpers";
import { db, join, newUser, sql } from "./helpers";

type Company = Awaited<ReturnType<typeof billingCompany>>;
const FROM = `${year - 1}-01-01`;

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

async function allocationOf(receiptId: string, lineId: string) {
  return (
    await db().one<{ id: string }>(sql`
      SELECT id FROM receipt_allocation WHERE receipt_id = ${receiptId} AND invoice_line_id = ${lineId}
      ORDER BY created_at DESC LIMIT 1`)
  ).id;
}

interface BillSummary {
  id: string;
  payee_type: string;
  payee_key: string;
  status: string;
  number: string | null;
  on_hold: boolean;
  revision: number;
  lines: number;
  net: number;
  gross: number;
  tickets: string[];
}

async function bills(companyId: string, payeeId?: string): Promise<BillSummary[]> {
  return db().many<BillSummary>(sql`
    SELECT b.id, b.payee_type, b.payee_key, b.status, b.number, b.on_hold, b.revision,
      count(l.id) FILTER (WHERE l.status = 'active')::int AS lines,
      coalesce(sum(l.net_cents) FILTER (WHERE l.status = 'active'), 0)::int AS net,
      coalesce(sum(l.gross_cents) FILTER (WHERE l.status = 'active'), 0)::int AS gross,
      coalesce(array_agg(l.workslip_id::text ORDER BY l.workslip_number) FILTER (WHERE l.status = 'active'), '{}') AS tickets
    FROM bill b LEFT JOIN bill_line l ON l.bill_id = b.id
    WHERE b.company_id = ${companyId} ${payeeId ? sql`AND b.payee_key = ${payeeId}` : sql.empty}
    GROUP BY b.id ORDER BY b.created_at`);
}

const openOnly = (list: BillSummary[]) =>
  list.filter((b) => b.status !== "closed" && b.status !== "cancelled");

async function linesFor(workslipId: string) {
  return db().many<{ status: string; bill_id: string; net_cents: string }>(sql`
    SELECT status, bill_id, net_cents FROM bill_line WHERE workslip_id = ${workslipId} ORDER BY added_at`);
}

async function holdsFor(workslipId: string) {
  return (
    await db().many<{ reason: string }>(sql`
      SELECT h.reason FROM payable_hold h JOIN payable_obligation o ON o.id = h.obligation_id
      WHERE o.workslip_id = ${workslipId} AND h.resolved_at IS NULL ORDER BY h.reason`)
  ).map((h) => h.reason);
}

async function exceptions(companyId: string) {
  return db().many<{ kind: string; resolved_at: string | null }>(sql`
    SELECT kind, resolved_at FROM payable_exception WHERE company_id = ${companyId} ORDER BY created_at`);
}

async function expectError(p: Promise<unknown>, pattern: RegExp, code?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).message).toMatch(pattern);
  if (code) expect((err as AppError).code).toBe(code);
}

async function registration(
  ctx: Ctx,
  type: "driver" | "broker",
  id: string,
  status: string,
  number?: string,
) {
  await addTaxRegistration(ctx, type, id, {
    status,
    gst_hst_number: number ?? "",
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

/** A customer whose sales are documented as exempt, so charges have no tax (arithmetic-only fixtures). */
async function exemptCustomer(c: Company, name: string) {
  const id = (await createCustomer(c.ctx, { name })).id;
  await updateCustomerTaxRule(c.ctx, id, {
    tax_treatment: "exempt",
    tax_treatment_reason: "Synthetic arithmetic fixture (no tax)",
    tax_treatment_evidence: "Test data only",
  });
  await addCustomerRate(c.ctx, { customer_id: id, unit_id: c.f.tonnes, rate: "50", effective_from: FROM });
  await addCustomerRate(c.ctx, { customer_id: id, unit_id: c.f.hours, rate: "100", effective_from: FROM });
  return id;
}

/** WORKPLAN section 4: T01 and T02 for North Broker at $35/t, T03 for a company driver at $60/h. */
async function workedExample() {
  const c = await billingCompany();
  const { ctx, f } = c;
  const cust = await exemptCustomer(c, "Worked Example Aggregates");
  await payRate(ctx, "broker", f.north, f.tonnes, "35");
  await payRate(ctx, "driver", f.driverA, f.hours, "60");
  await registration(ctx, "broker", f.north, "not_registered");
  await registration(ctx, "driver", f.driverA, "not_registered");
  const t01 = await approved(ctx, f, f.north07, ago(7), { customer_id: cust, quantity: "10" });
  const t02 = await approved(ctx, f, f.north07, ago(6), { customer_id: cust, quantity: "8" });
  const t03 = await approved(ctx, f, f.own07, ago(5), {
    customer_id: cust,
    unit_id: f.hours,
    billing_basis: "hour",
    quantity: "3",
  });
  const inv1 = await issued(ctx, cust, [t01, t02]);
  const inv2 = await issued(ctx, cust, [t03]);
  return { ...c, cust, t01, t02, t03, inv1, inv2 };
}

describe("worked example: drafts follow full payment of each ticket (B01, B02, B04)", async () => {
  const w = await workedExample();
  const { ctx, f } = w;
  let receiptB = "";

  it("receipt A ($850) drafts $350 for North Broker and $180 for the driver; T02 waits", async () => {
    await receive(ctx, w.cust, "850", [
      [w.inv1.line(w.t01), "500"],
      [w.inv1.line(w.t02), "50"],
      [w.inv2.line(w.t03), "300"],
    ]);
    const [broker] = await bills(w.companyId, f.north);
    const [driver] = await bills(w.companyId, f.driverA);
    expect([broker!.status, broker!.net, broker!.tickets]).toEqual(["draft", 35000, [w.t01]]);
    expect([driver!.status, driver!.net, driver!.tickets]).toEqual(["draft", 18000, [w.t03]]);
    expect(broker!.payee_type).toBe("broker");
    expect(driver!.payee_type).toBe("driver");
    expect(await linesFor(w.t02)).toEqual([]);
  });

  it("receipt B ($375, $350 applied) adds T02: North Broker's draft totals $630, the driver's stays $180", async () => {
    receiptB = (await receive(ctx, w.cust, "375", [[w.inv1.line(w.t02), "350"]])).id;
    const broker = openOnly(await bills(w.companyId, f.north));
    expect(broker.map((b) => [b.status, b.net, b.lines])).toEqual([["draft", 63000, 2]]);
    expect((await bills(w.companyId, f.driverA)).map((b) => b.net)).toEqual([18000]);
  });

  it("reversing $100 of B withdraws T02 and the draft returns to $350", async () => {
    await reverseAllocation(ctx, await allocationOf(receiptB, w.inv1.line(w.t02)), {
      amount: "100",
      reason: "Applied to the wrong ticket",
    });
    expect(openOnly(await bills(w.companyId, f.north)).map((b) => [b.net, b.lines])).toEqual([[35000, 1]]);
    const t02 = await linesFor(w.t02);
    expect(t02.map((l) => l.status)).toEqual(["withdrawn"]);
  });

  it("applying the $100 again restores exactly one T02 line", async () => {
    await applyReceipt(ctx, receiptB, {
      allocations: JSON.stringify([{ line_id: w.inv1.line(w.t02), amount: "100" }]),
    });
    expect(openOnly(await bills(w.companyId, f.north)).map((b) => [b.net, b.lines])).toEqual([[63000, 2]]);
    const t02 = await linesFor(w.t02);
    expect(t02.map((l) => l.status)).toEqual(["withdrawn", "active"]);
    // One obligation per ticket, across every retry.
    const obligations = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM payable_obligation WHERE workslip_id = ${w.t02}`);
    expect(obligations.n).toBe(1);
  });

  it("never puts a brokered ticket on a driver bill", async () => {
    const rows = await db().many<{ payee_type: string; assignment_type: string }>(sql`
      SELECT b.payee_type, ap.assignment_type FROM bill_line l JOIN bill b ON b.id = l.bill_id
      JOIN workslip_approval ap ON ap.id = l.approval_id WHERE l.company_id = ${w.companyId}`);
    for (const r of rows) expect(r.payee_type).toBe(r.assignment_type === "drivered" ? "driver" : "broker");
  });
});

describe("worked example step 4: coverage lost after the broker was paid", async () => {
  const w = await workedExample();
  const { ctx, f } = w;

  it("keeps the $630 payment, opens one exception and never bills T02 again", async () => {
    await receive(ctx, w.cust, "850", [
      [w.inv1.line(w.t01), "500"],
      [w.inv1.line(w.t02), "50"],
      [w.inv2.line(w.t03), "300"],
    ]);
    const receiptB = (await receive(ctx, w.cust, "375", [[w.inv1.line(w.t02), "350"]])).id;
    const [draft] = openOnly(await bills(w.companyId, f.north));
    const approvedBill = await approveBill(ctx, draft!.id, { revision: draft!.revision });
    expect(approvedBill.number).toMatch(/^BB-\d{4}$/);
    await recordSettlement(ctx, draft!.id, {
      settled_on: today,
      payment_method_id: await eft(ctx),
      reference: "EFT-OUT-1",
      amount: "630.00",
    });

    const allocation = await allocationOf(receiptB, w.inv1.line(w.t02));
    await reverseAllocation(ctx, allocation, { amount: "100", reason: "Returned by the bank" });
    let [paid] = await bills(w.companyId, f.north);
    expect([paid!.status, paid!.net, paid!.lines]).toEqual(["settled", 63000, 2]);
    expect((await exceptions(w.companyId)).map((e) => e.kind)).toEqual(["coverage_lost_after_settlement"]);

    // Same balance again (replay): no second exception.
    await applyReceipt(ctx, receiptB, {
      allocations: JSON.stringify([{ line_id: w.inv1.line(w.t02), amount: "100" }]),
    });
    await reverseAllocation(ctx, await allocationOf(receiptB, w.inv1.line(w.t02)), {
      amount: "100",
      reason: "Returned again",
    });
    expect((await exceptions(w.companyId)).filter((e) => !e.resolved_at)).toHaveLength(1);

    // Restoring coverage creates no second $280 bill.
    await applyReceipt(ctx, receiptB, {
      allocations: JSON.stringify([{ line_id: w.inv1.line(w.t02), amount: "100" }]),
    });
    const all = await bills(w.companyId, f.north);
    expect(all.map((b) => [b.status, b.net])).toEqual([["settled", 63000]]);
    [paid] = all;
    expect((await linesFor(w.t02)).map((l) => l.status)).toEqual(["active"]);
    // The customer receipt is untouched by the payment record.
    const r = await db().one<{ amount_cents: string; status: string }>(sql`
      SELECT amount_cents, status FROM receipt WHERE id = ${receiptB}`);
    expect([Number(r.amount_cents), r.status]).toEqual([37500, "posted"]);
  });
});

describe("approval and settlement rules (B03)", async () => {
  const w = await workedExample();
  const { ctx, f } = w;
  const r = await receive(ctx, w.cust, "1200", [
    [w.inv1.line(w.t01), "500"],
    [w.inv1.line(w.t02), "400"],
    [w.inv2.line(w.t03), "300"],
  ]);

  it("refuses an approval made from a stale preview", async () => {
    const [draft] = openOnly(await bills(w.companyId, f.north));
    await reverseAllocation(ctx, await allocationOf(r.id, w.inv1.line(w.t02)), {
      amount: "0.01",
      reason: "One cent short",
    });
    await expectError(
      approveBill(ctx, draft!.id, { revision: draft!.revision }),
      /changed since you opened it/,
    );
    const [now] = openOnly(await bills(w.companyId, f.north));
    expect([now!.net, now!.lines]).toEqual([35000, 1]);
    await applyReceipt(ctx, r.id, {
      allocations: JSON.stringify([{ line_id: w.inv1.line(w.t02), amount: "0.01" }]),
    });
  });

  it("freezes the approved bill, numbers it and stores a pay statement", async () => {
    const [draft] = openOnly(await bills(w.companyId, f.north));
    const res = await approveBill(ctx, draft!.id, { revision: draft!.revision });
    const b = await db().one<{
      status: string;
      approved_net_cents: string;
      approved_by: string;
      pdf_file_id: string | null;
      due_date: string;
    }>(
      sql`SELECT status, approved_net_cents, approved_by, pdf_file_id, due_date FROM bill WHERE id = ${draft!.id}`,
    );
    expect([b.status, Number(b.approved_net_cents), b.approved_by]).toEqual(["approved", 63000, ctx.userId]);
    expect(b.pdf_file_id).not.toBeNull();
    expect(res.number).toMatch(/^BB-/);
    // Approved bills are frozen in the database.
    await expect(
      db().exec(
        sql`UPDATE bill SET approved_net_cents = 1, approved_gross_cents = 1 WHERE id = ${draft!.id}`,
      ),
    ).rejects.toThrow(/frozen/);
  });

  it("puts an approved bill on hold when a ticket loses payment, and blocks settlement until re-approved", async () => {
    const [bill] = (await bills(w.companyId, f.north)).filter((b) => b.status === "approved");
    await reverseAllocation(ctx, await allocationOf(r.id, w.inv1.line(w.t01)), {
      amount: "500",
      reason: "Cheque returned",
    });
    const [held] = (await bills(w.companyId, f.north)).filter((b) => b.id === bill!.id);
    expect([held!.status, held!.on_hold, held!.net]).toEqual(["approved", true, 63000]);
    await expectError(
      recordSettlement(ctx, bill!.id, {
        settled_on: today,
        payment_method_id: await eft(ctx),
        amount: "630",
      }),
      /on hold/,
    );
    await expectError(releaseBillHold(ctx, bill!.id, { note: "Checked" }), /no longer fully paid/);
    await applyReceipt(ctx, r.id, {
      allocations: JSON.stringify([{ line_id: w.inv1.line(w.t01), amount: "500" }]),
    });
    await releaseBillHold(ctx, bill!.id, { note: "Customer paid again" });
    await expectError(
      recordSettlement(ctx, bill!.id, {
        settled_on: today,
        payment_method_id: await eft(ctx),
        amount: "600",
      }),
      /full amount/,
    );
    await recordSettlement(ctx, bill!.id, {
      settled_on: today,
      payment_method_id: await eft(ctx),
      reference: "CHQ 501",
      amount: "630.00",
    });
    expect((await bills(w.companyId, f.north))[0]!.status).toBe("settled");
  });

  it("corrects a payment recorded by mistake with a linked correction", async () => {
    const [bill] = await bills(w.companyId, f.north);
    await correctSettlement(ctx, bill!.id, { reason: "Recorded against the wrong bill" });
    const rows = await db().many<{ corrected_at: string | null; correction_reason: string | null }>(sql`
      SELECT corrected_at, correction_reason FROM bill_settlement WHERE bill_id = ${bill!.id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.correction_reason).toBe("Recorded against the wrong bill");
    expect((await bills(w.companyId, f.north))[0]!.status).toBe("approved");
  });

  it("cancels an approved, unpaid bill with a reason and redrafts its still-paid tickets", async () => {
    const [bill] = await bills(w.companyId, f.north);
    await cancelBill(ctx, bill!.id, { reason: "Wrong pay period" });
    const all = await bills(w.companyId, f.north);
    expect(all.map((b) => [b.status, b.net])).toEqual([
      ["cancelled", 0],
      ["draft", 63000],
    ]);
  });
});

describe("one payee per ticket and the 20-truck job (fleet acceptance test)", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  const drivers: string[] = [];
  const own: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const d = (await createPayee(ctx, "driver", { legal_name: `Fleet Driver ${String(i).padStart(2, "0")}` }))
      .id;
    drivers.push(d);
    await registration(ctx, "driver", d, "not_registered");
    await payRate(ctx, "driver", d, f.tonnes, "9.25");
    own.push(
      (
        await createTruck(ctx, {
          ownership: "own",
          unit_number: `1${String(i).padStart(2, "0")}`,
          in_service_from: FROM,
          driver_id: d,
        })
      ).id,
    );
  }
  const broker = (await createPayee(ctx, "broker", { legal_name: "Twenty Test Broker Ltd." })).id;
  await registration(ctx, "broker", broker, "registered", "123456789RT0001");
  await payRate(ctx, "broker", broker, f.tonnes, "35");
  const outside: string[] = [];
  for (let i = 13; i <= 20; i++) {
    outside.push(
      (
        await createTruck(ctx, {
          ownership: "brokered",
          broker_id: broker,
          unit_number: `1${i}`,
          in_service_from: FROM,
        })
      ).id,
    );
  }
  const tickets: string[] = [];
  for (const t of [...own, ...outside]) tickets.push(await approved(ctx, f, t, ago(3)));
  const inv = await issued(ctx, f.customer, tickets);
  // $100/t × 10 t + 13% HST = $1,130 per ticket.
  const paid = [...tickets.slice(0, 10), ...tickets.slice(12, 18)];

  it("pays 10 drivered and 6 brokered tickets: 10 driver lines, 6 broker lines, truck 19 waits", async () => {
    await receive(ctx, f.customer, "18580", [
      ...paid.map((t): [string, string] => [inv.line(t), "1130"]),
      [inv.line(tickets[18]!), "500"],
    ]);
    const all = openOnly(await bills(c.companyId));
    const driverBills = all.filter((b) => b.payee_type === "driver");
    const brokerBills = all.filter((b) => b.payee_type === "broker");
    expect(driverBills).toHaveLength(10);
    expect(driverBills.every((b) => b.lines === 1 && b.net === 9250)).toBe(true);
    expect(brokerBills.map((b) => [b.lines, b.net, b.gross])).toEqual([[6, 6 * 35000, 6 * 39550]]);
    expect(await linesFor(tickets[18]!)).toEqual([]);
  });

  it("finishes payment: 12 driver lines across 12 drivers and 8 lines on one broker draft", async () => {
    const rest = tickets.filter((t) => !paid.includes(t));
    await receive(
      ctx,
      f.customer,
      String(rest.length * 1130 - 500),
      rest.map((t): [string, string] => [inv.line(t), t === tickets[18] ? "630" : "1130"]),
    );
    const all = openOnly(await bills(c.companyId));
    const driverBills = all.filter((b) => b.payee_type === "driver");
    expect(driverBills).toHaveLength(12);
    expect(new Set(driverBills.map((b) => b.payee_key))).toEqual(new Set(drivers));
    const brokerBills = all.filter((b) => b.payee_type === "broker");
    expect(brokerBills.map((b) => b.lines)).toEqual([8]);
    const billed = all.flatMap((b) => b.tickets);
    expect(new Set(billed)).toEqual(new Set(tickets));
    expect(billed).toHaveLength(20);
    for (const t of outside.map((_, i) => tickets[12 + i]!)) {
      expect(driverBills.some((b) => b.tickets.includes(t))).toBe(false);
    }
  });

  it("refuses a ticket on another payee's bill, in the database", async () => {
    const all = openOnly(await bills(c.companyId));
    const driverBill = all.find((b) => b.payee_type === "driver")!;
    const brokerLine = await db().one<Record<string, unknown>>(sql`
      SELECT * FROM bill_line WHERE workslip_id = ${tickets[12]!} AND status = 'active'`);
    await expect(
      db().exec(sql`
        INSERT INTO bill_line (company_id, bill_id, obligation_id, workslip_id, approval_id, workslip_number,
          ticket_reference, service_date, truck_id, unit_number, quantity, unit_code, basis, net_cents, tax_code,
          tax_rate, tax_cents, gross_cents)
        SELECT company_id, ${driverBill.id}, obligation_id, workslip_id, approval_id, workslip_number, ticket_reference,
          service_date, truck_id, unit_number, quantity, unit_code, basis, net_cents, tax_code, tax_rate, tax_cents,
          gross_cents
        FROM bill_line WHERE id = ${brokerLine.id as string}`),
    ).rejects.toThrow();
  });
});

describe("two brokers each see only their own trucks", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  for (const b of [f.north, f.west]) {
    await registration(ctx, "broker", b, "not_registered");
    await payRate(ctx, "broker", b, f.tonnes, "30");
  }
  const north = [await approved(ctx, f, f.north07, ago(2)), await approved(ctx, f, f.north07, ago(1))];
  const west = [await approved(ctx, f, f.west07, ago(2)), await approved(ctx, f, f.west07, ago(1))];
  const inv = await issued(ctx, f.customer, [...north, ...west]);

  it("splits the paid tickets by broker", async () => {
    await receive(
      ctx,
      f.customer,
      "4520",
      [...north, ...west].map((t): [string, string] => [inv.line(t), "1130"]),
    );
    const [n] = await bills(c.companyId, f.north);
    const [wst] = await bills(c.companyId, f.west);
    expect(n!.tickets.sort()).toEqual([...north].sort());
    expect(wst!.tickets.sort()).toEqual([...west].sort());
  });
});

describe("a ticket one cent short is never drafted (Ontario $600 + $530 test)", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  await registration(ctx, "driver", f.driverA, "not_registered");
  await payRate(ctx, "driver", f.driverA, f.tonnes, "9.25");
  const t = await approved(ctx, f, f.own07, ago(4));
  const inv = await issued(ctx, f.customer, [t]);

  it("waits after $600, waits at $1,129.99 and drafts once the last cent is paid", async () => {
    await receive(ctx, f.customer, "600", [[inv.line(t), "600"]]);
    expect(await bills(c.companyId)).toEqual([]);
    await receive(ctx, f.customer, "529.99", [[inv.line(t), "529.99"]]);
    expect(await bills(c.companyId)).toEqual([]);
    await receive(ctx, f.customer, "0.01", [[inv.line(t), "0.01"]]);
    const all = await bills(c.companyId);
    expect(all.map((b) => [b.payee_type, b.net, b.lines])).toEqual([["driver", 9250, 1]]);
  });

  it("withdraws the line and closes the empty draft when the invoice is credited", async () => {
    await creditInvoice(ctx, inv.id, {
      reason: "Wrong customer",
      return_money: "on",
      revision: await revisionOf(inv.id),
    });
    const all = await bills(c.companyId);
    expect(all.map((b) => [b.status, b.lines])).toEqual([["closed", 0]]);
  });
});

describe("holds, overrides and early settlement (B01, B03, B05)", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  const t1 = await approved(ctx, f, f.own08, ago(6));
  const t2 = await approved(ctx, f, f.own08, ago(5));
  const t3 = await approved(ctx, f, f.own08, ago(4));
  const inv = await issued(ctx, f.customer, [t1, t2, t3]);

  it("holds a fully paid ticket with no rate or registration, with a reason and an owner", async () => {
    await receive(ctx, f.customer, "1130", [[inv.line(t1), "1130"]]);
    expect(await holdsFor(t1)).toEqual(["missing_rate", "payee_tax_unknown"]);
    const owners = await db().many<{ owner: string; detail: string }>(sql`
      SELECT h.owner, h.detail FROM payable_hold h JOIN payable_obligation o ON o.id = h.obligation_id
      WHERE o.workslip_id = ${t1}`);
    expect(owners.every((h) => h.owner.length > 0 && h.detail.length > 0)).toBe(true);
    expect(await bills(c.companyId)).toEqual([]);
  });

  it("releases the holds by itself once the registration and a rate are recorded", async () => {
    await registration(ctx, "driver", f.driverB, "registered", "987654321RT0001");
    expect(await holdsFor(t1)).toEqual(["missing_rate"]);
    await payRate(ctx, "driver", f.driverB, f.tonnes, "10");
    expect(await holdsFor(t1)).toEqual([]);
    const [b] = await bills(c.companyId);
    // Registered driver: $100 + 13% HST.
    expect([b!.net, b!.gross]).toEqual([10000, 11300]);
    const o = await db().one<{ rate_source: string }>(sql`
      SELECT rate_source FROM payable_obligation WHERE workslip_id = ${t1}`);
    expect(o.rate_source).toBe("later");
  });

  it("holds a drafted ticket by hand and releases it again", async () => {
    const line = await db().one<{ id: string }>(sql`
      SELECT id FROM bill_line WHERE workslip_id = ${t1} AND status = 'active'`);
    await holdBillLine(ctx, line.id, { reason: "Driver disputes the hours" });
    expect(await holdsFor(t1)).toEqual(["manual"]);
    expect(openOnly(await bills(c.companyId))).toEqual([]);
    const hold = await db().one<{ id: string }>(sql`
      SELECT h.id FROM payable_hold h JOIN payable_obligation o ON o.id = h.obligation_id
      WHERE o.workslip_id = ${t1} AND h.resolved_at IS NULL`);
    await releaseHold(ctx, hold.id, { note: "Hours confirmed with the driver" });
    expect(openOnly(await bills(c.companyId)).map((b) => b.lines)).toEqual([1]);
    expect((await linesFor(t1)).map((l) => l.status)).toEqual(["withdrawn", "active"]);
  });

  it("sets one ticket's pay by hand with a reason (audited override)", async () => {
    await receive(ctx, f.customer, "1130", [[inv.line(t2), "1130"]]);
    const line = await db().one<{ id: string }>(sql`
      SELECT id FROM bill_line WHERE workslip_id = ${t2} AND status = 'active'`);
    await holdBillLine(ctx, line.id, { reason: "Agreed a different amount" });
    const o = await db().one<{ id: string }>(
      sql`SELECT id FROM payable_obligation WHERE workslip_id = ${t2}`,
    );
    await setObligationAmount(ctx, o.id, { amount: "120.00", reason: "Waiting time agreed by phone" });
    const hold = await db().one<{ id: string }>(sql`
      SELECT id FROM payable_hold WHERE obligation_id = ${o.id} AND resolved_at IS NULL`);
    await releaseHold(ctx, hold.id, { note: "Amount agreed" });
    const active = await db().one<{ net_cents: string; basis: string }>(sql`
      SELECT net_cents, basis FROM bill_line WHERE workslip_id = ${t2} AND status = 'active'`);
    expect([Number(active.net_cents), active.basis]).toEqual([12000, "override"]);
    const audit = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM audit_event WHERE company_id = ${c.companyId} AND operation = 'payable.set_amount'`);
    expect(audit.n).toBe(1);
  });

  it("records a payment made before the customer paid, and never proposes paying it again", async () => {
    await recordEarlySettlement(
      ctx,
      t3,
      {
        settled_on: today,
        payment_method_id: await eft(ctx),
        reference: "ADV-1",
        amount: "100",
        reason: "Driver needed fuel money",
      },
      null,
    );
    await receive(ctx, f.customer, "1130", [[inv.line(t3), "1130"]]);
    expect(await linesFor(t3)).toEqual([]);
    await expectError(
      recordEarlySettlement(
        ctx,
        t3,
        { settled_on: today, payment_method_id: await eft(ctx), amount: "100", reason: "Again" },
        null,
      ),
      /already recorded/,
    );
  });
});

describe("purchase GST/HST rules (T02)", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  await registration(ctx, "broker", f.north, "registered", "111111111RT0001");
  await payRate(ctx, "broker", f.north, f.tonnes, "35");
  const t = await approved(ctx, f, f.north07, ago(3));
  const t2 = await approved(ctx, f, f.north07, ago(2));
  const inv = await issued(ctx, f.customer, [t, t2]);

  it("never zero-rates a driver, and needs a written reason for a zero-rated broker", async () => {
    await expectError(
      setPurchaseTaxRule(ctx, "driver", f.driverA, { rule: "zero_rated_freight" }),
      /brokers only/,
    );
    await expectError(setPurchaseTaxRule(ctx, "broker", f.north, { rule: "zero_rated_freight" }), /reason/);
  });

  it("charges HST for a registered broker, and nothing once interlining is reviewed", async () => {
    await receive(ctx, f.customer, "1130", [[inv.line(t), "1130"]]);
    const [first] = await bills(c.companyId);
    expect([first!.net, first!.gross]).toEqual([35000, 39550]);
    await setPurchaseTaxRule(ctx, "broker", f.north, {
      rule: "zero_rated_freight",
      reason: "Interlining: continuous movement, contract IL-1 on file",
    });
    await receive(ctx, f.customer, "1130", [[inv.line(t2), "1130"]]);
    const zr = await db().one<{ tax_code: string; tax_cents: string }>(sql`
      SELECT tax_code, tax_cents FROM bill_line WHERE workslip_id = ${t2}`);
    expect([zr.tax_code, Number(zr.tax_cents)]).toEqual(["ZR-FREIGHT", 0]);
  });

  it("holds new tickets while the rule is under review", async () => {
    await setPurchaseTaxRule(ctx, "broker", f.north, { rule: "review", reason: "Checking the contract" });
    const t3 = await approved(ctx, f, f.north07, ago(1));
    const inv3 = await issued(ctx, f.customer, [t3]);
    await receive(ctx, f.customer, "1130", [[inv3.line(t3), "1130"]]);
    expect(await holdsFor(t3)).toEqual(["purchase_tax_review"]);
  });
});

describe("bill settings and access", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const clerk = await join(c.companyId, await newUser("Clerk"), ["office_clerk"]);
  const finance = await join(c.companyId, await newUser("Finance"), ["finance"]);
  const w = await workedExample();

  it("lets an administrator change pay periods and numbering, but never back", async () => {
    const s = await getBillSettings(ctx);
    expect([s.pay_period, s.payee_terms_days, s.driver_prefix, s.driver_next]).toEqual([
      "weekly",
      14,
      "DB-",
      1001,
    ]);
    await updateBillSettings(ctx, {
      pay_period: "biweekly",
      pay_period_anchor: "2026-01-05",
      payee_terms_days: "21",
      driver_prefix: "DRV-",
      driver_next: "2001",
      broker_prefix: "BRK-",
      broker_next: "3001",
      bill_approval_policy: "finance",
      settlement_policy: "finance",
      revision: s.revision,
    });
    const after = await getBillSettings(ctx);
    expect([after.pay_period, after.payee_terms_days, after.driver_prefix, after.driver_next]).toEqual([
      "biweekly",
      21,
      "DRV-",
      2001,
    ]);
    await expectError(updateBillSettings(finance, { ...after, revision: after.revision }), /permission/);
  });

  it("refuses bills to a clerk and lets finance approve unless only administrators may", async () => {
    await expectError(getBillSettings(clerk), /permission/);
    const fin = await join(w.companyId, await newUser("Finance 2"), ["finance"]);
    await receive(w.ctx, w.cust, "1200", [
      [w.inv1.line(w.t01), "500"],
      [w.inv1.line(w.t02), "400"],
      [w.inv2.line(w.t03), "300"],
    ]);
    const s = await getBillSettings(w.ctx);
    await updateBillSettings(w.ctx, {
      ...s,
      bill_approval_policy: "administrator",
      settlement_second_person: "on",
      revision: s.revision,
    });
    const [draft] = openOnly(await bills(w.companyId, w.f.north));
    await expectError(approveBill(fin, draft!.id, { revision: draft!.revision }), /only an Administrator/);
    await approveBill(w.ctx, draft!.id, { revision: draft!.revision });
    await expectError(
      recordSettlement(w.ctx, draft!.id, {
        settled_on: today,
        payment_method_id: await eft(w.ctx),
        amount: "630",
      }),
      /approved a bill cannot also record/,
    );
    await recordSettlement(fin, draft!.id, {
      settled_on: today,
      payment_method_id: await eft(w.ctx),
      amount: "630",
    });
  });
});

describe("supplier invoices and input tax credits (T04, T05, B05)", async () => {
  const c = await billingCompany();
  const { ctx, f } = c;
  const reviewer = await join(c.companyId, await newUser("Tax Reviewer"), ["finance"]);
  clerks.set(c.companyId, await join(c.companyId, await newUser("Docs Clerk"), ["office_clerk"]));
  await registration(ctx, "driver", f.driverA, "registered", "222222222RT0001");
  // $60 per hour: 10 hours = $600, plus $78 HST.
  await payRate(ctx, "driver", f.driverA, f.hours, "60");
  await addCustomerRate(ctx, {
    customer_id: f.customer,
    unit_id: f.hours,
    rate: "120",
    effective_from: FROM,
  });
  const t = await approved(ctx, f, f.own07, ago(10), {
    unit_id: f.hours,
    billing_basis: "hour",
    quantity: "10",
  });
  const t2 = await approved(ctx, f, f.own07, ago(9), {
    unit_id: f.hours,
    billing_basis: "hour",
    quantity: "10",
  });
  let invoiceId = "";

  const evidence = {
    shown_supplier_name: "Alex Example",
    shown_registration: "222222222RT0001",
    shows_tax: "on",
    shows_buyer: "on",
    shows_description: "on",
    shows_terms: "on",
  };

  it("records the driver's $600 + $78 invoice before the customer pays, and it is ready to claim", async () => {
    const r = await recordSupplierDocument(
      ctx,
      {
        payee_type: "driver",
        payee_id: f.driverA,
        kind: "invoice",
        number: "AE-0042",
        document_date: ago(8),
        received_on: ago(7),
        net: "600",
        tax: "78",
        total: "678",
        ...evidence,
        lines: JSON.stringify([{ workslip_id: t, net: "600", tax: "78" }]),
      },
      null,
    );
    invoiceId = r.id;
    const d = await getSupplierDocument(ctx, invoiceId);
    expect([d.itc_status, d.itc_eligible, d.tier]).toEqual(["ready", 7800, "500_plus"]);
    expect(d.differences.map((x) => [x.expected_net, x.expected_tax, x.differs])).toEqual([
      [60000, 7800, false],
    ]);
  });

  it("refuses the same document twice and the same ticket on a second invoice", async () => {
    const again = {
      payee_type: "driver",
      payee_id: f.driverA,
      kind: "invoice",
      number: " ae-0042 ",
      document_date: ago(8),
      received_on: ago(7),
      net: "600",
      tax: "78",
      total: "678",
      lines: JSON.stringify([{ workslip_id: t2, net: "600", tax: "78" }]),
    };
    await expectError(recordSupplierDocument(ctx, again, null), /already recorded/);
    await expectError(
      recordSupplierDocument(
        ctx,
        { ...again, number: "AE-0043", lines: JSON.stringify([{ workslip_id: t, net: "600", tax: "78" }]) },
        null,
      ),
      /already on supplier invoice AE-0042/,
    );
    await expectError(
      recordSupplierDocument(ctx, { ...again, number: "AE-0044", total: "679" }, null),
      /must equal the total/,
    );
  });

  it("claims $78 once, in the document's period, whether or not the customer has paid", async () => {
    const d = await getSupplierDocument(ctx, invoiceId);
    await expectError(
      decideItc(clerkOf(c), invoiceId, { decision: "claim", revision: d.revision }),
      /permission/,
    );
    await decideItc(reviewer, invoiceId, { decision: "claim", revision: d.revision });
    const events = await db().many<{ event_type: string; itc_cents: string; tax_date: string }>(sql`
      SELECT event_type, itc_cents, tax_date FROM purchase_tax_event WHERE company_id = ${c.companyId}`);
    expect(events.map((e) => [e.event_type, Number(e.itc_cents), e.tax_date])).toEqual([
      ["itc_claimed", 7800, ago(8)],
    ]);
    const after = await getSupplierDocument(ctx, invoiceId);
    await expectError(
      decideItc(reviewer, invoiceId, { decision: "claim", revision: after.revision }),
      /already been claimed/,
    );
  });

  it("a later draft, approval and settlement add no second credit", async () => {
    const inv = await issued(ctx, f.customer, [t]);
    const gross = await db().one<{ gross_cents: string }>(sql`
      SELECT gross_cents FROM invoice_line WHERE id = ${inv.line(t)}`);
    const amount = (Number(gross.gross_cents) / 100).toFixed(2);
    await receive(ctx, f.customer, amount, [[inv.line(t), amount]]);
    const [draft] = openOnly(await bills(c.companyId, f.driverA));
    expect([draft!.net, draft!.gross]).toEqual([60000, 67800]);
    await approveBill(ctx, draft!.id, { revision: draft!.revision });
    await recordSettlement(ctx, draft!.id, {
      settled_on: today,
      payment_method_id: await eft(ctx),
      amount: "678",
    });
    const n = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM purchase_tax_event WHERE company_id = ${c.companyId}`);
    expect(n.n).toBe(1);
  });

  it("a supplier credit note on a claimed invoice reduces the credit once", async () => {
    await recordSupplierDocument(
      ctx,
      {
        payee_type: "driver",
        payee_id: f.driverA,
        kind: "credit_note",
        original_id: invoiceId,
        number: "AE-CN-1",
        document_date: ago(2),
        received_on: ago(1),
        net: "100",
        tax: "13",
        total: "113",
        ...evidence,
        lines: JSON.stringify([{ workslip_id: t, net: "100", tax: "13" }]),
      },
      null,
    );
    const events = await db().many<{ event_type: string; itc_cents: string }>(sql`
      SELECT event_type, itc_cents FROM purchase_tax_event WHERE company_id = ${c.companyId} ORDER BY created_at`);
    expect(events.map((e) => [e.event_type, Number(e.itc_cents)])).toEqual([
      ["itc_claimed", 7800],
      ["itc_reduced", -1300],
    ]);
    await expectError(
      recordSupplierDocument(
        ctx,
        {
          payee_type: "driver",
          payee_id: f.driverA,
          kind: "credit_note",
          original_id: invoiceId,
          number: "AE-CN-2",
          document_date: ago(1),
          received_on: ago(1),
          net: "600",
          tax: "78",
          total: "678",
        },
        null,
      ),
      /more than the original/,
    );
  });

  it("defers unexpected tax from a zero-rated broker and flags price differences", async () => {
    await registration(ctx, "broker", f.north, "registered", "333333333RT0001");
    await setPurchaseTaxRule(ctx, "broker", f.north, {
      rule: "zero_rated_freight",
      reason: "Interlining, contract IL-7",
    });
    await payRate(ctx, "broker", f.north, f.tonnes, "35");
    const b = await approved(ctx, f, f.north07, ago(3));
    const r = await recordSupplierDocument(
      ctx,
      {
        payee_type: "broker",
        payee_id: f.north,
        kind: "invoice",
        number: "NB-77",
        document_date: ago(2),
        received_on: ago(2),
        net: "360",
        tax: "46.80",
        total: "406.80",
        shown_supplier_name: "North Test Broker Ltd.",
        shown_registration: "333333333RT0001",
        shows_tax: "on",
        lines: JSON.stringify([{ workslip_id: b, net: "360", tax: "46.80" }]),
      },
      null,
    );
    const d = await getSupplierDocument(ctx, r.id);
    expect(d.itc_status).toBe("deferred");
    expect(d.itc_missing.join(" ")).toMatch(/zero-rated/);
    expect(d.differences.map((x) => [x.expected_net, x.expected_tax, x.differs])).toEqual([[35000, 0, true]]);
    await expectError(decideItc(reviewer, r.id, { decision: "claim", revision: d.revision }), /not complete/);
    await decideItc(reviewer, r.id, {
      decision: "reject",
      note: "Asked for a corrected invoice",
      revision: d.revision,
    });
    expect((await getSupplierDocument(ctx, r.id)).itc_status).toBe("rejected");
  });

  it("refuses supplier documents to a clerk", async () => {
    await expectError(listSupplierDocuments(clerkOf(c)), /permission/);
  });
});

const clerks = new Map<string, Ctx>();
function clerkOf(c: Company): Ctx {
  return clerks.get(c.companyId)!;
}

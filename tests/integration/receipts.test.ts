import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { updateCustomerTaxRule } from "@/domain/billingSettings";
import {
  agingAsOf,
  allocationHistory,
  customerPosition,
  invoiceCollection,
  receiptsByMonth,
  statementData,
  statementPdf,
  ticketCollection,
  truckCollections,
} from "@/domain/collections";
import { createCustomer } from "@/domain/directory";
import { creditInvoice, getInvoice } from "@/domain/invoices";
import { addCustomerRate } from "@/domain/rates";
import {
  applyReceipt,
  classifyUnapplied,
  decideReversedAdvance,
  getReceipt,
  getReceiptSettings,
  listPaymentMethods,
  listReceipts,
  moveAllocation,
  openTickets,
  postReceipt,
  previewReceipt,
  receiptDocument,
  reverseAllocation,
  reverseReceipt,
  updateReceiptSettings,
} from "@/domain/receipts";
import { addDays } from "@/lib/dates";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import {
  ago,
  approved,
  billingCompany,
  expectFieldError,
  issued,
  revisionOf,
  today,
  year,
} from "./billing-helpers";
import { db, join, newCompany, newUser, sql } from "./helpers";

type Company = Awaited<ReturnType<typeof billingCompany>>;

async function eft(ctx: Ctx): Promise<string> {
  return (await listPaymentMethods(ctx)).find((m) => m.name === "EFT")!.id;
}

/** Posts a receipt. Amounts are typed the way staff type them ("565.00"). */
async function receive(
  ctx: Ctx,
  customerId: string,
  amount: string,
  allocations: Array<[lineId: string, amount: string]> = [],
  extra: Record<string, unknown> = {},
) {
  return postReceipt(
    ctx,
    {
      customer_id: customerId,
      received_on: today,
      payment_method_id: await eft(ctx),
      reference: `EFT-${randomUUID().slice(0, 8)}`,
      amount,
      allocations: JSON.stringify(allocations.map(([line_id, a]) => ({ line_id, amount: a }))),
      ...extra,
    },
    null,
  );
}

async function allocationId(receiptId: string, lineId: string): Promise<string> {
  return (
    await db().one<{ id: string }>(sql`
      SELECT id FROM receipt_allocation WHERE receipt_id = ${receiptId} AND invoice_line_id = ${lineId}
      ORDER BY created_at LIMIT 1`)
  ).id;
}

async function receiptTaxEvents(companyId: string) {
  return db().many<{ event_type: string; base_cents: string; tax_cents: string; tax_date: string }>(sql`
    SELECT event_type, base_cents, tax_cents, tax_date FROM sales_tax_event
    WHERE company_id = ${companyId} AND event_type NOT IN ('invoice_issued', 'credit_note')
    ORDER BY created_at`);
}

/** A customer whose sales are documented as exempt, so charges have no tax (arithmetic-only fixtures). */
async function exemptCustomer(c: Company, name: string) {
  const id = (await createCustomer(c.ctx, { name })).id;
  await updateCustomerTaxRule(c.ctx, id, {
    tax_treatment: "exempt",
    tax_treatment_reason: "Synthetic arithmetic fixture (no tax)",
    tax_treatment_evidence: "Test data only",
  });
  await addCustomerRate(c.ctx, {
    customer_id: id,
    unit_id: c.f.tonnes,
    rate: "50",
    effective_from: `${year - 1}-01-01`,
  });
  await addCustomerRate(c.ctx, {
    customer_id: id,
    unit_id: c.f.hours,
    rate: "100",
    effective_from: `${year - 1}-01-01`,
  });
  return id;
}

function lastMonthEnd(): string {
  return addDays(`${today.slice(0, 7)}-01`, -1);
}

describe("worked example: $850 then $375 against $1,200 (R01–R04)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const cust = await exemptCustomer(c, "Worked Example Aggregates");
  const t01 = await approved(ctx, c.f, c.f.north07, ago(7), { customer_id: cust, quantity: "10" });
  const t02 = await approved(ctx, c.f, c.f.north07, ago(6), { customer_id: cust, quantity: "8" });
  const t03 = await approved(ctx, c.f, c.f.own07, ago(5), {
    customer_id: cust,
    unit_id: c.f.hours,
    billing_basis: "hour",
    quantity: "3",
  });
  const inv1 = await issued(ctx, cust, [t01, t02]);
  const inv2 = await issued(ctx, cust, [t03]);
  let receiptA = "";
  let receiptB = "";

  it("lists each open ticket with its total and balance", async () => {
    const open = await openTickets(ctx, cust);
    expect(open.map((t) => [t.invoice_number, t.workslip_id, t.gross, t.open])).toEqual([
      [inv1.number, t01, 50000, 50000],
      [inv1.number, t02, 40000, 40000],
      [inv2.number, t03, 30000, 30000],
    ]);
  });

  it("previews receipt A without saving anything", async () => {
    const preview = await previewReceipt(ctx, {
      customer_id: cust,
      received_on: today,
      payment_method_id: await eft(ctx),
      amount: "850",
      allocations: JSON.stringify([
        { line_id: inv1.line(t01), amount: "500" },
        { line_id: inv1.line(t02), amount: "50" },
        { line_id: inv2.line(t03), amount: "300" },
      ]),
    });
    expect([preview.applied, preview.unapplied]).toEqual([85000, 0]);
    expect(preview.counts).toEqual({ fully_paid: 2, partly_paid: 1, still_unpaid: 0 });
    expect(preview.invoices.map((i) => [i.number, i.open_after, i.status_after])).toEqual([
      [inv1.number, 35000, "partly_paid"],
      [inv2.number, 0, "paid"],
    ]);
    const n = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM receipt WHERE company_id = ${c.companyId}`,
    );
    expect(n.n).toBe(0);
  });

  it("posts receipt A: invoice 1001 has $350 open and invoice 1002 is paid", async () => {
    const a = await receive(ctx, cust, "850.00", [
      [inv1.line(t01), "500"],
      [inv1.line(t02), "50"],
      [inv2.line(t03), "300"],
    ]);
    receiptA = a.id;
    expect(a.number).toBe("RC-1001");
    expect((await invoiceCollection(ctx, inv1.id))!).toMatchObject({
      applied: 55000,
      open: 35000,
      status: "partly_paid",
    });
    expect((await invoiceCollection(ctx, inv2.id))!).toMatchObject({
      applied: 30000,
      open: 0,
      status: "paid",
    });
    expect((await ticketCollection(ctx, t02))!).toMatchObject({
      applied: 5000,
      open: 35000,
      status: "partly_paid",
    });
    expect((await getReceipt(ctx, a.id)).receipt).toMatchObject({ applied: 85000, unapplied: 0 });
  });

  it("posts receipt B: $350 to T02 leaves $25 unapplied and both invoices paid", async () => {
    const b = await receive(ctx, cust, "375", [[inv1.line(t02), "350"]]);
    receiptB = b.id;
    expect(b.number).toBe("RC-1002");
    expect((await getReceipt(ctx, b.id)).receipt).toMatchObject({ applied: 35000, unapplied: 2500 });
    expect((await invoiceCollection(ctx, inv1.id))!.open).toBe(0);
    expect((await invoiceCollection(ctx, inv2.id))!.open).toBe(0);
    expect((await listReceipts(ctx, { view: "unapplied" })).map((r) => r.number)).toEqual(["RC-1002"]);
  });

  it("reverses $100 of B: T02 reopens for $100 and B has $125 unapplied", async () => {
    await expectFieldError(
      reverseAllocation(ctx, await allocationId(receiptB, inv1.line(t02)), { amount: "100", reason: "" }),
      "reason",
      /reason/,
    );
    await reverseAllocation(ctx, await allocationId(receiptB, inv1.line(t02)), {
      amount: "100",
      reason: "Remittance said T02 was short-loaded",
    });
    expect((await ticketCollection(ctx, t02))!).toMatchObject({ open: 10000, status: "partly_paid" });
    expect((await getReceipt(ctx, receiptB)).receipt).toMatchObject({ applied: 25000, unapplied: 12500 });
  });

  it("applies the $100 again and T02 is paid once, with history kept", async () => {
    await applyReceipt(ctx, receiptB, {
      allocations: JSON.stringify([{ line_id: inv1.line(t02), amount: "100" }]),
    });
    expect((await ticketCollection(ctx, t02))!).toMatchObject({ applied: 40000, open: 0, status: "paid" });
    const detail = await getReceipt(ctx, receiptB);
    expect(detail.receipt).toMatchObject({ applied: 35000, unapplied: 2500 });
    expect(detail.allocations.map((a) => [a.amount, a.reversed])).toEqual([
      [35000, 10000],
      [10000, 0],
    ]);
    expect(detail.reversals).toHaveLength(1);
    expect(detail.documents.map((d) => d.version)).toEqual([3, 2, 1]);
  });

  it("keeps every receipt PDF version, newest first by default", async () => {
    const latest = await receiptDocument(ctx, receiptB);
    expect(latest.filename).toBe("RC-1002-v3.pdf");
    const first = await receiptDocument(ctx, receiptB, 1);
    expect(first.filename).toBe("RC-1002.pdf");
    expect(first.bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect((await receiptDocument(ctx, receiptA)).filename).toBe("RC-1001.pdf");
  });

  it("creates no GST/HST from any receipt, reversal or reapplication", async () => {
    expect(await receiptTaxEvents(c.companyId)).toEqual([]);
  });

  it("reconciles: received = applied + unapplied, and invoices = paid + open", async () => {
    const receipts = await listReceipts(ctx, { customerId: cust });
    const received = receipts.reduce((s, r) => s + r.amount, 0);
    expect(received).toBe(122500);
    expect(receipts.reduce((s, r) => s + r.applied + r.unapplied, 0)).toBe(received);
    const a1 = (await invoiceCollection(ctx, inv1.id))!;
    const a2 = (await invoiceCollection(ctx, inv2.id))!;
    expect(a1.applied + a2.applied + a1.open + a2.open).toBe(120000);
    expect(a1.applied + a2.applied).toBe(receipts.reduce((s, r) => s + r.applied, 0));
    const history = await allocationHistory(ctx, { customerId: cust });
    expect(history.reduce((s, e) => s + e.amount, 0)).toBe(120000);
    expect(history).toHaveLength(6);
    const months = await receiptsByMonth(ctx, 2);
    expect(months[0]).toMatchObject({
      month: today.slice(0, 7),
      receipts: 2,
      received: 122500,
      unapplied_now: 2500,
    });
  });
});

describe("trucks 07 and 08 share a $900 invoice (FL04)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const cust = await exemptCustomer(c, "Shared Invoice Paving");
  const w07 = await approved(ctx, c.f, c.f.own07, ago(4), { customer_id: cust, quantity: "10" });
  const w08 = await approved(ctx, c.f, c.f.own08, ago(4), { customer_id: cust, quantity: "8" });
  const inv = await issued(ctx, cust, [w07, w08]);

  it("applies $550 as $500 and $50: $0 and $350 open, rolled up per truck", async () => {
    await receive(ctx, cust, "550", [
      [inv.line(w07), "500"],
      [inv.line(w08), "50"],
    ]);
    const t07 = await truckCollections(ctx, c.f.own07);
    const t08 = await truckCollections(ctx, c.f.own08);
    expect(t07.summary).toMatchObject({ invoiced: 50000, collected: 50000, open: 0, paid: 1 });
    expect(t08.summary).toMatchObject({ invoiced: 40000, collected: 5000, open: 35000, partly: 1 });
    const fleet = [t07.summary, t08.summary];
    expect(fleet.reduce((s, t) => s + t.invoiced, 0)).toBe(90000);
    expect(fleet.reduce((s, t) => s + t.collected, 0)).toBe(55000);
    expect(fleet.reduce((s, t) => s + t.open, 0)).toBe(35000);
    expect((await ticketCollection(ctx, w07))!.status).toBe("paid");
    expect((await ticketCollection(ctx, w08))!.status).toBe("partly_paid");
  });
});

describe("a $113 ticket paid $112.99 and then the final cent", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const w = await approved(ctx, c.f, c.f.own07, ago(3), { quantity: "1" });
  const inv = await issued(ctx, c.f.customer, [w]);

  it("is partly paid by one cent, then paid in full", async () => {
    await receive(ctx, c.f.customer, "112.99", [[inv.line(w), "112.99"]]);
    expect((await ticketCollection(ctx, w))!).toMatchObject({ gross: 11300, open: 1, status: "partly_paid" });
    await receive(ctx, c.f.customer, "0.01", [[inv.line(w), "0.01"]]);
    expect((await ticketCollection(ctx, w))!).toMatchObject({ open: 0, status: "paid" });
    expect(await receiptTaxEvents(c.companyId)).toEqual([]);
  });

  it("refuses to apply more than is open on the ticket", async () => {
    await expectFieldError(
      receive(ctx, c.f.customer, "5", [[inv.line(w), "5"]]),
      `line:${inv.line(w)}`,
      /paid in full/,
    );
  });
});

describe("Ontario: invoice last month, paid $600 then $530 this month (T03)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const invoiceDate = lastMonthEnd();
  const w = await approved(ctx, c.f, c.f.own07, addDays(invoiceDate, -2));
  const inv = await issued(ctx, c.f.customer, [w], { invoiceDate });

  it("records $130 HST in the invoice month and none from either payment", async () => {
    await receive(ctx, c.f.customer, "600", [[inv.line(w), "600"]]);
    expect((await invoiceCollection(ctx, inv.id))!.open).toBe(53000);
    await receive(ctx, c.f.customer, "530", [[inv.line(w), "530"]]);
    expect((await invoiceCollection(ctx, inv.id))!).toMatchObject({ open: 0, status: "paid" });
    const events = await db().many<{ event_type: string; tax_cents: string; tax_date: string }>(sql`
      SELECT event_type, tax_cents, tax_date FROM sales_tax_event WHERE company_id = ${c.companyId}`);
    expect(events).toEqual([{ event_type: "invoice_issued", tax_cents: "13000", tax_date: invoiceDate }]);
  });
});

describe("a $113 taxable advance last month for work invoiced this month (T03)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const receivedOn = addDays(lastMonthEnd(), -3);
  let advanceId = "";

  it("needs a tax decision, then reports $13 in the month received", async () => {
    const r = await receive(ctx, c.f.customer, "113", [], { received_on: receivedOn });
    advanceId = r.id;
    expect((await listReceipts(ctx, { view: "review" })).map((x) => x.id)).toEqual([r.id]);
    await expectFieldError(
      classifyUnapplied(ctx, r.id, { treatment: "advance", reason: "", revision: "1" }),
      "reason",
      /reason/,
    );
    await classifyUnapplied(ctx, r.id, {
      treatment: "advance",
      reason: "Customer paid ahead for next month's hauling",
      revision: "1",
    });
    expect(await receiptTaxEvents(c.companyId)).toEqual([
      { event_type: "receipt_advance", base_cents: "10000", tax_cents: "1300", tax_date: receivedOn },
    ]);
    await expect(
      classifyUnapplied(ctx, r.id, { treatment: "deposit", reason: "Changed my mind", revision: "2" }),
    ).rejects.toThrow(/final/);
  });

  it("deducts the $13 when the advance pays the $1,130 invoice: $117 this month, $130 in total", async () => {
    const w = await approved(ctx, c.f, c.f.own07, ago(2));
    const inv = await issued(ctx, c.f.customer, [w]);
    await applyReceipt(ctx, advanceId, {
      allocations: JSON.stringify([{ line_id: inv.line(w), amount: "113" }]),
    });
    await receive(ctx, c.f.customer, "1017", [[inv.line(w), "1017"]]);
    expect((await invoiceCollection(ctx, inv.id))!.status).toBe("paid");
    const byMonth = await db().many<{ month: string; base: string; tax: string }>(sql`
      SELECT to_char(tax_date, 'YYYY-MM') AS month, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax
      FROM sales_tax_event WHERE company_id = ${c.companyId} GROUP BY 1 ORDER BY 1`);
    expect(byMonth).toEqual([
      { month: receivedOn.slice(0, 7), base: "10000", tax: "1300" },
      { month: today.slice(0, 7), base: "90000", tax: "11700" },
    ]);
  });

  it("restores the deduction when the advance money is taken off the ticket", async () => {
    const detail = await getReceipt(ctx, advanceId);
    const alloc = detail.allocations[0]!;
    await reverseAllocation(ctx, alloc.id, { amount: "50", reason: "Applied to the wrong ticket" });
    const left = (await getReceipt(ctx, advanceId)).advanceLeft!;
    expect(left).toEqual({ money: 5000, tax: 575 });
    await reverseAllocation(ctx, alloc.id, { amount: "63", reason: "Applied to the wrong ticket" });
    expect((await getReceipt(ctx, advanceId)).advanceLeft).toEqual({ money: 11300, tax: 1300 });
    const total = await db().one<{ tax: string }>(sql`
      SELECT sum(tax_cents)::text AS tax FROM sales_tax_event WHERE company_id = ${c.companyId}`);
    expect(total.tax).toBe("14300"); // $130 on the invoice + $13 advance still held
  });

  it("asks a tax reviewer what to do with the HST when the advance is returned", async () => {
    const d = await getReceipt(ctx, advanceId);
    await reverseReceipt(ctx, advanceId, {
      reason: "Cheque returned NSF",
      revision: String(d.receipt.revision),
    });
    const after = await getReceipt(ctx, advanceId);
    expect(after.receipt.status).toBe("reversed");
    expect(after.needsAdvanceReview).toBe(true);
    await decideReversedAdvance(ctx, advanceId, {
      decision: "reverse",
      reason: "Supply cancelled; no tax due",
    });
    expect((await getReceipt(ctx, advanceId)).needsAdvanceReview).toBe(false);
    const events = await receiptTaxEvents(c.companyId);
    expect(events.at(-1)).toMatchObject({
      event_type: "advance_cancelled",
      base_cents: "-10000",
      tax_cents: "-1300",
    });
    await expect(
      decideReversedAdvance(ctx, advanceId, { decision: "keep", reason: "Second try" }),
    ).rejects.toThrow(/already/);
  });

  it("records no tax for a deposit held under review", async () => {
    const before = (await receiptTaxEvents(c.companyId)).length;
    const r = await receive(ctx, c.f.customer, "113", []);
    await classifyUnapplied(ctx, r.id, {
      treatment: "deposit",
      reason: "Security deposit for a quote",
      revision: "1",
    });
    const w = await approved(ctx, c.f, c.f.own08, ago(1));
    const inv = await issued(ctx, c.f.customer, [w]);
    await applyReceipt(ctx, r.id, { allocations: JSON.stringify([{ line_id: inv.line(w), amount: "113" }]) });
    expect((await receiptTaxEvents(c.companyId)).length).toBe(before);
  });
});

describe("races, retries and the database guard rails (R02)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const w = await approved(ctx, c.f, c.f.own07, ago(3));
  const inv = await issued(ctx, c.f.customer, [w]);

  it("lets only one of two competing receipts pay the same $1,130 ticket", async () => {
    const results = await Promise.allSettled([
      receive(ctx, c.f.customer, "1130", [[inv.line(w), "1130"]]),
      receive(ctx, c.f.customer, "1130", [[inv.line(w), "1130"]]),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((failed.reason as AppError).fieldErrors?.[`line:${inv.line(w)}`]).toMatch(/paid in full/);
    expect((await ticketCollection(ctx, w))!.applied).toBe(113000);
  });

  it("returns the original receipt when the same request is retried", async () => {
    const key = randomUUID();
    const input = {
      customer_id: c.f.customer,
      received_on: today,
      payment_method_id: await eft(ctx),
      reference: "RETRY-1",
      amount: "25",
      allocations: "[]",
    };
    const first = await postReceipt(ctx, input, null, { requestKey: key });
    const again = await postReceipt(ctx, input, null, { requestKey: key });
    expect(again).toEqual(first);
    await expect(postReceipt(ctx, { ...input, amount: "26" }, null, { requestKey: key })).rejects.toThrow();
    const n = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM receipt WHERE company_id = ${c.companyId} AND reference = 'RETRY-1'`);
    expect(n.n).toBe(1);
  });

  it("asks for a reason before posting a repeated payment reference", async () => {
    const input = {
      customer_id: c.f.customer,
      received_on: today,
      payment_method_id: await eft(ctx),
      reference: "  retry-1 ",
      amount: "40",
      allocations: "[]",
    };
    await expectFieldError(postReceipt(ctx, input, null), "duplicate_reason", /why/);
    const ok = await postReceipt(
      ctx,
      { ...input, duplicate_reason: "Second payment, same bank batch number" },
      null,
    );
    expect((await getReceipt(ctx, ok.id)).duplicates.map((d) => d.reference)).toEqual(["RETRY-1"]);
  });

  it("rejects amounts above the receipt, future dates and bad input", async () => {
    const w2 = await approved(ctx, c.f, c.f.own08, ago(2));
    const inv2 = await issued(ctx, c.f.customer, [w2]);
    await expectFieldError(
      receive(ctx, c.f.customer, "100", [[inv2.line(w2), "200"]]),
      "amount",
      /more than received/,
    );
    await expectFieldError(
      receive(ctx, c.f.customer, "100", [], { received_on: addDays(today, 1) }),
      "received_on",
      /future/,
    );
    await expectFieldError(receive(ctx, c.f.customer, "12.345"), "amount", /amount/);
    await expectFieldError(receive(ctx, c.f.customer, "0"), "amount", /more than \$0\.00/);
    await expectFieldError(
      receive(ctx, c.f.customer, "50", [[inv2.line(w2), "abc"]]),
      `line:${inv2.line(w2)}`,
      /125\.00/,
    );
  });

  it("refuses to change, delete or over-apply money directly in the database", async () => {
    const r = await db().one<{ id: string; receipt_id: string; invoice_line_id: string }>(sql`
      SELECT id, receipt_id, invoice_line_id FROM receipt_allocation WHERE company_id = ${c.companyId} LIMIT 1`);
    await expect(
      db().exec(sql`UPDATE receipt_allocation SET amount_cents = 1 WHERE id = ${r.id}`),
    ).rejects.toThrow();
    await expect(db().exec(sql`DELETE FROM receipt_allocation WHERE id = ${r.id}`)).rejects.toThrow();
    await expect(
      db().exec(sql`UPDATE receipt SET amount_cents = 1 WHERE id = ${r.receipt_id}`),
    ).rejects.toThrow();
    await expect(db().exec(sql`DELETE FROM receipt WHERE id = ${r.receipt_id}`)).rejects.toThrow();
    await expect(
      db().exec(sql`
        INSERT INTO receipt_allocation (company_id, receipt_id, customer_id, invoice_id, invoice_line_id, workslip_id,
          amount_cents, applied_on, created_by)
        SELECT company_id, ${r.receipt_id}, customer_id, invoice_id, id, workslip_id, 1, ${today}, ${ctx.userId}
        FROM invoice_line WHERE id = ${r.invoice_line_id}`),
    ).rejects.toThrow(/more than/);
  });
});

describe("moving, reversing and crediting (R03, T05)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const a = await approved(ctx, c.f, c.f.own07, ago(4));
  const b = await approved(ctx, c.f, c.f.own08, ago(4));
  const inv = await issued(ctx, c.f.customer, [a, b]);
  const other = await approved(ctx, c.f, c.f.north07, ago(3));
  const inv2 = await issued(ctx, c.f.customer, [other]);
  let rid = "";

  it("moves money from one ticket to another in one step", async () => {
    const r = await receive(ctx, c.f.customer, "1500", [[inv.line(a), "1130"]]);
    rid = r.id;
    await moveAllocation(ctx, await allocationId(rid, inv.line(a)), {
      amount: "500",
      to_line_id: inv.line(b),
      reason: "Remittance named the other truck",
    });
    expect((await ticketCollection(ctx, a))!.open).toBe(50000);
    expect((await ticketCollection(ctx, b))!.applied).toBe(50000);
    const d = await getReceipt(ctx, rid);
    expect(d.receipt.unapplied).toBe(37000);
    expect(d.reversals.map((v) => v.kind)).toEqual(["move"]);
    expect(d.allocations.find((x) => x.line_id === inv.line(b))!.moved_from).toBeTruthy();
  });

  it("does not move more than remains, and rolls back completely if the target is full", async () => {
    await expectFieldError(
      moveAllocation(ctx, await allocationId(rid, inv.line(a)), {
        amount: "700",
        to_line_id: inv.line(b),
        reason: "Too much",
      }),
      "amount",
      /up to \$630\.00/,
    );
    const before = await getReceipt(ctx, rid);
    await receive(ctx, c.f.customer, "1130", [[inv2.line(other), "1130"]]);
    await expect(
      moveAllocation(ctx, await allocationId(rid, inv.line(a)), {
        amount: "100",
        to_line_id: inv2.line(other),
        reason: "Wrong",
      }),
    ).rejects.toThrow(AppError);
    const after = await getReceipt(ctx, rid);
    expect(after.reversals).toHaveLength(before.reversals.length);
  });

  it("refuses to credit a paid invoice until the money is returned to its receipts", async () => {
    await expectFieldError(
      creditInvoice(ctx, inv.id, { reason: "Wrong rate", revision: await revisionOf(inv.id) }),
      "return_money",
      /Tick/,
    );
    await creditInvoice(ctx, inv.id, {
      reason: "Wrong rate",
      return_money: "on",
      revision: await revisionOf(inv.id),
    });
    const d = await getReceipt(ctx, rid);
    expect(d.receipt).toMatchObject({ applied: 0, unapplied: 150000 });
    expect(d.reversals.filter((v) => v.kind === "invoice_credited")).toHaveLength(2);
    expect(d.documents[0]!.reason).toMatch(/credited/);
    expect((await getInvoice(ctx, inv.id)).invoice.status).toBe("credited");
    expect(await openTickets(ctx, c.f.customer)).toEqual([]);
  });

  it("reverses a whole receipt, unwinding what is still applied", async () => {
    const w = await approved(ctx, c.f, c.f.own07, ago(1));
    const inv3 = await issued(ctx, c.f.customer, [w]);
    await applyReceipt(ctx, rid, {
      allocations: JSON.stringify([{ line_id: inv3.line(w), amount: "1130" }]),
    });
    const d = await getReceipt(ctx, rid);
    await expect(
      reverseReceipt(ctx, rid, { reason: "NSF", revision: String(d.receipt.revision - 1) }),
    ).rejects.toThrow(/changed/);
    await reverseReceipt(ctx, rid, { reason: "Cheque returned NSF", revision: String(d.receipt.revision) });
    const after = await getReceipt(ctx, rid);
    expect(after.receipt).toMatchObject({ status: "reversed", applied: 0, unapplied: 0 });
    expect((await ticketCollection(ctx, w))!.open).toBe(113000);
    await expect(
      applyReceipt(ctx, rid, { allocations: JSON.stringify([{ line_id: inv3.line(w), amount: "1" }]) }),
    ).rejects.toThrow(/reversed/);
    expect((await receiptDocument(ctx, rid)).bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("statement and aging as of a date (R04)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const w1 = await approved(ctx, c.f, c.f.own07, ago(72));
  const i1 = await issued(ctx, c.f.customer, [w1], { invoiceDate: ago(70) });
  const w2 = await approved(ctx, c.f, c.f.own08, ago(22));
  const i2 = await issued(ctx, c.f.customer, [w2], { invoiceDate: ago(20) });
  const r1 = await receive(ctx, c.f.customer, "500", [[i1.line(w1), "500"]], { received_on: ago(50) });
  await receive(ctx, c.f.customer, "200", [], { received_on: ago(10) });

  it("ages open invoices by due date and nets off unapplied money", async () => {
    const aging = await agingAsOf(ctx, today);
    expect(aging.rows).toHaveLength(1);
    expect(aging.rows[0]!.buckets).toEqual({
      current: 113000,
      d1_30: 0,
      d31_60: 63000,
      d61_90: 0,
      over_90: 0,
    });
    expect(aging.rows[0]).toMatchObject({ open: 176000, unapplied: 20000, balance: 156000 });
    const pos = (await customerPosition(ctx, c.f.customer))!;
    expect(pos).toMatchObject({
      open: 176000,
      overdue: 63000,
      openInvoices: 2,
      unapplied: 20000,
      balance: 156000,
    });
  });

  it("uses only money applied and reversed by the chosen date", async () => {
    const early = await agingAsOf(ctx, ago(55));
    expect(early.rows[0]).toMatchObject({ open: 113000, unapplied: 0 });
    expect(early.rows[0]!.buckets.current).toBe(113000);
    await reverseAllocation(ctx, await allocationId(r1.id, i1.line(w1)), {
      amount: "100",
      reason: "Bank charge withheld",
      reversed_on: ago(5),
    });
    expect((await agingAsOf(ctx, ago(30))).rows[0]).toMatchObject({ open: 63000, unapplied: 0 });
    expect((await agingAsOf(ctx, ago(6))).rows[0]).toMatchObject({ open: 176000, unapplied: 20000 });
    expect((await agingAsOf(ctx, today)).rows[0]).toMatchObject({
      open: 186000,
      unapplied: 30000,
      balance: 156000,
    });
  });

  it("prints a statement whose closing balance matches the aging", async () => {
    const s = await statementData(ctx, c.f.customer, { from: ago(60), to: today });
    expect(s.opening).toBe(113000);
    expect(s.activity.map((e) => [e.type, e.credit ?? e.charge, e.balance])).toEqual([
      ["Payment", 50000, 63000],
      ["Invoice", 113000, 176000],
      ["Payment", 20000, 156000],
    ]);
    expect(s.closing).toBe(156000);
    expect(s.openTotal - s.unapplied).toBe(s.closing);
    expect(s.openInvoices.map((i) => [i.number, i.open])).toEqual([
      [i1.number, 73000],
      [i2.number, 113000],
    ]);
    const pdf = await statementPdf(ctx, c.f.customer, { from: ago(60), to: today });
    expect(pdf.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("who can see and change money", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const w = await approved(ctx, c.f, c.f.own07, ago(2));
  const inv = await issued(ctx, c.f.customer, [w]);
  const r = await receive(ctx, c.f.customer, "1130", [[inv.line(w), "1130"]]);
  const clerk = await join(c.companyId, await newUser("Clerk"), ["office_clerk"]);
  const finance = await join(c.companyId, await newUser("Finance"), ["finance"]);
  const outsider = (await newCompany(await newUser("Outsider"))).ctx;

  it("keeps receipts away from office clerks and other companies", async () => {
    await expect(getReceipt(clerk, r.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(receive(clerk, c.f.customer, "5")).rejects.toMatchObject({ code: "forbidden" });
    await expect(receiptDocument(clerk, r.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(getReceipt(outsider, r.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(receiptDocument(outsider, r.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await openTickets(outsider, c.f.customer)).toEqual([]);
  });

  it("lets Finance reverse unless Settings → Receipts limits it to Administrators", async () => {
    const alloc = await allocationId(r.id, inv.line(w));
    await reverseAllocation(finance, alloc, { amount: "10", reason: "Bank fee" });
    const s = await getReceiptSettings(ctx);
    await updateReceiptSettings(ctx, {
      prefix: s.prefix,
      next: String(s.next),
      reversal_policy: "administrator",
      revision: String(s.revision),
    });
    await expect(reverseAllocation(finance, alloc, { amount: "10", reason: "Bank fee" })).rejects.toThrow(
      /Administrator/,
    );
    await reverseAllocation(ctx, alloc, { amount: "10", reason: "Bank fee" });
    expect((await ticketCollection(ctx, w))!.open).toBe(2000);
  });

  it("does not let the receipt numbering go back over used numbers", async () => {
    const s = await getReceiptSettings(ctx);
    await expectFieldError(
      updateReceiptSettings(ctx, {
        prefix: "RC-",
        next: "1001",
        reversal_policy: "finance",
        revision: String(s.revision),
      }),
      "next",
      /1002 or higher/,
    );
  });
});

import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { updateCustomerTaxRule, updateCustomerTerms } from "@/domain/billingSettings";
import { salesTaxRegister } from "@/domain/billingReports";
import { createCustomer } from "@/domain/directory";
import {
  addTicketsToDraft,
  billableTickets,
  clearLinePrice,
  createInvoiceDraft,
  creditInvoice,
  discardDraft,
  getInvoice,
  issueInvoice,
  listInvoices,
  previewPdf,
  recordDelivery,
  removeDraftLine,
  setLinePrice,
  storedDocument,
  updateDraftDetails,
} from "@/domain/invoices";
import { createSite } from "@/domain/operations";
import { addCustomerRate } from "@/domain/rates";
import { addFrequency, generatePeriods, getTaxProfile, updateTaxProfile } from "@/domain/tax";
import { approveWorkslip, changeWorkslipStatus, getWorkslip, listApprovedUnbilled } from "@/domain/workslips";
import { addDays, todayIn } from "@/lib/dates";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import { db, fleet, join, newCompany, newUser, sql, submitted, ticket, type Fleet } from "./helpers";

const today = todayIn("America/Toronto");
const year = Number(today.slice(0, 4));
const ago = (days: number) => addDays(today, -days);

/** A company ready to invoice: GST/HST registered (regular method), open periods, $100/t for 10 t tickets. */
async function billingCompany() {
  const admin = await newUser("Biller");
  const { ctx, companyId } = await newCompany(admin);
  const f = await fleet(ctx, `${year - 1}-01-01`);
  const p = await getTaxProfile(ctx);
  await updateTaxProfile(ctx, {
    gst_hst_account: "123456789RT0001",
    registration_effective_from: `${year - 1}-01-01`,
    method: "regular",
    method_confirmed_on: `${year - 1}-01-15`,
    filer_type: "corporation",
    fiscal_year_end_month: "12",
    fiscal_year_end_day: "31",
    revision: p.revision,
  });
  await addFrequency(ctx, { frequency: "monthly", effective_from: `${year - 1}-01-01`, confirmed: "on" });
  await generatePeriods(ctx, { fiscal_year: String(year - 1) });
  await generatePeriods(ctx, { fiscal_year: String(year) });
  await addCustomerRate(ctx, {
    customer_id: f.customer,
    unit_id: f.tonnes,
    rate: "100",
    effective_from: `${year - 1}-01-01`,
  });
  return { ctx, companyId, admin, f };
}

async function approved(ctx: Ctx, f: Fleet, truckId: string, date: string, extra = {}) {
  const ws = await submitted(ctx, ticket(f, truckId, date, extra));
  await approveWorkslip(ctx, ws.id, { revision: ws.revision });
  return ws.id;
}

async function draftWith(ctx: Ctx, customerId: string, workslipIds: string[]) {
  const { id } = await createInvoiceDraft(ctx, { customer_id: customerId });
  await addTicketsToDraft(ctx, id, { workslip_ids: workslipIds, revision: 1 });
  return id;
}

async function expectFieldError(p: Promise<unknown>, field: string, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).fieldErrors?.[field]).toMatch(pattern);
}

async function revisionOf(id: string) {
  return (await db().one<{ revision: number }>(sql`SELECT revision FROM invoice WHERE id = ${id}`)).revision;
}

async function taxEvents(invoiceId: string) {
  return db().many<{ event_type: string; base_cents: string; tax_cents: string; tax_code: string }>(sql`
    SELECT event_type, base_cents, tax_cents, tax_code FROM sales_tax_event WHERE invoice_id = ${invoiceId}
    ORDER BY created_at, event_type`);
}

describe("release gate: a $1,000 taxable ticket (I02, T03)", async () => {
  const { ctx, f } = await billingCompany();

  it("bills $1,130 and records $130 HST when issued, before any payment", async () => {
    const ws = await approved(ctx, f, f.own07, ago(5));
    const id = await draftWith(ctx, f.customer, [ws]);
    const draft = await getInvoice(ctx, id);
    expect(draft.review!.blockers).toEqual([]);
    expect(draft.totals).toEqual({ net: 100000, tax: 13000, gross: 113000 });

    const { number } = await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    expect(number).toBe("INV-1001");
    const inv = await getInvoice(ctx, id);
    expect(inv.invoice.status).toBe("issued");
    expect(inv.invoice.invoice_date).toBe(today);
    expect(inv.invoice.due_date).toBe(addDays(today, 30));
    expect([inv.invoice.net_cents, inv.invoice.tax_cents, inv.invoice.gross_cents]).toEqual([
      "100000",
      "13000",
      "113000",
    ]);
    expect(inv.lines[0]).toMatchObject({ unit_price: "100.0000", quantity: "10.0000" });
    expect(await taxEvents(id)).toEqual([
      { event_type: "invoice_issued", base_cents: "100000", tax_cents: "13000", tax_code: "HST-ON" },
    ]);
    const pdf = await storedDocument(ctx, "invoice", id);
    expect(pdf.filename).toBe("INV-1001.pdf");
    expect(pdf.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("puts tickets from company and broker trucks on one invoice, one line each", async () => {
    const a = await approved(ctx, f, f.own08, ago(4));
    const b = await approved(ctx, f, f.north07, ago(4), { quantity: "8" });
    const id = await draftWith(ctx, f.customer, [a, b]);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    const inv = await getInvoice(ctx, id);
    expect(inv.lines.map((l) => [l.unit_number, l.assignment_type, l.amounts!.gross]).sort()).toEqual([
      ["07", "brokered", 90400],
      ["08", "drivered", 113000],
    ]);
    expect(inv.invoice.gross_cents).toBe("203400");
    const pdf = await storedDocument(ctx, "invoice", id);
    expect(pdf.bytes.length).toBeGreaterThan(1500);
  });

  it("keeps issued amounts and the stored PDF when the rate changes later", async () => {
    const ws = await approved(ctx, f, f.own07, ago(3));
    const id = await draftWith(ctx, f.customer, [ws]);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    const before = await storedDocument(ctx, "invoice", id);
    await addCustomerRate(ctx, {
      customer_id: f.customer,
      unit_id: f.tonnes,
      rate: "250",
      effective_from: ago(10),
      reason: "Price correction",
    });
    const after = await getInvoice(ctx, id);
    expect(after.invoice.gross_cents).toBe("113000");
    expect(after.lines[0]!.unit_price).toBe("100.0000");
    const again = await storedDocument(ctx, "invoice", id);
    const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    expect(hash(again.bytes)).toBe(hash(before.bytes));
  });
});

describe("picking tickets (I01)", async () => {
  const { ctx, f } = await billingCompany();

  it("filters approved tickets by driver, broker, truck and service date", async () => {
    const a = await approved(ctx, f, f.own07, ago(9));
    const b = await approved(ctx, f, f.own08, ago(8));
    const c = await approved(ctx, f, f.north07, ago(2));
    const { id } = await createInvoiceDraft(ctx, { customer_id: f.customer });
    const ids = async (filters: Parameters<typeof billableTickets>[2]) =>
      (await billableTickets(ctx, id, filters)).map((t) => t.workslip_id);
    expect(await ids({})).toEqual([a, b, c]);
    expect(await ids({ driverId: f.driverA })).toEqual([a]);
    expect(await ids({ brokerId: f.north })).toEqual([c]);
    expect(await ids({ truckId: f.own08 })).toEqual([b]);
    expect(await ids({ from: ago(8), to: ago(3) })).toEqual([b]);
    const row = (await billableTickets(ctx, id, { brokerId: f.north }))[0]!;
    expect([row.broker_id, row.driver_id, row.assignment_type]).toEqual([f.north, null, "brokered"]);
  });
});

describe("reservations (I01)", async () => {
  const { ctx, f, companyId } = await billingCompany();

  it("lets only one of two concurrent drafts reserve a ticket", async () => {
    const ws = await approved(ctx, f, f.own07, ago(6));
    const d1 = (await createInvoiceDraft(ctx, { customer_id: f.customer })).id;
    const d2 = (await createInvoiceDraft(ctx, { customer_id: f.customer })).id;
    const results = await Promise.allSettled([
      addTicketsToDraft(ctx, d1, { workslip_ids: [ws], revision: 1 }),
      addTicketsToDraft(ctx, d2, { workslip_ids: [ws], revision: 1 }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason.message)).toMatch(/reserved on another draft/);
    const live = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM invoice_line WHERE workslip_id = ${ws} AND status IN ('reserved', 'issued')`);
    expect(live.n).toBe(1);
  });

  it("shows who holds a reservation, and releases it when removed or discarded", async () => {
    const ws = await approved(ctx, f, f.own08, ago(6));
    const d1 = await draftWith(ctx, f.customer, [ws]);
    const d2 = (await createInvoiceDraft(ctx, { customer_id: f.customer })).id;
    const seen = (await billableTickets(ctx, d2)).find((t) => t.workslip_id === ws)!;
    expect(seen.availability).toBe("reserved_elsewhere");
    expect(seen.holder_by_name).toBe("Biller");
    expect((await listApprovedUnbilled(ctx, f.customer)).map((t) => t.workslip_id)).not.toContain(ws);

    const line = (await getInvoice(ctx, d1)).lines[0]!;
    await removeDraftLine(ctx, d1, line.id, { revision: await revisionOf(d1) });
    expect((await billableTickets(ctx, d2)).find((t) => t.workslip_id === ws)!.availability).toBe(
      "available",
    );

    await addTicketsToDraft(ctx, d2, { workslip_ids: [ws], revision: await revisionOf(d2) });
    await expectFieldError(
      discardDraft(ctx, d2, { reason: "", revision: await revisionOf(d2) }),
      "reason",
      /why/,
    );
    await discardDraft(ctx, d2, { reason: "Started by mistake", revision: await revisionOf(d2) });
    expect((await listApprovedUnbilled(ctx, f.customer)).map((t) => t.workslip_id)).toContain(ws);
    const released = await db().many<{ status: string }>(
      sql`SELECT status FROM invoice_line WHERE workslip_id = ${ws}`,
    );
    expect(released.map((r) => r.status)).toEqual(["released", "released"]);
  });

  it("refuses another customer's ticket and unapproved tickets", async () => {
    const other = (await createCustomer(ctx, { name: "Other Customer Inc." })).id;
    const ws = await approved(ctx, f, f.own07, ago(2), { customer_id: other });
    const draft = (await createInvoiceDraft(ctx, { customer_id: f.customer })).id;
    await expect(addTicketsToDraft(ctx, draft, { workslip_ids: [ws], revision: 1 })).rejects.toThrow(
      /another customer/,
    );
    const pending = await submitted(ctx, ticket(f, f.own07, ago(2)));
    await expect(addTicketsToDraft(ctx, draft, { workslip_ids: [pending.id], revision: 1 })).rejects.toThrow(
      /not approved/,
    );
    // The database also refuses a line whose ticket belongs to another customer.
    const approval = await db().one<{ id: string }>(
      sql`SELECT id FROM workslip_approval WHERE workslip_id = ${ws} AND superseded_at IS NULL`,
    );
    await expect(
      db().exec(sql`
        INSERT INTO invoice_line (company_id, invoice_id, customer_id, workslip_id, approval_id, reserved_by,
                                  quantity, unit_code, description)
        VALUES (${companyId}, ${draft}, ${f.customer}, ${ws}, ${approval.id}, ${ctx.userId}, 1, 't', 'x')`),
    ).rejects.toThrow();
  });

  it("blocks reopening a ticket on a draft or issued invoice", async () => {
    const ws = await approved(ctx, f, f.own07, ago(7));
    const id = await draftWith(ctx, f.customer, [ws]);
    const reopen = async () =>
      changeWorkslipStatus(ctx, ws, {
        action: "reopen",
        reason: "Quantity was wrong",
        revision: (await getWorkslip(ctx, ws)).revision,
      });
    await expect(reopen()).rejects.toThrow(/draft invoice/);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    await expect(reopen()).rejects.toThrow(/issued invoice INV-/);
  });
});

describe("issue checks (I02, I03, T01, T02)", async () => {
  const { ctx, f } = await billingCompany();

  it("blocks a ticket with no customer price until a price is set with a reason", async () => {
    const ws = await approved(ctx, f, f.own07, ago(3), {
      unit_id: f.hours,
      billing_basis: "hour",
      quantity: "4",
    });
    const id = await draftWith(ctx, f.customer, [ws]);
    const inv = await getInvoice(ctx, id);
    expect(inv.review!.blockers.map((b) => b.message).join(" ")).toMatch(/no customer price/);
    await expect(issueInvoice(ctx, id, { revision: await revisionOf(id) })).rejects.toThrow(
      /no customer price/,
    );
    const line = inv.lines[0]!;
    await expectFieldError(
      setLinePrice(ctx, id, line.id, { unit_price: "95", reason: "", revision: await revisionOf(id) }),
      "reason",
      /reason/,
    );
    await setLinePrice(ctx, id, line.id, {
      unit_price: "$95.50",
      reason: "Agreed by phone with the site manager",
      revision: await revisionOf(id),
    });
    const priced = await getInvoice(ctx, id);
    expect(priced.review!.blockers).toEqual([]);
    expect(priced.totals).toEqual({ net: 38200, tax: 4966, gross: 43166 });
    await clearLinePrice(ctx, id, line.id, { revision: await revisionOf(id) });
    expect((await getInvoice(ctx, id)).review!.blockers.length).toBeGreaterThan(0);
  });

  it("refuses to issue a draft that changed after it was reviewed", async () => {
    const ws = await approved(ctx, f, f.own08, ago(3));
    const id = await draftWith(ctx, f.customer, [ws]);
    const reviewed = await revisionOf(id);
    await updateDraftDetails(ctx, id, { customer_reference: "PO 55", revision: reviewed });
    await expect(issueInvoice(ctx, id, { revision: reviewed })).rejects.toThrow(/Review it again/);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
  });

  it("sends customers waiting for tax review, and out-of-province work, to review", async () => {
    const reviewCustomer = (await createCustomer(ctx, { name: "Review Customer Ltd." })).id;
    await updateCustomerTaxRule(ctx, reviewCustomer, { tax_treatment: "review" });
    await addCustomerRate(ctx, {
      customer_id: reviewCustomer,
      unit_id: f.tonnes,
      rate: "80",
      effective_from: `${year - 1}-01-01`,
    });
    const a = await approved(ctx, f, f.own07, ago(2), { customer_id: reviewCustomer });
    const id1 = await draftWith(ctx, reviewCustomer, [a]);
    await expect(issueInvoice(ctx, id1, { revision: await revisionOf(id1) })).rejects.toThrow(/tax review/);

    const quebec = (await createSite(ctx, { name: "Gatineau yard", province: "QC" })).id;
    const b = await approved(ctx, f, f.own08, ago(2), { dropoff_site_id: quebec });
    const id2 = await draftWith(ctx, f.customer, [b]);
    const inv = await getInvoice(ctx, id2);
    expect(inv.lines[0]!.tax).toMatchObject({ ok: false, placeOfSupply: "QC" });
    await expect(issueInvoice(ctx, id2, { revision: await revisionOf(id2) })).rejects.toThrow(/Quebec/);
  });

  it("issues zero-rated freight only with a documented, reviewed rule", async () => {
    const freight = (await createCustomer(ctx, { name: "Freight Forwarder Ltd." })).id;
    await expect(
      updateCustomerTaxRule(ctx, freight, {
        tax_treatment: "zero_rated_freight",
        tax_treatment_reason: "Export",
      }),
    ).rejects.toThrow(/documented reason/);
    await updateCustomerTaxRule(ctx, freight, {
      tax_treatment: "zero_rated_freight",
      tax_treatment_reason: "Continuous export freight to the US border",
      tax_treatment_evidence: "Signed export declaration on file",
      tax_carrier_roles: "We are the carrier; customer is the exporter",
    });
    await addCustomerRate(ctx, {
      customer_id: freight,
      unit_id: f.tonnes,
      rate: "100",
      effective_from: `${year - 1}-01-01`,
    });
    const ws = await approved(ctx, f, f.own07, ago(1), { customer_id: freight });
    const id = await draftWith(ctx, freight, [ws]);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    const inv = await getInvoice(ctx, id);
    expect(inv.invoice.gross_cents).toBe("100000");
    expect(inv.groups.map((g) => g.mark)).toEqual(["Z"]);
    expect((await taxEvents(id))[0]).toMatchObject({ tax_code: "ZR-FREIGHT", tax_cents: "0" });
  });

  it("uses the customer's payment terms for the due date", async () => {
    const termsCustomer = (await createCustomer(ctx, { name: "Fifteen Day Co." })).id;
    await updateCustomerTerms(ctx, termsCustomer, { payment_terms_days: "15" });
    await addCustomerRate(ctx, {
      customer_id: termsCustomer,
      unit_id: f.tonnes,
      rate: "10",
      effective_from: `${year - 1}-01-01`,
    });
    const ws = await approved(ctx, f, f.own08, ago(1), { customer_id: termsCustomer });
    const id = await draftWith(ctx, termsCustomer, [ws]);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    expect((await getInvoice(ctx, id)).invoice.due_date).toBe(addDays(today, 15));
  });

  it("does not issue into a locked GST/HST period", async () => {
    const ws = await approved(ctx, f, f.own07, ago(1));
    const id = await draftWith(ctx, f.customer, [ws]);
    await db().exec(sql`
      UPDATE tax_reporting_period SET status = 'locked'
      WHERE company_id = ${ctx.companyId} AND ${today}::date BETWEEN start_date AND end_date`);
    try {
      await expect(issueInvoice(ctx, id, { revision: await revisionOf(id) })).rejects.toThrow(/locked/);
    } finally {
      await db().exec(sql`
        UPDATE tax_reporting_period SET status = 'open'
        WHERE company_id = ${ctx.companyId} AND ${today}::date BETWEEN start_date AND end_date`);
    }
  });
});

describe("a company that has not finished GST/HST setup", async () => {
  const admin = await newUser("Unready");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx, `${year - 1}-01-01`);
  await addCustomerRate(ctx, {
    customer_id: f.customer,
    unit_id: f.tonnes,
    rate: "100",
    effective_from: `${year - 1}-01-01`,
  });

  it("explains each missing setting and does not issue", async () => {
    const ws = await approved(ctx, f, f.own07, ago(2));
    const id = await draftWith(ctx, f.customer, [ws]);
    const blockers = (await getInvoice(ctx, id)).review!.blockers.map((b) => b.message).join("\n");
    expect(blockers).toMatch(/registration number is missing/);
    expect(blockers).toMatch(/Confirm your GST\/HST method/);
    expect(blockers).toMatch(/No GST\/HST reporting period/);
    await expect(issueInvoice(ctx, id, { revision: await revisionOf(id) })).rejects.toThrow(
      /cannot be issued/,
    );
    const preview = await previewPdf(ctx, id);
    expect(preview.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("credit and replace (T05)", async () => {
  const { ctx, f } = await billingCompany();

  it("credits in full once, reverses the tax, and starts a replacement with the same tickets", async () => {
    const a = await approved(ctx, f, f.own07, ago(8));
    const b = await approved(ctx, f, f.north07, ago(8));
    const id = await draftWith(ctx, f.customer, [a, b]);
    const { number } = await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    await recordDelivery(ctx, { invoice_id: id, method: "email", recipient: "ap@example.test" });

    await expectFieldError(
      creditInvoice(ctx, id, { reason: "", revision: await revisionOf(id) }),
      "reason",
      /reason/,
    );
    const credit = await creditInvoice(ctx, id, {
      reason: "Wrong job on the invoice",
      replace: "on",
      revision: await revisionOf(id),
    });
    expect(credit.number).toBe("CN-1001");
    await expect(creditInvoice(ctx, id, { reason: "Again", revision: await revisionOf(id) })).rejects.toThrow(
      /already been credited/,
    );

    const original = await getInvoice(ctx, id);
    expect(original.invoice).toMatchObject({ status: "credited", number });
    expect(original.creditNote).toMatchObject({ number: "CN-1001", gross: 226000 });
    const events = await taxEvents(id);
    expect(events.map((e) => Number(e.tax_cents)).reduce((s, x) => s + x, 0)).toBe(0);
    expect(events.filter((e) => e.event_type === "credit_note")).toHaveLength(2);
    const cn = await storedDocument(ctx, "credit_note", credit.creditNoteId);
    expect(cn.filename).toBe("CN-1001.pdf");

    const replacement = await getInvoice(ctx, credit.replacementId!);
    expect(replacement.invoice).toMatchObject({ status: "draft", replaces_number: number });
    expect(replacement.lines.map((l) => l.workslip_id).sort()).toEqual([a, b].sort());
    const { number: newNumber } = await issueInvoice(ctx, credit.replacementId!, {
      revision: await revisionOf(credit.replacementId!),
    });
    expect(newNumber).not.toBe(number);
  });

  it("an issue retried with the same request adds no second number or tax", async () => {
    const ws = await approved(ctx, f, f.own08, ago(2));
    const id = await draftWith(ctx, f.customer, [ws]);
    const key = randomUUID();
    const rev = await revisionOf(id);
    const first = await issueInvoice(ctx, id, { revision: rev }, { requestKey: key });
    const second = await issueInvoice(ctx, id, { revision: rev }, { requestKey: key });
    expect(second).toEqual(first);
    expect(await taxEvents(id)).toHaveLength(1);
    await expect(issueInvoice(ctx, id, { revision: rev })).rejects.toThrow(/already issued/);
  });

  it("the database refuses to change or delete issued records", async () => {
    const ws = await approved(ctx, f, f.own07, ago(1));
    const id = await draftWith(ctx, f.customer, [ws]);
    await issueInvoice(ctx, id, { revision: await revisionOf(id) });
    await expect(db().exec(sql`UPDATE invoice SET gross_cents = 1 WHERE id = ${id}`)).rejects.toThrow(
      /cannot be changed/,
    );
    await expect(
      db().exec(sql`UPDATE invoice_line SET net_cents = 1 WHERE invoice_id = ${id}`),
    ).rejects.toThrow();
    await expect(db().exec(sql`DELETE FROM invoice WHERE id = ${id}`)).rejects.toThrow(/permanent/);
    await expect(
      db().exec(sql`UPDATE sales_tax_event SET tax_cents = 0 WHERE invoice_id = ${id}`),
    ).rejects.toThrow();
  });

  it("shows the invoice in the sales tax register for its period", async () => {
    const period = await db().one<{ id: string }>(sql`
      SELECT id FROM tax_reporting_period
      WHERE company_id = ${ctx.companyId} AND ${today}::date BETWEEN start_date AND end_date`);
    const reg = await salesTaxRegister(ctx, period.id);
    expect(reg.rows.length).toBeGreaterThan(0);
    const total = reg.rows.reduce((s, r) => s + r.tax_cents, 0);
    expect(reg.totals.tax).toBe(total);
  });
});

describe("access (I02)", async () => {
  const { ctx, f, companyId } = await billingCompany();
  const ws = await approved(ctx, f, f.own07, ago(2));
  const id = await draftWith(ctx, f.customer, [ws]);

  it("hides invoices from other companies and from clerks", async () => {
    const outsider = await newUser("Outsider");
    const { ctx: other } = await newCompany(outsider);
    await expect(getInvoice(other, id)).rejects.toThrow(/not found/i);
    await expect(issueInvoice(other, id, { revision: 1 })).rejects.toThrow(/not found/i);

    const clerk = await join(companyId, await newUser("Clerk"), ["office_clerk"]);
    await expect(listInvoices(clerk)).rejects.toThrow(/permission/i);
    await expect(getInvoice(clerk, id)).rejects.toThrow(/permission/i);
    const finance = await join(companyId, await newUser("Finance"), ["finance"]);
    expect((await listInvoices(finance)).map((i) => i.id)).toContain(id);
  });
});

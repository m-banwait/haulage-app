import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { addTaxRegistration } from "@/domain/directory";
import { creditInvoice, createInvoiceDraft, updateDraftDetails } from "@/domain/invoices";
import { applyReceipt, classifyUnapplied, listPaymentMethods, postReceipt } from "@/domain/receipts";
import { decideItc, getSupplierDocument, recordSupplierDocument } from "@/domain/supplierDocs";
import { getTaxProfile, updatePeriodDueDates, updateTaxProfile } from "@/domain/tax";
import { approveAndLock, returnDocument, unzip } from "@/domain/taxReturnExports";
import {
  addOutsideEntry,
  correctionLinks,
  decideOutsideEntry,
  getWorksheet,
  importOutsideEntries,
  outsideEntries,
  periodSummaries,
  previewOutsideImport,
  reconcileOutside,
  recordFiling,
  recordRemittance,
  reviewTaxEvent,
  salesRows,
  unlockReturn,
} from "@/domain/taxReturns";
import { addDays } from "@/lib/dates";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import { approved, billingCompany, issued, revisionOf, today } from "./billing-helpers";
import { db, join, newUser, sql } from "./helpers";

type Company = Awaited<ReturnType<typeof billingCompany>>;

/** The first day of the month `offset` months from this one (negative = earlier). */
function monthStart(offset: number): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1 + offset;
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 10);
}
const monthEnd = (offset: number) => addDays(monthStart(offset + 1), -1);

async function periodAt(companyId: string, date: string) {
  return db().one<{ id: string; revision: number }>(sql`
    SELECT id, revision FROM tax_reporting_period
    WHERE company_id = ${companyId} AND ${date}::date BETWEEN start_date AND end_date`);
}

async function eft(ctx: Ctx): Promise<string> {
  return (await listPaymentMethods(ctx)).find((m) => m.name === "EFT")!.id;
}

async function receive(
  ctx: Ctx,
  customerId: string,
  amount: string,
  on: string,
  allocations: Array<[string, string]> = [],
) {
  return postReceipt(
    ctx,
    {
      customer_id: customerId,
      received_on: on,
      payment_method_id: await eft(ctx),
      reference: `EFT-${randomUUID().slice(0, 8)}`,
      amount,
      allocations: JSON.stringify(allocations.map(([line_id, a]) => ({ line_id, amount: a }))),
      duplicate_reason: "A separate test payment",
    },
    null,
  );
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

/** Confirms nothing outside the app and approves the period as it stands. */
async function closeNil(ctx: Ctx, periodId: string) {
  const p = await periodAt(ctx.companyId, (await getWorksheet(ctx, periodId)).period.start_date);
  await reconcileOutside(ctx, periodId, { decision: "none", confirm: "on", revision: p.revision });
  const w = await getWorksheet(ctx, periodId);
  return approveAndLock(ctx, periodId, { fingerprint: w.fingerprint, confirm: "on" }, randomUUID());
}

/** A registered driver's $600 + $78 invoice for a ticket, claimed by the tax reviewer. */
async function driverInvoice(c: Company, workslipId: string, date: string, number: string) {
  const r = await recordSupplierDocument(
    c.ctx,
    {
      payee_type: "driver",
      payee_id: c.f.driverA,
      kind: "invoice",
      number,
      document_date: date,
      received_on: date,
      net: "600",
      tax: "78",
      total: "678",
      shown_supplier_name: "Alex Example",
      shown_registration: "222222222RT0001",
      shows_tax: "on",
      shows_buyer: "on",
      shows_description: "on",
      shows_terms: "on",
      lines: JSON.stringify([{ workslip_id: workslipId, net: "600", tax: "78" }]),
    },
    null,
  );
  const d = await getSupplierDocument(c.ctx, r.id);
  await decideItc(c.ctx, r.id, { decision: "claim", revision: d.revision, confirm_difference: "on" });
  return r.id;
}

async function registerDriver(c: Company) {
  await addTaxRegistration(c.ctx, "driver", c.f.driverA, {
    status: "registered",
    gst_hst_number: "222222222RT0001",
    effective_from: monthStart(-12),
    verified_on: monthStart(-12),
    evidence_note: "Synthetic test record",
  });
}

describe("Ontario release test: March sale, April payments, driver ITC and a refund (T06, T07)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  await registerDriver(c);
  const march = await periodAt(c.companyId, monthStart(-4));
  const april = await periodAt(c.companyId, monthStart(-3));
  const w = await approved(ctx, c.f, c.f.own07, addDays(monthEnd(-4), -3));
  const inv = await issued(ctx, c.f.customer, [w], { invoiceDate: monthEnd(-4) });
  await driverInvoice(c, w, monthEnd(-4), "AE-3001");

  it("line 103 is $130, line 106 is $78 and net tax 109 is $52 in March", async () => {
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.lines["101"]).toBe(100000);
    expect(sheet.lines["101_dollars"]).toBe(1000);
    expect([sheet.lines["103"], sheet.lines["106"], sheet.lines["109"], sheet.lines["115"]]).toEqual([
      13000, 7800, 5200, 5200,
    ]);
  });

  it("the April $600 and $530 payments add no new tax to April", async () => {
    await receive(ctx, c.f.customer, "600", addDays(monthStart(-3), 4), [[inv.line(w), "600"]]);
    await receive(ctx, c.f.customer, "530", addDays(monthStart(-3), 19), [[inv.line(w), "530"]]);
    const sheet = await getWorksheet(ctx, april.id);
    expect([sheet.lines["101"], sheet.lines["103"], sheet.lines["106"], sheet.lines["109"]]).toEqual([
      0, 0, 0, 0,
    ]);
    expect((await getWorksheet(ctx, march.id)).lines["103"]).toBe(13000);
  });

  it("blocks the close until outside records are reconciled", async () => {
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.blockers.map((b) => b.key)).toEqual(["outside"]);
    expect(sheet.warnings.map((b) => b.key)).toContain("earlier_empty");
    await expectError(
      approveAndLock(ctx, march.id, { fingerprint: sheet.fingerprint, confirm: "on" }, randomUUID()),
      /Outside records are not reconciled/,
    );
  });

  const csv = [
    "kind,reference,date,description,amount_before_tax,gst_hst,evidence",
    `other_itc,JE-2041,${addDays(monthStart(-4), 13)},Fuel card statement,500.00,65.00,Fuel card statement in the binder`,
  ].join("\n");

  it("imports $65 of other ITCs from a CSV: net tax becomes −$13, a $13 refund on line 114", async () => {
    const preview = await previewOutsideImport(ctx, march.id, "fuel.csv", csv);
    expect(preview.counts).toEqual({ new: 1, already: 0, error: 0 });
    const r = await importOutsideEntries(ctx, march.id, "fuel.csv", csv, randomUUID());
    expect(r).toMatchObject({ added: 1, replay: false });
    // Not counted until a reviewer accepts it.
    let sheet = await getWorksheet(ctx, march.id);
    expect(sheet.lines["106"]).toBe(7800);
    expect(sheet.blockers.map((b) => b.key)).toContain("outside_review");
    const [entry] = await outsideEntries(ctx, march.id);
    await decideOutsideEntry(ctx, entry!.id, { decision: "accept", revision: entry!.revision });
    sheet = await getWorksheet(ctx, march.id);
    expect([sheet.lines["106"], sheet.lines["108"], sheet.lines["109"]]).toEqual([14300, 14300, -1300]);
    expect([sheet.lines["113C"], sheet.lines["114"], sheet.lines["115"]]).toEqual([-1300, 1300, 0]);
  });

  it("repeating the import changes nothing, and a re-exported file skips the row already recorded", async () => {
    const again = await importOutsideEntries(ctx, march.id, "fuel.csv", csv, randomUUID());
    expect(again).toMatchObject({ added: 0, replay: true });
    const reexported = `${csv}\r\n`;
    const preview = await previewOutsideImport(ctx, march.id, "fuel-2.csv", reexported);
    expect(preview.counts).toEqual({ new: 0, already: 1, error: 0 });
    const r = await importOutsideEntries(ctx, march.id, "fuel-2.csv", `${csv}\n\n`, randomUUID());
    expect(r.added).toBe(0);
    expect((await outsideEntries(ctx, march.id)).length).toBe(1);
    expect((await getWorksheet(ctx, march.id)).lines["114"]).toBe(1300);
  });

  it("refuses the same reference with other amounts, and an invoice of this app as other sales", async () => {
    const changed = csv.replace("65.00", "66.00");
    const preview = await previewOutsideImport(ctx, march.id, "fuel-3.csv", changed);
    expect(preview.counts.error).toBe(1);
    expect(preview.rows[0]!.message).toMatch(/already recorded/);
    await expectError(
      importOutsideEntries(ctx, march.id, "fuel-3.csv", changed, randomUUID()),
      /row has errors/,
    );
    await expectError(
      addOutsideEntry(
        ctx,
        march.id,
        {
          kind: "other_sales",
          reference: inv.number.toLowerCase(),
          entry_date: monthEnd(-4),
          description: "Re-entering an app invoice",
          base: "1000",
          tax: "130",
          evidence_note: "Copy",
        },
        null,
        null,
      ),
      /issued in this app/,
    );
  });

  it("reconciles the outside entries only when they match the books", async () => {
    const p = await periodAt(c.companyId, monthStart(-4));
    await expectError(
      reconcileOutside(ctx, march.id, {
        decision: "reconciled",
        books_sales: "0",
        books_tax: "0",
        books_itc: "60.00",
        revision: p.revision,
      }),
      /do not match your books/,
    );
    await expectError(
      reconcileOutside(ctx, march.id, { decision: "none", confirm: "on", revision: p.revision }),
      /has outside entries/,
    );
    await reconcileOutside(ctx, march.id, {
      decision: "reconciled",
      books_sales: "0",
      books_tax: "0",
      books_itc: "65.00",
      note: "Matches the fuel account in the books",
      revision: p.revision,
    });
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.blockers).toEqual([]);
    expect(sheet.state).toBe("ready");
  });

  it("refuses an approval made from a stale worksheet, then approves and locks version 1", async () => {
    const before = await getWorksheet(ctx, march.id);
    const finance = await join(c.companyId, await newUser("Finance Closer"), ["finance"]);
    await expectError(
      approveAndLock(finance, march.id, { fingerprint: "stale", confirm: "on" }, randomUUID()),
      /changed since you opened it/,
      "conflict",
    );
    const r = await approveAndLock(
      finance,
      march.id,
      { fingerprint: before.fingerprint, confirm: "on" },
      randomUUID(),
    );
    expect(r.version).toBe(1);
    const after = await getWorksheet(ctx, march.id);
    expect(after.period.status).toBe("locked");
    expect(after.state).toBe("locked");
    expect(after.current!.lines["114"]).toBe(1300);
    expect(after.current!.evidence.map((e) => e.type).sort()).toEqual([
      "invoice",
      "outside_entry",
      "supplier_document",
    ]);
  });

  it("serves the stored PDF and CSV, and a package with every file", async () => {
    const pdf = await returnDocument(ctx, march.id, "summary.pdf", null);
    expect(pdf.fixed).toBe(true);
    expect(pdf.bytes.subarray(0, 5).toString()).toBe("%PDF-");
    const csvDoc = await returnDocument(ctx, march.id, "detail.csv", null);
    const text = csvDoc.bytes.toString("utf8");
    expect(text).toContain("RETURN,114");
    expect(text).toContain("Approved version 1");
    expect(text).not.toContain("PREVIEW");
    const pkg = await returnDocument(ctx, march.id, "package.zip", null);
    const names = unzip(pkg.bytes).map((f) => f.name);
    expect(names.slice(0, 4)).toEqual([
      "README.txt",
      "gst-hst-return-summary.pdf",
      "gst-hst-return-detail.csv",
      expect.stringMatching(/^evidence\//),
    ]);
    expect(names).toContain("evidence-index.csv");
    const readme = unzip(pkg.bytes)[0]!.data.toString("utf8");
    expect(readme).toMatch(/Approved and locked, version 1/);
    expect(readme).toMatch(/114 +Refund claimed +\$13\.00/);
  });

  it("keeps a locked period closed to new tax, outside entries and date changes", async () => {
    const extra = await approved(ctx, c.f, c.f.own08, addDays(monthEnd(-4), -2));
    const { id } = await createInvoiceDraft(ctx, { customer_id: c.f.customer });
    const { addTicketsToDraft, issueInvoice } = await import("@/domain/invoices");
    await addTicketsToDraft(ctx, id, { workslip_ids: [extra], revision: 1 });
    await updateDraftDetails(ctx, id, { invoice_date: monthEnd(-4), revision: await revisionOf(id) });
    await expect(issueInvoice(ctx, id, { revision: await revisionOf(id) })).rejects.toThrow(/locked|later/i);
    await expectError(
      addOutsideEntry(
        ctx,
        march.id,
        {
          kind: "instalment",
          reference: "INST-1",
          entry_date: monthEnd(-4),
          description: "Late instalment",
          tax: "10",
          evidence_note: "Bank",
        },
        null,
        null,
      ),
      /approved and locked/,
    );
    await expect(
      db().exec(
        sql`UPDATE tax_return_version SET lines = '{}'::jsonb WHERE reporting_period_id = ${march.id}`,
      ),
    ).rejects.toThrow(/permanent/);
    await expect(
      db().exec(
        sql`UPDATE tax_reporting_period SET filing_due_date = filing_due_date + 1 WHERE id = ${march.id}`,
      ),
    ).rejects.toThrow(/locked GST\/HST period cannot be changed/);
    await expect(
      updatePeriodDueDates(ctx, march.id, {
        filing_due_date: addDays(monthEnd(-4), 40),
        payment_due_date: addDays(monthEnd(-4), 40),
      }),
    ).rejects.toThrow();
    await expect(
      db().exec(sql`
        INSERT INTO purchase_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id,
          supplier_document_id, payee_type, driver_id, base_cents, tax_cents, itc_cents, note, created_by)
        SELECT company_id, 'test:locked', 'itc_claimed', ${monthEnd(-4)}, ${march.id}, supplier_document_id,
          payee_type, driver_id, 0, 0, 0, 'x', created_by
        FROM purchase_tax_event WHERE reporting_period_id = ${march.id} LIMIT 1`),
    ).rejects.toThrow(/open GST\/HST reporting period/);
  });

  it("lets only an administrator unlock before filing; the withdrawn version is kept", async () => {
    const finance = await join(c.companyId, await newUser("Finance Two"), ["finance"]);
    const p = await periodAt(c.companyId, monthStart(-4));
    await expectError(
      unlockReturn(finance, march.id, { reason: "Typo", revision: p.revision }),
      /administrator/,
    );
    await unlockReturn(ctx, march.id, {
      reason: "Fuel statement was for the wrong card",
      revision: p.revision,
    });
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.period.status).toBe("open");
    expect(sheet.versions.map((v) => [v.version, Boolean(v.unlocked_at)])).toEqual([[1, true]]);
    // Approve again: version 2.
    const r = await approveAndLock(
      ctx,
      march.id,
      { fingerprint: sheet.fingerprint, confirm: "on" },
      randomUUID(),
    );
    expect(r.version).toBe(2);
  });

  it("records the filing and the refund, then refuses to unlock a filed return", async () => {
    await expectError(
      recordFiling(ctx, march.id, {
        filed_on: monthEnd(-4),
        method: "netfile",
        confirmation: "123",
      }),
      /after its period ends/,
    );
    await recordFiling(ctx, march.id, {
      filed_on: addDays(monthEnd(-4), 20),
      method: "netfile",
      confirmation: "NF-TEST-0001",
    });
    await expectError(
      recordRemittance(ctx, march.id, {
        kind: "payment",
        amount: "13",
        paid_on: addDays(monthEnd(-4), 21),
        reference: "X",
      }),
      /nothing to pay/,
    );
    await recordRemittance(ctx, march.id, {
      kind: "refund",
      amount: "13.00",
      paid_on: addDays(monthEnd(-4), 40),
      reference: "CRA deposit 778",
    });
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.state).toBe("filed");
    expect(sheet.filing!.confirmation).toBe("NF-TEST-0001");
    expect(sheet.remittances.map((r) => [r.kind, r.amount])).toEqual([["refund", 1300]]);
    const p = await periodAt(c.companyId, monthStart(-4));
    await expectError(unlockReturn(ctx, march.id, { reason: "Change", revision: p.revision }), /filed/);
    const summary = (await periodSummaries(ctx)).find((s) => s.id === march.id)!;
    expect([summary.version, summary.refunded, summary.lines["114"]]).toEqual([2, 1300, 1300]);
  });
});

describe("a $113 advance in March for work invoiced in April (T03, T06)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const march = await periodAt(c.companyId, monthStart(-4));
  const april = await periodAt(c.companyId, monthStart(-3));

  it("blocks March while the unapplied money is undecided, then reports $13 in March", async () => {
    const r = await receive(ctx, c.f.customer, "113", addDays(monthStart(-4), 9));
    expect((await getWorksheet(ctx, march.id)).blockers.map((b) => b.key)).toContain("unapplied");
    await classifyUnapplied(ctx, r.id, {
      treatment: "advance",
      reason: "Customer paid ahead for April hauling",
      revision: "1",
    });
    const sheet = await getWorksheet(ctx, march.id);
    expect(sheet.blockers.map((b) => b.key)).not.toContain("unapplied");
    expect([sheet.lines["101"], sheet.lines["103"]]).toEqual([10000, 1300]);
    const w = await approved(ctx, c.f, c.f.own07, addDays(monthStart(-3), 5));
    const inv = await issued(ctx, c.f.customer, [w], { invoiceDate: addDays(monthStart(-3), 9) });
    await applyReceipt(ctx, r.id, { allocations: JSON.stringify([{ line_id: inv.line(w), amount: "113" }]) });
    const aprilSheet = await getWorksheet(ctx, april.id);
    expect([aprilSheet.lines["101"], aprilSheet.lines["103"]]).toEqual([90000, 11700]);
    expect((await getWorksheet(ctx, march.id)).lines["103"] + aprilSheet.lines["103"]).toBe(13000);
  });
});

describe("a nil period and a credit note after filing (T05, T07)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const nil = await periodAt(c.companyId, monthStart(-6));
  const may = await periodAt(c.companyId, monthStart(-5));
  const now = await periodAt(c.companyId, today);
  const w = await approved(ctx, c.f, c.f.own07, addDays(monthStart(-5), 3));
  const inv = await issued(ctx, c.f.customer, [w], { invoiceDate: addDays(monthStart(-5), 5) });

  it("produces an explicit zero worksheet for a period with nothing in it", async () => {
    const sheet = await getWorksheet(ctx, nil.id);
    expect(sheet.nil).toBe(true);
    expect(sheet.lines["109"]).toBe(0);
    await closeNil(ctx, nil.id);
    const after = await getWorksheet(ctx, nil.id);
    expect(after.current!.lines["113C"]).toBe(0);
    const csv = (await returnDocument(ctx, nil.id, "detail.csv", null)).bytes.toString("utf8");
    expect(csv).toContain("RETURN,109,line,,,,,,,,,0.00");
  });

  it("routes a credit note after filing to the open period, linked to the filed return", async () => {
    await closeNil(ctx, may.id);
    await recordFiling(ctx, may.id, {
      filed_on: addDays(monthEnd(-5), 10),
      method: "my_business_account",
      confirmation: "MBA-778899",
    });
    const filedLines = (await getWorksheet(ctx, may.id)).current!.lines;
    expect(filedLines["103"]).toBe(13000);
    await creditInvoice(ctx, inv.id, { reason: "Billed the wrong job", revision: await revisionOf(inv.id) });
    const mayAfter = await getWorksheet(ctx, may.id);
    expect(mayAfter.lines).toEqual(filedLines);
    const current = await getWorksheet(ctx, now.id);
    expect(current.lines["103"]).toBe(-13000);
    const into = await correctionLinks(ctx, current.period, "into");
    expect(into.map((l) => [l.label, l.tax_cents, l.other_period_id, l.other_filed_on])).toEqual([
      ["Credit note", -13000, may.id, addDays(monthEnd(-5), 10)],
    ]);
    const from = await correctionLinks(ctx, mayAfter.period, "from");
    expect(from.map((l) => [l.label, l.other_period_id])).toEqual([["Credit note", now.id]]);
  });
});

describe("flagged entries, the Quick Method and access (T06, T07)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const old = await periodAt(c.companyId, monthStart(-8));
  // Work done more than 30 days before the invoice date is flagged for review.
  const w = await approved(ctx, c.f, c.f.own07, monthStart(-9));
  await issued(ctx, c.f.customer, [w], { invoiceDate: addDays(monthStart(-8), 20) });
  const clerk = await join(c.companyId, await newUser("Tax Clerk"), ["office_clerk"]);

  it("blocks the close until a tax reviewer notes why a flagged entry stands", async () => {
    let sheet = await getWorksheet(ctx, old.id);
    expect(sheet.blockers.map((b) => b.key)).toEqual(expect.arrayContaining(["flagged", "outside"]));
    const [row] = (await salesRows(ctx, old.id)).filter((r) => r.flagged);
    const err = await reviewTaxEvent(ctx, { side: "sales", event_id: row!.id, note: "" }).catch(
      (e: AppError) => e,
    );
    expect((err as AppError).fieldErrors?.note).toMatch(/what you checked/);
    await reviewTaxEvent(ctx, {
      side: "sales",
      event_id: row!.id,
      note: "Customer asked us to hold the invoice until their job closed",
    });
    sheet = await getWorksheet(ctx, old.id);
    expect(sheet.blockers.map((b) => b.key)).not.toContain("flagged");
    await expectError(
      reviewTaxEvent(ctx, { side: "sales", event_id: row!.id, note: "Twice" }),
      /already reviewed/,
    );
  });

  it("refuses the regular worksheet's close under the Quick Method", async () => {
    const p = await getTaxProfile(ctx);
    await updateTaxProfile(ctx, {
      gst_hst_account: p.gst_hst_account,
      registration_effective_from: p.registration_effective_from,
      method: "quick",
      method_confirmed_on: monthStart(-12),
      filer_type: p.filer_type,
      fiscal_year_end_month: String(p.fiscal_year_end_month),
      fiscal_year_end_day: String(p.fiscal_year_end_day),
      revision: p.revision,
    });
    const sheet = await getWorksheet(ctx, old.id);
    expect(sheet.blockers[0]!.key).toBe("method");
    expect(sheet.blockers[0]!.message).toMatch(/Quick Method/);
    await expectError(
      approveAndLock(ctx, old.id, { fingerprint: sheet.fingerprint, confirm: "on" }, randomUUID()),
      /Quick Method/,
    );
  });

  it("keeps returns and their files away from office clerks and other companies", async () => {
    await expectError(getWorksheet(clerk, old.id), /do not have access to GST\/HST returns/, "forbidden");
    await expectError(returnDocument(clerk, old.id, "package.zip", null), /do not have access/, "forbidden");
    const other = await billingCompany();
    await expectError(getWorksheet(other.ctx, old.id), /not found/, "not_found");
    await expectError(
      reconcileOutside(clerk, old.id, { decision: "none", confirm: "on", revision: 1 }),
      /permission/,
      "forbidden",
    );
  });
});

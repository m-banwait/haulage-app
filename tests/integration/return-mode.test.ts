import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { purchasesCsv, summaryCsv } from "@/domain/gstReports";
import { getTaxProfile, setupIssues, updateReturnMode } from "@/domain/tax";
import { approveAndLock, returnDocument } from "@/domain/taxReturnExports";
import {
  addOutsideEntry,
  getWorksheet,
  periodSummaries,
  reconcileOutside,
  recordFiling,
  returnMode,
  salesRows,
  unlockReturn,
} from "@/domain/taxReturns";
import { addDays } from "@/lib/dates";
import { AppError } from "@/server/errors";
import { approved, billingCompany, issued, today } from "./billing-helpers";
import { db, join, newUser, sql } from "./helpers";

function monthStart(offset: number): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1 + offset;
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

async function periodAt(companyId: string, date: string) {
  return db().one<{ id: string; revision: number; status: string }>(sql`
    SELECT id, revision, status FROM tax_reporting_period
    WHERE company_id = ${companyId} AND ${date}::date BETWEEN start_date AND end_date`);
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

async function setMode(ctx: Parameters<typeof getTaxProfile>[0], mode: "app" | "external") {
  const p = await getTaxProfile(ctx);
  return updateReturnMode(ctx, { return_mode: mode, revision: p.revision });
}

describe("GST/HST return preparation turned off for companies filing with other software", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const earlier = await periodAt(c.companyId, monthStart(-3));
  const sale = await periodAt(c.companyId, monthStart(-2));
  const ws = await approved(ctx, c.f, c.f.own07, addDays(monthStart(-2), 3));
  await issued(ctx, c.f.customer, [ws], { invoiceDate: addDays(monthStart(-2), 5) });

  it("prepares returns in the app by default", async () => {
    expect(await returnMode(ctx)).toBe("app");
    expect((await getTaxProfile(ctx)).return_mode).toBe("app");
  });

  it("an earlier period approved in the app stays locked when preparation is turned off", async () => {
    await reconcileOutside(ctx, earlier.id, { decision: "none", confirm: "on", revision: earlier.revision });
    const w = await getWorksheet(ctx, earlier.id);
    await approveAndLock(ctx, earlier.id, { fingerprint: w.fingerprint, confirm: "on" }, randomUUID());
    const r = await setMode(ctx, "external");
    expect(r).toEqual({ changed: true, mode: "external" });
    expect(await returnMode(ctx)).toBe("external");
    expect((await periodAt(c.companyId, monthStart(-3))).status).toBe("locked");
    // The stored approved files can still be downloaded.
    const pdf = await returnDocument(ctx, earlier.id, "summary.pdf", null);
    expect(pdf.fixed).toBe(true);
  });

  it("keeps sales tax and input tax credits by period, with CSV exports", async () => {
    const s = (await periodSummaries(ctx)).find((p) => p.id === sale.id)!;
    expect(s.recorded).toMatchObject({ salesBase: 100000, salesTax: 13000, itc: 0, sales: 1 });
    expect((await salesRows(ctx, sale.id)).length).toBe(1);
    const summary = await summaryCsv(ctx);
    expect(summary.text.split("\r\n")[0]).not.toContain("Line 105");
    expect(summary.text).toContain(",1000.00,130.00,0.00,130.00");
    const itc = await purchasesCsv(ctx, sale.id);
    expect(itc.text).toContain("Total,,,,,,0.00,0.00,0.00,0 entries");
  });

  it("refuses return work while it is off", async () => {
    const p = await periodAt(c.companyId, monthStart(-2));
    await expectError(
      reconcileOutside(ctx, sale.id, { decision: "none", confirm: "on", revision: p.revision }),
      /turned off in Settings → GST\/HST/,
    );
    await expectError(
      addOutsideEntry(
        ctx,
        sale.id,
        {
          kind: "other_itc",
          reference: "JE-1",
          entry_date: addDays(monthStart(-2), 2),
          description: "Fuel",
          base: "100",
          tax: "13",
          evidence_note: "Binder",
        },
        null,
      ),
      /turned off/,
    );
    await expectError(returnDocument(ctx, sale.id, "summary.pdf", null), /turned off/);
    await expectError(returnDocument(ctx, sale.id, "package.zip", null), /turned off/);
    await expectError(
      recordFiling(ctx, earlier.id, { filed_on: today, method: "netfile", confirmation: "123" }),
      /turned off/,
    );
    await expectError(unlockReturn(ctx, earlier.id, { reason: "Test", revision: 1 }), /turned off/);
  });

  it("the database refuses new return records too", async () => {
    await expect(
      db().exec(sql`INSERT INTO tax_return_version (company_id) VALUES (${c.companyId})`),
    ).rejects.toThrow(/turned off/);
    await expect(
      db().exec(sql`INSERT INTO tax_external_entry (company_id) VALUES (${c.companyId})`),
    ).rejects.toThrow(/turned off/);
  });

  it("does not ask for a GST/HST reviewer while it is off", async () => {
    expect((await setupIssues(ctx)).map((i) => i.message)).not.toContain("No GST/HST reviewer is assigned.");
  });

  it("turning it back on restores the worksheet and return lines", async () => {
    expect(await setMode(ctx, "external")).toEqual({ changed: false, mode: "external" });
    await setMode(ctx, "app");
    const p = await periodAt(c.companyId, monthStart(-2));
    await reconcileOutside(ctx, sale.id, { decision: "none", confirm: "on", revision: p.revision });
    expect((await summaryCsv(ctx)).text.split("\r\n")[0]).toContain("Line 105");
    expect((await getWorksheet(ctx, sale.id)).lines["103"]).toBe(13000);
  });

  it("needs GST/HST settings access and the current revision", async () => {
    const clerk = await join(c.companyId, await newUser("Clerk"), ["office_clerk"]);
    await expectError(updateReturnMode(clerk, { return_mode: "external", revision: 1 }), /.+/, "forbidden");
    await expectError(
      updateReturnMode(ctx, { return_mode: "external", revision: 1 }),
      /Someone else/,
      "conflict",
    );
  });
});

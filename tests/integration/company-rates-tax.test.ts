import { describe, expect, it } from "vitest";
import { setCompanyLogo } from "@/domain/companies";
import { ctxFor } from "@/domain/ctx";
import { getCustomer } from "@/domain/directory";
import { addCustomerRate, addPayeeRate, listCustomerRates } from "@/domain/rates";
import { search } from "@/domain/search";
import { addFrequency, generatePeriods, getTaxProfile, listPeriods, updateTaxProfile } from "@/domain/tax";
import {
  approveWorkslip,
  countWorkslipsByStatus,
  createWorkslip,
  getWorkslip,
  listWorkslips,
  type WorkslipStatus,
} from "@/domain/workslips";
import { findGaps } from "@/lib/taxCalendar";
import { approveAndLock } from "@/domain/taxReturnExports";
import { getWorksheet, reconcileOutside, recordFiling } from "@/domain/taxReturns";
import { todayIn } from "@/lib/dates";
import { resetDemo } from "@/demo/seed";
import { fileFrom, solidPng } from "../images";
import { db, fleet, join, newCompany, newUser, sql, submitted, ticket } from "./helpers";

describe("company separation (F01)", async () => {
  const owner = await newUser("Owner");
  const a = await newCompany(owner, "Alpha Test Haulage Ltd.");
  const b = await newCompany(owner, "Beta Test Haulage Ltd.");
  const fa = await fleet(a.ctx);
  const fb = await fleet(b.ctx);
  const wsA = await createWorkslip(a.ctx, ticket(fa, fa.own07, "2026-03-01", { ticket_number: "ALPHA-1" }));

  it("a record from the other company is not found in the current company", async () => {
    await expect(getWorkslip(b.ctx, wsA.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(getCustomer(b.ctx, fa.customer)).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists, counts and search only show the current company", async () => {
    expect((await listWorkslips(b.ctx, {})).map((w) => w.id)).not.toContain(wsA.id);
    expect((await search(b.ctx, "ALPHA-1")).length).toBe(0);
    expect((await search(a.ctx, "ALPHA-1")).length).toBe(1);
  });

  it("the database refuses a ticket that points at another company's customer or truck", async () => {
    await expect(createWorkslip(b.ctx, ticket(fb, fa.own07, "2026-03-01"))).rejects.toThrow();
    await expect(
      createWorkslip(b.ctx, { ...ticket(fb, fb.own07, "2026-03-01"), customer_id: fa.customer }),
    ).rejects.toThrow();
  });

  it("a person without membership has no context in that company", async () => {
    const stranger = await newUser("Stranger");
    await expect(ctxFor(db(), stranger, a.companyId)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("rates are restricted and never reprice past work (F02)", async () => {
  const admin = await newUser("RateAdmin");
  const { ctx, companyId } = await newCompany(admin);
  const f = await fleet(ctx);
  const clerkUser = await newUser("Clerk");
  const clerk = await join(companyId, clerkUser, ["office_clerk"]);

  it("a clerk cannot read rates", async () => {
    await expect(listCustomerRates(clerk)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("records the version in force on the service date", async () => {
    await addCustomerRate(ctx, {
      customer_id: f.customer,
      unit_id: f.tonnes,
      rate: "50",
      effective_from: "2026-01-01",
    });
    await addPayeeRate(ctx, {
      payee_type: "driver",
      payee_id: f.driverA,
      basis: "per_unit",
      unit_id: f.tonnes,
      rate: "35",
      effective_from: "2026-01-01",
    });
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-03-05"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const before = await db().one<{ customer_rate_id: string; payee_rate_id: string }>(
      sql`SELECT customer_rate_id, payee_rate_id FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    await addCustomerRate(ctx, {
      customer_id: f.customer,
      unit_id: f.tonnes,
      rate: "55",
      effective_from: "2026-03-01",
      reason: "Price increase",
    });
    const after = await db().one<{ customer_rate_id: string }>(
      sql`SELECT customer_rate_id FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    expect(after.customer_rate_id).toBe(before.customer_rate_id);
    const versions = (await listCustomerRates(ctx, { customerId: f.customer })).map((r) => [
      r.rate,
      r.effective_from,
      r.effective_to,
    ]);
    expect(versions).toEqual([
      ["55.0000", "2026-03-01", null],
      ["50.0000", "2026-01-01", "2026-03-01"],
    ]);
  });

  it("a missing rate does not block approval", async () => {
    const ws = await submitted(ctx, ticket(f, f.north07, "2026-03-06"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const a = await db().one<{ payee_rate_id: string | null }>(
      sql`SELECT payee_rate_id FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    expect(a.payee_rate_id).toBeNull();
  });
});

describe("GST/HST reporting periods (T01)", async () => {
  const admin = await newUser("TaxAdmin");
  const { ctx } = await newCompany(admin);

  it("a new company starts with the method unconfirmed", async () => {
    expect((await getTaxProfile(ctx)).method).toBe("unconfirmed");
  });

  it("generates consecutive years with no gaps and refuses a gap or a repeat", async () => {
    const p = await getTaxProfile(ctx);
    await updateTaxProfile(ctx, {
      gst_hst_account: "123456789RT0001",
      method: "regular",
      method_confirmed_on: "2026-01-15",
      filer_type: "corporation",
      fiscal_year_end_month: "12",
      fiscal_year_end_day: "31",
      revision: p.revision,
    });
    await addFrequency(ctx, { frequency: "quarterly", effective_from: "2026-01-01", confirmed: "on" });
    await addFrequency(ctx, { frequency: "monthly", effective_from: "2027-01-01", confirmed: "on" });
    await generatePeriods(ctx, { fiscal_year: "2026" });
    await expect(generatePeriods(ctx, { fiscal_year: "2028" })).rejects.toThrow(/gap/);
    await generatePeriods(ctx, { fiscal_year: "2027" });
    await expect(generatePeriods(ctx, { fiscal_year: "2027" })).rejects.toThrow();
    const periods = await listPeriods(ctx);
    expect(periods).toHaveLength(4 + 12);
    expect(findGaps(periods)).toEqual([]);
    const q1 = periods.find((x) => x.start_date === "2026-01-01")!;
    expect([q1.end_date, q1.filing_due_date]).toEqual(["2026-03-31", "2026-04-30"]);
  });
});

describe("work register filters match the export (F04)", async () => {
  const admin = await newUser("Register");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);
  await submitted(ctx, ticket(f, f.own07, "2026-08-01"));
  await submitted(ctx, ticket(f, f.north07, "2026-08-02"));
  await createWorkslip(ctx, ticket(f, f.west07, "2026-08-03"));

  it("filters by driver, broker, truck and status consistently with the counts", async () => {
    const byBroker = await listWorkslips(ctx, { brokerId: f.north });
    expect(byBroker.every((r) => r.broker_id === f.north && r.driver_id === null)).toBe(true);
    const byDriver = await listWorkslips(ctx, { driverId: f.driverA });
    expect(byDriver.every((r) => r.driver_id === f.driverA)).toBe(true);
    const counts = await countWorkslipsByStatus(ctx, { from: "2026-08-01", to: "2026-08-31" });
    for (const status of ["draft", "in_review"] as WorkslipStatus[]) {
      const rows = await listWorkslips(ctx, { from: "2026-08-01", to: "2026-08-31", status });
      expect(rows.length).toBe(counts[status]);
    }
  });
});

describe("demo reset (only the demo company)", async () => {
  const owner = await newUser("RealOwner");
  const real = await newCompany(owner, "Real Company For Test Ltd.");
  const f = await fleet(real.ctx);
  const ws = await createWorkslip(real.ctx, ticket(f, f.own07, "2026-02-02"));

  it("recreates the demo company (even with a logo set) and leaves other companies untouched", async () => {
    const firstDemo = await resetDemo();
    const demoAdmin = await db().one<{ user_id: string }>(sql`
      SELECT m.user_id FROM membership m
      JOIN membership_role r ON r.membership_id = m.id AND r.role = 'administrator'
      WHERE m.company_id = ${firstDemo} LIMIT 1`);
    const demoCtx = await ctxFor(db(), demoAdmin.user_id, firstDemo);
    await setCompanyLogo(
      demoCtx,
      "light",
      fileFrom(solidPng(60, 20, [200, 30, 30, 255]), "demo.png", "image/png"),
    );
    // A demo return approved, locked and filed (permanent records elsewhere) is still reset.
    const today = todayIn(demoCtx.timezone);
    const ended = await db().maybeOne<{ id: string; revision: number }>(sql`
      SELECT id, revision FROM tax_reporting_period
      WHERE company_id = ${firstDemo} AND status = 'open' AND end_date < ${today}::date
      ORDER BY start_date LIMIT 1`);
    if (ended) {
      await reconcileOutside(demoCtx, ended.id, {
        decision: "none",
        confirm: "on",
        revision: ended.revision,
      });
      const w = await getWorksheet(demoCtx, ended.id);
      await approveAndLock(demoCtx, ended.id, { fingerprint: w.fingerprint, confirm: "on" }, null);
      await recordFiling(demoCtx, ended.id, {
        filed_on: today,
        method: "netfile",
        confirmation: "DEMO-TEST",
      });
    }
    const secondDemo = await resetDemo();
    expect(secondDemo).not.toBe(firstDemo);
    const fresh = await db().one<{ logo_file_id: string | null }>(
      sql`SELECT logo_file_id FROM company WHERE id = ${secondDemo}`,
    );
    expect(fresh.logo_file_id).toBeNull();
    const demos = await db().one<{ n: number }>(sql`SELECT count(*)::int AS n FROM company WHERE is_demo`);
    expect(demos.n).toBe(1);
    expect((await getWorkslip(real.ctx, ws.id)).id).toBe(ws.id);
    const realTrucks = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM truck WHERE company_id = ${real.companyId}`,
    );
    expect(realTrucks.n).toBe(4);
  }, 120_000);

  it("the database refuses to delete a real company", async () => {
    await expect(db().exec(sql`DELETE FROM company WHERE id = ${real.companyId}`)).rejects.toThrow();
  });
});

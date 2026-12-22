import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPayee, setDirectoryStatus as setStatus } from "@/domain/directory";
import { createTruck, listDayDrivers, listTrucks, removeDayDriver, setDayDrivers } from "@/domain/fleet";
import { listPaymentMethods, postReceipt } from "@/domain/receipts";
import { suggestDriver } from "@/domain/truckLookup";
import { approveWorkslip, getWorkslip, reviewState, updateWorkslip } from "@/domain/workslips";
import { addDays, todayIn } from "@/lib/dates";
import { AppError } from "@/server/errors";
import { approved, billingCompany, issued } from "./billing-helpers";
import { db, fleet, join, newCompany, newUser, sql, submitted, ticket } from "./helpers";

async function expectError(p: Promise<unknown>, pattern: RegExp, field?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).message).toMatch(pattern);
  if (field) expect((err as AppError).fieldErrors?.[field]).toBeTruthy();
}

async function approvalOf(workslipId: string) {
  return db().one<{
    driver_id: string | null;
    broker_id: string | null;
    assignment_id: string | null;
    driver_source: string | null;
    payee_name: string;
  }>(sql`
    SELECT driver_id, broker_id, assignment_id, driver_source, payee_name FROM workslip_approval
    WHERE workslip_id = ${workslipId} AND superseded_at IS NULL`);
}

describe("any company driver on any company truck, any day", async () => {
  const admin = await newUser("Dispatch");
  const { ctx, companyId } = await newCompany(admin);
  const f = await fleet(ctx);
  const casey = (await createPayee(ctx, "driver", { legal_name: "Casey Example" })).id;
  // A company truck with no default driver at all.
  const spare = (
    await createTruck(ctx, { ownership: "own", unit_number: "30", in_service_from: "2026-01-01" })
  ).id;

  it("a ticket can name any driver, not only the truck's default", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-03-02", { driver_id: casey }));
    expect(ws.current.driver_id).toBe(casey);
    expect(ws.current.driver_source).toBe("ticket");
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    expect(await approvalOf(ws.id)).toEqual({
      driver_id: casey,
      broker_id: null,
      assignment_id: null,
      driver_source: "ticket",
      payee_name: "Casey Example",
    });
  });

  it("without a choice, the ticket takes the truck's default driver", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-03-03"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const a = await approvalOf(ws.id);
    expect(a).toMatchObject({ driver_id: f.driverA, driver_source: "default" });
    expect(a.assignment_id).not.toBeNull();
  });

  it("a truck with no default driver works once the ticket names one", async () => {
    const blank = await submitted(ctx, ticket(f, spare, "2026-03-04"));
    await expectError(approveWorkslip(ctx, blank.id, { revision: blank.revision }), /Choose the driver/);
    const named = await submitted(ctx, ticket(f, spare, "2026-03-05", { driver_id: f.driverB }));
    await approveWorkslip(ctx, named.id, { revision: named.revision });
    expect(await approvalOf(named.id)).toMatchObject({ driver_id: f.driverB, assignment_id: null });
  });

  it("a driver set for the day is suggested instead of the default", async () => {
    const r = await setDayDrivers(ctx, f.own07, {
      driver_id: f.driverB,
      from_date: "2026-03-10",
      note: "Alex off",
    });
    expect(r).toMatchObject({ added: 1, replaced: 0, unchanged: 0, days: 1 });
    const s = await suggestDriver(db(), ctx, { truckId: f.own07, serviceDate: "2026-03-10" });
    expect(s.suggested).toMatchObject({ driver_id: f.driverB, source: "day" });
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-03-10"));
    expect(ws.current).toMatchObject({
      driver_id: f.driverB,
      driver_source: "day",
      payee_name: "Blair Example",
    });
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    expect(await approvalOf(ws.id)).toMatchObject({ driver_id: f.driverB, driver_source: "day" });
    // The next day goes back to the default.
    const next = await submitted(ctx, ticket(f, f.own07, "2026-03-11"));
    expect(next.current.driver_id).toBe(f.driverA);
  });

  it("one driver can be on two trucks the same day (a mid-day change of truck)", async () => {
    await setDayDrivers(ctx, f.own07, { driver_id: casey, from_date: "2026-03-12" });
    await setDayDrivers(ctx, f.own08, { driver_id: casey, from_date: "2026-03-12" });
    const a = await submitted(ctx, ticket(f, f.own07, "2026-03-12", { start_time: "07:00" }));
    const b = await submitted(ctx, ticket(f, f.own08, "2026-03-12", { start_time: "13:00" }));
    expect([a.current.driver_id, b.current.driver_id]).toEqual([casey, casey]);
  });

  it("replacing the day's driver after a ticket relied on it blocks approval until confirmed", async () => {
    await setDayDrivers(ctx, f.own08, {
      driver_id: f.driverA,
      from_date: "2026-03-13",
      to_date: "2026-03-14",
    });
    const relying = await submitted(ctx, ticket(f, f.own08, "2026-03-13"));
    const chosen = await submitted(ctx, ticket(f, f.own08, "2026-03-14", { driver_id: casey }));
    const r = await setDayDrivers(ctx, f.own08, {
      driver_id: f.driverB,
      from_date: "2026-03-13",
      to_date: "2026-03-14",
    });
    expect(r).toMatchObject({ added: 2, replaced: 2 });
    const state = await reviewState(db(), ctx, { id: relying.id, current_revision_no: 1 });
    expect(state.blockers.map((b) => b.field)).toContain("driver_id");
    await expectError(
      approveWorkslip(ctx, relying.id, { revision: relying.revision }),
      /changed after this ticket was saved \(saved: Alex Example; now: Blair Example\)/,
    );
    // A driver chosen on the ticket itself is not affected.
    await approveWorkslip(ctx, chosen.id, { revision: chosen.revision });
    // Saving again confirms who drove.
    const cur = await getWorkslip(ctx, relying.id);
    await updateWorkslip(ctx, relying.id, {
      ...ticket(f, f.own08, "2026-03-13", { ticket_number: cur.current.ticket_number, driver_id: f.driverA }),
      revision: cur.revision,
      intent: "submit",
    });
    const again = await getWorkslip(ctx, relying.id);
    expect(again.current).toMatchObject({ driver_id: f.driverA, driver_source: "ticket" });
    await approveWorkslip(ctx, relying.id, { revision: again.revision });
    // Removal is recorded, never deleted.
    const rows = await db().many<{
      driver_id: string;
      removed_at: Date | null;
      remove_reason: string | null;
    }>(sql`
      SELECT driver_id, removed_at, remove_reason FROM truck_day_driver
      WHERE truck_id = ${f.own08} AND work_date = '2026-03-13' ORDER BY created_at`);
    expect(rows.map((x) => [x.driver_id, x.removed_at !== null])).toEqual([
      [f.driverA, true],
      [f.driverB, false],
    ]);
    expect(rows[0]!.remove_reason).toBe("Replaced by Blair Example");
  });

  it("sets a run of days, skips days already set, and removes one with a record", async () => {
    const r = await setDayDrivers(
      ctx,
      f.own08,
      { driver_id: casey, from_date: "2026-04-06", to_date: "2026-04-08" },
      randomUUID(),
    );
    expect(r).toMatchObject({ added: 3, days: 3 });
    const again = await setDayDrivers(ctx, f.own08, {
      driver_id: casey,
      from_date: "2026-04-06",
      to_date: "2026-04-08",
    });
    expect(again).toMatchObject({ added: 0, unchanged: 3 });
    const list = await listDayDrivers(ctx, f.own08, { from: "2026-04-01" });
    const middle = list.find((x) => x.work_date === "2026-04-07")!;
    await removeDayDriver(ctx, middle.id, { reason: "Casey sick" });
    expect((await listDayDrivers(ctx, f.own08, { from: "2026-04-01" })).map((x) => x.work_date)).toEqual([
      "2026-04-06",
      "2026-04-08",
    ]);
    await expectError(removeDayDriver(ctx, middle.id, {}), /already removed/);
  });

  it("refuses more than 31 days, days out of service and inactive drivers", async () => {
    await expectError(
      setDayDrivers(ctx, f.own08, { driver_id: casey, from_date: "2026-05-01", to_date: "2026-06-15" }),
      /at most 31 days/i,
      "to_date",
    );
    await expectError(
      setDayDrivers(ctx, f.own08, { driver_id: casey, from_date: "2025-12-30", to_date: "2026-01-02" }),
      /not in service/,
    );
    const gone = (await createPayee(ctx, "driver", { legal_name: "Former Example" })).id;
    await setStatus(ctx, "driver", gone, { status: "archived", revision: 1 });
    await expectError(
      setDayDrivers(ctx, f.own08, { driver_id: gone, from_date: "2026-05-01" }),
      /active driver/,
    );
  });

  it("a brokered truck never takes a company driver, in the app or the database", async () => {
    await expectError(
      setDayDrivers(ctx, f.north07, { driver_id: casey, from_date: "2026-03-02" }),
      /belongs to its broker/,
    );
    await expectError(
      submitted(ctx, ticket(f, f.north07, "2026-03-02", { driver_id: casey })),
      /field needs attention/,
      "driver_id",
    );
    await expect(
      db().exec(sql`
        INSERT INTO truck_day_driver (company_id, truck_id, work_date, driver_id, created_by)
        VALUES (${companyId}, ${f.north07}, '2026-03-02', ${casey}, ${admin})`),
    ).rejects.toThrow(/Only company trucks/);
    // Brokered tickets still go to the broker only.
    const ws = await submitted(ctx, ticket(f, f.north07, "2026-03-02"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    expect(await approvalOf(ws.id)).toMatchObject({
      driver_id: null,
      broker_id: f.north,
      driver_source: null,
    });
  });

  it("the database keeps the one-payee rule and refuses a source on brokered work", async () => {
    const ws = await submitted(ctx, ticket(f, f.west07, "2026-03-05"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    await expect(
      db().exec(sql`UPDATE workslip_approval SET driver_source = 'ticket' WHERE workslip_id = ${ws.id}`),
    ).rejects.toThrow();
    await expect(
      db().exec(sql`UPDATE workslip_approval SET assignment_id = NULL WHERE workslip_id = ${ws.id}`),
    ).rejects.toThrow();
  });

  it("office clerks can set the day's driver; people without fleet or ticket access cannot", async () => {
    const clerk = await join(companyId, await newUser("Clerk"), ["office_clerk"]);
    await setDayDrivers(clerk, f.own07, { driver_id: casey, from_date: "2026-04-20" });
    const fin = await join(companyId, await newUser("Finance"), ["finance"]);
    await expectError(
      setDayDrivers(fin, f.own07, { driver_id: casey, from_date: "2026-04-21" }),
      /cannot change/,
    );
  });

  it("the fleet list shows today's driver and finds the truck by that driver", async () => {
    const today = todayIn(ctx.timezone);
    await setDayDrivers(ctx, f.own07, { driver_id: casey, from_date: today });
    const rows = await listTrucks(ctx, { view: "own", driverId: casey });
    const row = rows.find((t) => t.id === f.own07)!;
    expect(row).toMatchObject({ today_driver_id: casey, today_driver_name: "Casey Example" });
    expect(row.current_payee_name).toBe("Alex Example");
  });

  it("a driver booked on a future day cannot be archived until it is removed", async () => {
    const d = (await createPayee(ctx, "driver", { legal_name: "Future Example" })).id;
    const day = addDays(todayIn(ctx.timezone), 3);
    await setDayDrivers(ctx, f.own08, { driver_id: d, from_date: day });
    await expectError(
      setStatus(ctx, "driver", d, { status: "archived", revision: 1 }),
      /still set on a truck/,
    );
  });
});

describe("the chosen driver is the one paid (B01, one payee)", async () => {
  const c = await billingCompany();
  const { ctx } = c;
  const casey = (await createPayee(ctx, "driver", { legal_name: "Casey Example" })).id;

  it("a fully paid ticket's obligation goes to the driver named on it, not the truck's default", async () => {
    const date = addDays(todayIn(ctx.timezone), -20);
    const ws = await approved(ctx, c.f, c.f.own07, date, { driver_id: casey });
    const inv = await issued(ctx, c.f.customer, [ws]);
    const eft = (await listPaymentMethods(ctx)).find((m) => m.name === "EFT")!.id;
    await postReceipt(
      ctx,
      {
        customer_id: c.f.customer,
        received_on: todayIn(ctx.timezone),
        payment_method_id: eft,
        reference: `EFT-${randomUUID().slice(0, 8)}`,
        amount: "1130",
        allocations: JSON.stringify([{ line_id: inv.line(ws), amount: "1130" }]),
      },
      null,
    );
    const o = await db().one<{ payee_type: string; driver_id: string | null; broker_id: string | null }>(sql`
      SELECT payee_type, driver_id, broker_id FROM payable_obligation WHERE workslip_id = ${ws}`);
    expect(o).toEqual({ payee_type: "driver", driver_id: casey, broker_id: null });
  });
});

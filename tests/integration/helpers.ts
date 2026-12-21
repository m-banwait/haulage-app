import { randomUUID } from "node:crypto";
import { afterAll } from "vitest";
import { createCompany } from "@/domain/companies";
import { ctxFor } from "@/domain/ctx";
import { createCustomer, createPayee } from "@/domain/directory";
import { addAssignment, createTruck } from "@/domain/fleet";
import { createLocalUser } from "@/domain/users";
import { createWorkslip, getWorkslip, type EntryInput } from "@/domain/workslips";
import { closePool, db, sql, withTx } from "@/lib/db";
import type { RoleKey } from "@/server/permissions";
import type { Ctx } from "@/server/context";

afterAll(async () => {
  await closePool();
});

/** A sign-in that may create companies (all names and emails are invented test data). */
export async function newUser(label = "Tester"): Promise<string> {
  const email = `${label.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 8)}@example.test`;
  return withTx(async (tx) => {
    const id = await createLocalUser(tx, { email, name: label, password: "test-password-1" });
    await tx.exec(sql`INSERT INTO platform_role (user_id, can_create_companies) VALUES (${id}, true)`);
    return id;
  });
}

export async function newCompany(adminId: string, name = `Test Haulage ${randomUUID().slice(0, 6)} Ltd.`) {
  const { companyId } = await createCompany(
    { userId: adminId },
    { legal_name: name, timezone: "America/Toronto" },
    null,
  );
  return { companyId, ctx: await ctxFor(db(), adminId, companyId) };
}

/** Adds an existing user to a company with the given roles and returns their context there. */
export async function join(companyId: string, userId: string, roles: RoleKey[]): Promise<Ctx> {
  await withTx(async (tx) => {
    const m = await tx.one<{ id: string }>(sql`
      INSERT INTO membership (company_id, user_id, created_by) VALUES (${companyId}, ${userId}, ${userId}) RETURNING id`);
    for (const r of roles)
      await tx.exec(sql`INSERT INTO membership_role (membership_id, role) VALUES (${m.id}, ${r})`);
  });
  return ctxFor(db(), userId, companyId);
}

export async function unitId(ctx: Ctx, code: string): Promise<string> {
  return (
    await db().one<{ id: string }>(
      sql`SELECT id FROM unit_of_measure WHERE company_id = ${ctx.companyId} AND code = ${code}`,
    )
  ).id;
}

/** A small fleet: own trucks 07 and 08 with drivers, and broker trucks 07 for two brokers. */
export async function fleet(ctx: Ctx, from = "2026-01-01") {
  const customer = (await createCustomer(ctx, { name: "Sample Paving Co." })).id;
  const driverA = (await createPayee(ctx, "driver", { legal_name: "Alex Example" })).id;
  const driverB = (await createPayee(ctx, "driver", { legal_name: "Blair Example" })).id;
  const north = (await createPayee(ctx, "broker", { legal_name: "North Test Broker Ltd." })).id;
  const west = (await createPayee(ctx, "broker", { legal_name: "West Test Broker Ltd." })).id;
  const own07 = (
    await createTruck(ctx, { ownership: "own", unit_number: "07", in_service_from: from, driver_id: driverA })
  ).id;
  const own08 = (
    await createTruck(ctx, { ownership: "own", unit_number: "08", in_service_from: from, driver_id: driverB })
  ).id;
  const north07 = (
    await createTruck(ctx, {
      ownership: "brokered",
      broker_id: north,
      unit_number: "07",
      in_service_from: from,
    })
  ).id;
  const west07 = (
    await createTruck(ctx, {
      ownership: "brokered",
      broker_id: west,
      unit_number: "07",
      in_service_from: from,
    })
  ).id;
  return {
    customer,
    driverA,
    driverB,
    north,
    west,
    own07,
    own08,
    north07,
    west07,
    tonnes: await unitId(ctx, "t"),
    hours: await unitId(ctx, "h"),
  };
}

export type Fleet = Awaited<ReturnType<typeof fleet>>;

let ticketSeq = 1000;

export function ticket(f: Fleet, truckId: string, date: string, extra: EntryInput = {}): EntryInput {
  ticketSeq++;
  return {
    source: "paper_ticket",
    ticket_issuer: "Test Scale",
    ticket_number: `T-${ticketSeq}`,
    service_date: date,
    customer_id: f.customer,
    truck_id: truckId,
    billing_basis: "weight",
    quantity: "10",
    unit_id: f.tonnes,
    ...extra,
  };
}

export async function submitted(ctx: Ctx, input: EntryInput) {
  const ws = await createWorkslip(ctx, { ...input, intent: "submit" });
  return getWorkslip(ctx, ws.id);
}

export { addAssignment, db, sql };

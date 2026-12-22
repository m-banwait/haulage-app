import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  archiveTruck,
  createTruck,
  getTruck,
  listTrucks,
  reactivateTruck,
  renumberTruck,
} from "@/domain/fleet";
import { commitTruckImport, previewTruckImport } from "@/domain/fleetImport";
import { findTrucksByUnit } from "@/domain/truckLookup";
import { AppError, toAppError } from "@/server/errors";
import { approveWorkslip, getWorkslip, listWorkslips } from "@/domain/workslips";
import { addAssignment, db, fleet, newCompany, newUser, sql, submitted, ticket } from "./helpers";

describe("unit numbers and fleets (FL01–FL03)", async () => {
  const admin = await newUser("Fleet");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);

  it("lets two brokers each have unit 07, but not two of our own", async () => {
    expect(f.north07).not.toBe(f.west07);
    const err = await createTruck(ctx, {
      ownership: "own",
      unit_number: "007",
      in_service_from: "2026-02-01",
    }).catch((e: unknown) => toAppError(e));
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).fieldErrors?.unit_number).toMatch(/already/i);
  });

  it("looking up 07 in one broker's fleet never returns our own 07", async () => {
    const hits = await findTrucksByUnit(ctx, { fleet: `broker:${f.north}`, unit: "07", date: "2026-03-01" });
    expect(hits.map((h) => h.truck_id)).toEqual([f.north07]);
    const own = await findTrucksByUnit(ctx, { fleet: "own", unit: "7", date: "2026-03-01" });
    expect(own.map((h) => h.truck_id)).toEqual([f.own07]);
    const any = await findTrucksByUnit(ctx, { fleet: "any", unit: "07", date: "2026-03-01" });
    expect(any).toHaveLength(3);
  });

  it("renumbering and a driver change leave approved work as it was", async () => {
    const ws = await submitted(ctx, ticket(f, f.own08, "2026-03-10"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const t = await getTruck(ctx, f.own08);
    await renumberTruck(ctx, f.own08, {
      unit_number: "108",
      effective_from: "2026-04-01",
      reason: "New decals",
      revision: t.revision,
    });
    await addAssignment(ctx, f.own08, { driver_id: f.driverA, start_date: "2026-04-01" });
    const after = await getWorkslip(ctx, ws.id);
    expect(after.approval?.unit_number).toBe("08");
    expect(after.approval?.payee_name).toBe("Blair Example");
    // Searching by the old number still finds the truck.
    const byOld = await listTrucks(ctx, { view: "all", status: "all", q: "08" });
    expect(byOld.map((r) => r.id)).toContain(f.own08);
    expect((await getTruck(ctx, f.own08)).unit_number).toBe("108");
  });

  it("a broker assignment cannot be cut short before approved work it covers", async () => {
    const ws = await submitted(ctx, ticket(f, f.north07, "2026-06-15"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    await expect(addAssignment(ctx, f.north07, { start_date: "2026-06-01" })).rejects.toThrow(
      /Approved tickets after this start/,
    );
  });

  it("a company truck's default driver can change over approved work, which keeps its driver", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-06-15"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    await addAssignment(ctx, f.own07, { driver_id: f.driverB, start_date: "2026-06-01" });
    const after = await getWorkslip(ctx, ws.id);
    expect(after.approval?.payee_name).toBe("Alex Example");
    expect(after.approval?.driver_source).toBe("default");
  });

  it("archiving keeps history searchable and a reactivated truck can work again", async () => {
    const id = (
      await createTruck(ctx, {
        ownership: "own",
        unit_number: "55",
        in_service_from: "2026-01-01",
        driver_id: f.driverB,
      })
    ).id;
    const ws = await submitted(ctx, ticket(f, id, "2026-02-01"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    let t = await getTruck(ctx, id);
    await archiveTruck(ctx, id, { last_day: "2026-02-28", reason: "Sold", revision: t.revision });
    t = await getTruck(ctx, id);
    expect(t.status).toBe("archived");
    expect((await listTrucks(ctx, { view: "own", status: "active" })).map((r) => r.id)).not.toContain(id);
    expect((await listTrucks(ctx, { view: "own", status: "all", q: "55" })).map((r) => r.id)).toContain(id);
    expect((await listWorkslips(ctx, { truckId: id })).map((w) => w.id)).toContain(ws.id);
    await reactivateTruck(ctx, id, { unit_number: "55", from_date: "2026-09-01", revision: t.revision });
    expect((await getTruck(ctx, id)).status).toBe("active");
  });

  it("a replacement truck can reuse a retired number with its own history", async () => {
    const old = (
      await createTruck(ctx, { ownership: "own", unit_number: "66", in_service_from: "2026-01-01" })
    ).id;
    const t = await getTruck(ctx, old);
    await archiveTruck(ctx, old, { last_day: "2026-03-31", reason: "Retired", revision: t.revision });
    const replacement = (
      await createTruck(ctx, { ownership: "own", unit_number: "66", in_service_from: "2026-04-01" })
    ).id;
    expect(replacement).not.toBe(old);
    const march = await findTrucksByUnit(ctx, { fleet: "own", unit: "66", date: "2026-03-15" });
    const may = await findTrucksByUnit(ctx, { fleet: "own", unit: "66", date: "2026-05-15" });
    expect(march.map((h) => h.truck_id)).toEqual([old]);
    expect(may.map((h) => h.truck_id)).toEqual([replacement]);
  });
});

describe("truck CSV import (FL01)", async () => {
  const admin = await newUser("Importer");
  const { ctx } = await newCompany(admin);
  await fleet(ctx);

  const csv = `unit_number,ownership,broker,driver,in_service_from,plate,vin,make,model,year,notes
31,own,,Alex Example,2026-01-01,TEST 31,,Mack,Granite,2020,
07,own,,,2026-01-01,,,,,,
31,own,,,2026-01-01,,,,,,
B-9,brokered,North Test Broker Ltd.,,2026-01-01,,,,,,
`;

  it("previews new rows, in-file duplicates and clashes with existing numbers", async () => {
    const p = await previewTruckImport(db(), ctx, "trucks.csv", csv);
    const byRow = p.rows.map((r) => r.status);
    expect(byRow).toEqual(["new", "error", "error", "new"]);
  });

  it("imports once; replaying the same file creates nothing", async () => {
    const first = await commitTruckImport(ctx, "trucks.csv", csv, randomUUID());
    const replay = await previewTruckImport(db(), ctx, "trucks.csv", csv);
    expect(replay.counts.new).toBe(0);
    await commitTruckImport(ctx, "trucks.csv", csv, randomUUID());
    const n = await db().one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM truck_unit_number WHERE company_id = ${ctx.companyId} AND unit_key IN ('31', 'B9')`);
    expect(n.n).toBe(2);
    expect(first).toBeTruthy();
  });
});

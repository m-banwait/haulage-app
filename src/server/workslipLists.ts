import { listCustomers } from "@/domain/directory";
import { listJobs, listMaterials, listSites, listUnits } from "@/domain/operations";
import { listTruckOptions } from "@/domain/truckLookup";
import { db, sql } from "@/lib/db";
import type { Ctx } from "./context";

/** Pick lists for the workslip form, all from the active company. */
export async function loadWorkslipLists(ctx: Ctx, serviceDate: string) {
  const [customers, jobs, sites, materials, units, issuers, trucks, drivers] = await Promise.all([
    listCustomers(ctx),
    listJobs(ctx),
    listSites(ctx),
    listMaterials(ctx),
    listUnits(ctx),
    db().many<{ ticket_issuer: string }>(sql`
      SELECT DISTINCT r.ticket_issuer FROM workslip_revision r
      WHERE r.company_id = ${ctx.companyId} AND r.ticket_issuer IS NOT NULL
      ORDER BY r.ticket_issuer LIMIT 100`),
    listTruckOptions(ctx, serviceDate),
    db().many<{ id: string; display_name: string; status: string }>(sql`
      SELECT id, display_name, status FROM driver WHERE company_id = ${ctx.companyId}
      ORDER BY status = 'active' DESC, display_name`),
  ]);
  return {
    lists: {
      customers: customers.map((c) => ({ id: c.id, name: c.name })),
      jobs: jobs.map((j) => ({
        id: j.id,
        name: j.name,
        code: j.code,
        customer_id: j.customer_id,
        pickup_site_id: j.pickup_site_id,
        dropoff_site_id: j.dropoff_site_id,
      })),
      sites: sites.map((s) => ({ id: s.id, name: s.name })),
      materials: materials.map((m) => ({ id: m.id, name: m.name })),
      units: units.map((u) => ({ id: u.id, code: u.code, label: u.label, kind: u.kind })),
      issuers: issuers.map((i) => i.ticket_issuer),
      drivers: drivers.map((d) => ({ id: d.id, name: d.display_name, active: d.status === "active" })),
    },
    trucks: trucks.map((t) => ({
      truck_id: t.truck_id,
      ownership: t.ownership,
      broker_name: t.broker_name,
      unit_number: t.unit_number,
      status: t.status,
    })),
  };
}

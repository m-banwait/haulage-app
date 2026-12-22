import { z } from "zod";
import { addDays, compareDates, formatDate, todayIn, zonedToInstant } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { conflict, forbidden, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import {
  enumField,
  optDate,
  optInt,
  optText,
  optTime,
  optUuid,
  parseInput,
  reqDate,
  reqText,
  reqUuid,
  revisionField,
} from "@/server/validation";
import { isUuid, likePattern, lockRow, updateWithRevision } from "./common";

/** FL01–FL02 · Fleet Settings and truck history. */

export interface TruckListRow {
  id: string;
  ownership: "own" | "brokered";
  broker_id: string | null;
  broker_name: string | null;
  unit_number: string | null;
  previous_numbers: string | null;
  plate: string | null;
  vehicle: string | null;
  status: "active" | "archived";
  assignment_type: "drivered" | "brokered" | null;
  current_driver_id: string | null;
  current_payee_name: string | null;
  /** Company trucks: a different driver set for today, if any. */
  today_driver_id: string | null;
  today_driver_name: string | null;
  last_work_date: string | null;
}

export interface TruckFilters {
  view?: "own" | "brokered" | "all";
  q?: string | null;
  status?: "active" | "archived" | "all";
  driverId?: string | null;
  brokerId?: string | null;
}

export async function listTrucks(
  ctx: Ctx,
  filters: TruckFilters = {},
  tx: Db = db(),
): Promise<TruckListRow[]> {
  const today = todayIn(ctx.timezone);
  const pattern = likePattern(filters.q);
  const status = filters.status ?? "active";
  return tx.many<TruckListRow>(sql`
    WITH nums AS (
      SELECT DISTINCT ON (truck_id) truck_id, unit_number
      FROM truck_unit_number WHERE company_id = ${ctx.companyId}
      ORDER BY truck_id, (daterange(valid_from, valid_to) @> ${today}::date) DESC, valid_from DESC
    ), cur AS (
      SELECT a.truck_id, a.assignment_type, a.driver_id, coalesce(d.display_name, b.display_name) AS payee_name
      FROM truck_assignment a LEFT JOIN driver d ON d.id = a.driver_id LEFT JOIN broker b ON b.id = a.broker_id
      WHERE a.company_id = ${ctx.companyId} AND a.valid_during @> now()
    ), day AS (
      SELECT x.truck_id, x.driver_id, d.display_name AS driver_name
      FROM truck_day_driver x JOIN driver d ON d.id = x.driver_id
      WHERE x.company_id = ${ctx.companyId} AND x.work_date = ${today}::date AND x.removed_at IS NULL
    )
    SELECT t.id, t.ownership, t.broker_id, b.display_name AS broker_name, nums.unit_number,
      (SELECT string_agg(o.unit_number, ', ' ORDER BY o.valid_from) FROM truck_unit_number o
        WHERE o.truck_id = t.id AND o.unit_number <> nums.unit_number) AS previous_numbers,
      t.plate, nullif(concat_ws(' ', t.year::text, t.make, t.model), '') AS vehicle, t.status,
      cur.assignment_type, cur.driver_id AS current_driver_id, cur.payee_name AS current_payee_name,
      day.driver_id AS today_driver_id, day.driver_name AS today_driver_name,
      (SELECT max(r.service_date) FROM workslip w JOIN workslip_revision r
         ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
        WHERE w.company_id = t.company_id AND r.truck_id = t.id AND w.status <> 'rejected') AS last_work_date
    FROM truck t
    LEFT JOIN nums ON nums.truck_id = t.id
    LEFT JOIN broker b ON b.id = t.broker_id
    LEFT JOIN cur ON cur.truck_id = t.id
    LEFT JOIN day ON day.truck_id = t.id
    WHERE t.company_id = ${ctx.companyId}
      ${filters.view === "own" ? sql`AND t.ownership = 'own'` : filters.view === "brokered" ? sql`AND t.ownership = 'brokered'` : sql.empty}
      ${status !== "all" ? sql`AND t.status = ${status}` : sql.empty}
      ${filters.brokerId && isUuid(filters.brokerId) ? sql`AND t.broker_id = ${filters.brokerId}` : sql.empty}
      ${filters.driverId && isUuid(filters.driverId) ? sql`AND (cur.driver_id = ${filters.driverId} OR day.driver_id = ${filters.driverId})` : sql.empty}
      ${
        pattern
          ? sql`AND (EXISTS (SELECT 1 FROM truck_unit_number s WHERE s.truck_id = t.id
                   AND (s.unit_key = normalize_unit_key(${filters.q}) OR s.unit_number ILIKE ${pattern}))
              OR t.plate ILIKE ${pattern} OR t.make ILIKE ${pattern} OR t.model ILIKE ${pattern} OR t.vin ILIKE ${pattern}
              OR b.display_name ILIKE ${pattern} OR cur.payee_name ILIKE ${pattern} OR day.driver_name ILIKE ${pattern})`
          : sql.empty
      }
    ORDER BY t.ownership, b.display_name NULLS FIRST,
      length(normalize_unit_key(coalesce(nums.unit_number, ''))), normalize_unit_key(coalesce(nums.unit_number, ''))`);
}

export interface TruckDetail {
  id: string;
  ownership: "own" | "brokered";
  broker_id: string | null;
  broker_name: string | null;
  plate: string | null;
  vin: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
  notes: string | null;
  status: "active" | "archived";
  archived_at: string | null;
  archived_reason: string | null;
  revision: number;
  created_at: string;
  unit_number: string | null;
}

export interface UnitNumberRow {
  id: string;
  unit_number: string;
  valid_from: string;
  valid_to: string | null;
  reason: string | null;
  created_by_name: string | null;
}

export interface AssignmentRow {
  id: string;
  assignment_type: "drivered" | "brokered";
  driver_id: string | null;
  broker_id: string | null;
  payee_name: string;
  starts_at: string;
  ends_at: string | null;
  notes: string | null;
  end_reason: string | null;
  created_by_name: string | null;
  approved_tickets: number;
}

export async function getTruck(ctx: Ctx, id: string, tx: Db = db()): Promise<TruckDetail> {
  if (!isUuid(id)) throw notFound("Truck");
  const today = todayIn(ctx.timezone);
  const row = await tx.maybeOne<TruckDetail>(sql`
    SELECT t.id, t.ownership, t.broker_id, b.display_name AS broker_name, t.plate, t.vin, t.make, t.model, t.year,
           t.notes, t.status, t.archived_at, t.archived_reason, t.revision, t.created_at,
           (SELECT unit_number FROM truck_unit_number n WHERE n.truck_id = t.id
             ORDER BY (daterange(valid_from, valid_to) @> ${today}::date) DESC, valid_from DESC LIMIT 1) AS unit_number
    FROM truck t LEFT JOIN broker b ON b.id = t.broker_id
    WHERE t.id = ${id} AND t.company_id = ${ctx.companyId}`);
  if (!row) throw notFound("Truck");
  return row;
}

export async function listUnitNumbers(ctx: Ctx, truckId: string, tx: Db = db()) {
  return tx.many<UnitNumberRow>(sql`
    SELECT n.id, n.unit_number, n.valid_from, n.valid_to, n.reason, u.name AS created_by_name
    FROM truck_unit_number n LEFT JOIN auth_user u ON u.id = n.created_by
    WHERE n.company_id = ${ctx.companyId} AND n.truck_id = ${truckId}
    ORDER BY n.valid_from DESC`);
}

export async function listAssignments(ctx: Ctx, truckId: string, tx: Db = db()) {
  return tx.many<AssignmentRow>(sql`
    SELECT a.id, a.assignment_type, a.driver_id, a.broker_id, coalesce(d.display_name, b.display_name) AS payee_name,
           lower(a.valid_during) AS starts_at, upper(a.valid_during) AS ends_at, a.notes, a.end_reason,
           u.name AS created_by_name,
           (SELECT count(*)::int FROM workslip_approval ap WHERE ap.assignment_id = a.id AND ap.superseded_at IS NULL) AS approved_tickets
    FROM truck_assignment a
    LEFT JOIN driver d ON d.id = a.driver_id LEFT JOIN broker b ON b.id = a.broker_id
    LEFT JOIN auth_user u ON u.id = a.created_by
    WHERE a.company_id = ${ctx.companyId} AND a.truck_id = ${truckId}
    ORDER BY lower(a.valid_during) DESC`);
}

// ---------------------------------------------------------------------------
// Create, edit, renumber, archive, reactivate
// ---------------------------------------------------------------------------
const vehicleFields = {
  plate: optText(20),
  vin: optText(40),
  make: optText(60),
  model: optText(60),
  year: optInt(1950, 2100),
  notes: optText(2000),
};

const createTruckSchema = z.object({
  ownership: enumField(["own", "brokered"] as const, "Choose My trucks or Brokered."),
  broker_id: optUuid,
  unit_number: reqText("Enter the unit number.", 20),
  in_service_from: reqDate("Enter the date the truck starts working for you."),
  driver_id: optUuid,
  ...vehicleFields,
});

export type CreateTruckInput = Partial<z.input<typeof createTruckSchema>>;

async function insertTruck(tx: Db, ctx: Ctx, data: z.output<typeof createTruckSchema>): Promise<string> {
  if (data.ownership === "brokered" && !data.broker_id) {
    throw validation("Choose the broker that owns this truck.", {
      broker_id: "Choose the broker that owns this truck.",
    });
  }
  if (data.ownership === "brokered" && data.driver_id) {
    throw validation("A brokered truck's work belongs to its broker. Leave the driver empty.", {
      driver_id: "A brokered truck's work belongs to its broker. Leave the driver empty.",
    });
  }
  const brokerId = data.ownership === "brokered" ? data.broker_id : null;
  if (brokerId) {
    const b = await tx.maybeOne<{ status: string }>(
      sql`SELECT status FROM broker WHERE id = ${brokerId} AND company_id = ${ctx.companyId}`,
    );
    if (!b)
      throw validation("Choose a broker from your directory.", {
        broker_id: "Choose a broker from your directory.",
      });
  }
  if (data.driver_id) {
    const d = await tx.maybeOne<{ status: string }>(
      sql`SELECT status FROM driver WHERE id = ${data.driver_id} AND company_id = ${ctx.companyId}`,
    );
    if (!d || d.status !== "active")
      throw validation("Choose an active driver.", { driver_id: "Choose an active driver." });
  }
  const truck = await tx.one<{ id: string; fleet_scope: string }>(sql`
    INSERT INTO truck (company_id, ownership, broker_id, plate, vin, make, model, year, notes, created_by)
    VALUES (${ctx.companyId}, ${data.ownership}, ${brokerId}, ${data.plate}, ${data.vin}, ${data.make}, ${data.model},
            ${data.year}, ${data.notes}, ${ctx.userId})
    RETURNING id, fleet_scope`);
  await tx.exec(sql`
    INSERT INTO truck_unit_number (company_id, truck_id, fleet_scope, unit_number, valid_from, reason, created_by)
    VALUES (${ctx.companyId}, ${truck.id}, ${truck.fleet_scope}, ${data.unit_number}, ${data.in_service_from}, 'Added', ${ctx.userId})`);
  const start = zonedToInstant(data.in_service_from, "00:00", ctx.timezone).toISOString();
  if (data.ownership === "brokered") {
    await tx.exec(sql`
      INSERT INTO truck_assignment (company_id, truck_id, assignment_type, broker_id, valid_during, created_by)
      VALUES (${ctx.companyId}, ${truck.id}, 'brokered', ${brokerId}, tstzrange(${start}::timestamptz, NULL, '[)'), ${ctx.userId})`);
  } else if (data.driver_id) {
    await tx.exec(sql`
      INSERT INTO truck_assignment (company_id, truck_id, assignment_type, driver_id, valid_during, created_by)
      VALUES (${ctx.companyId}, ${truck.id}, 'drivered', ${data.driver_id}, tstzrange(${start}::timestamptz, NULL, '[)'), ${ctx.userId})`);
  }
  await audit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    operation: "truck.create",
    entityType: "truck",
    entityId: truck.id,
    revision: 1,
    details: { ...data },
  });
  return truck.id;
}

export async function createTruck(
  ctx: Ctx,
  input: Record<string, unknown>,
  requestKey?: string | null,
  txIn?: Db,
) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(createTruckSchema, input);
  const run = (tx: Db) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "truck.create", requestKey, body: data, actor: ctx.userId },
      async () => ({
        id: await insertTruck(tx, ctx, data),
      }),
    );
  return txIn ? run(txIn) : withTx(run);
}

/** Used by the CSV import, which validates rows itself. */
export async function createTruckInTx(tx: Db, ctx: Ctx, input: Record<string, unknown>): Promise<string> {
  requirePermission(ctx, "fleet.manage");
  return insertTruck(tx, ctx, parseInput(createTruckSchema, input));
}

export async function updateTruck(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(z.object({ ...vehicleFields, revision: revisionField }), input);
  const { revision, ...fields } = data;
  return withTx((tx) => updateWithRevision(tx, ctx, "truck", id, revision, fields, "truck.update"));
}

async function openUnitNumber(tx: Db, truckId: string) {
  return tx.maybeOne<{ id: string; unit_number: string; valid_from: string; fleet_scope: string }>(sql`
    SELECT id, unit_number, valid_from, fleet_scope FROM truck_unit_number
    WHERE truck_id = ${truckId} AND valid_to IS NULL`);
}

/** Changes the unit number from a date. Earlier tickets keep the number recorded on them. */
export async function renumberTruck(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(
    z.object({
      unit_number: reqText("Enter the new unit number.", 20),
      effective_from: reqDate("Enter the date the new number starts."),
      reason: optText(300),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const truck = await lockRow<{ revision: number; status: string; fleet_scope: string }>(
      tx,
      "truck",
      ctx,
      id,
    );
    if (truck.revision !== data.revision)
      throw conflict("Someone else changed this truck. Reload and try again.");
    if (truck.status !== "active") throw validation("Reactivate the truck before giving it a new number.");
    const current = await openUnitNumber(tx, id);
    if (current && current.valid_from >= data.effective_from) {
      throw validation("The new number must start after the current number started.", {
        effective_from: `The current number ${current.unit_number} started on ${current.valid_from}. Choose a later date.`,
      });
    }
    if (current) {
      await tx.exec(
        sql`UPDATE truck_unit_number SET valid_to = ${data.effective_from} WHERE id = ${current.id}`,
      );
    }
    await tx.exec(sql`
      INSERT INTO truck_unit_number (company_id, truck_id, fleet_scope, unit_number, valid_from, reason, created_by)
      VALUES (${ctx.companyId}, ${id}, ${truck.fleet_scope}, ${data.unit_number}, ${data.effective_from},
              ${data.reason ?? "Renumbered"}, ${ctx.userId})`);
    await tx.exec(sql`UPDATE truck SET revision = revision + 1, updated_at = now() WHERE id = ${id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "truck.renumber",
      entityType: "truck",
      entityId: id,
      revision: truck.revision + 1,
      reason: data.reason,
      details: {
        from: current?.unit_number ?? null,
        to: data.unit_number,
        effective_from: data.effective_from,
      },
    });
  });
}

/**
 * Approved brokered work after an instant that would lose its broker assignment. A company
 * truck's default driver can change at any time: each approved ticket keeps the driver it names.
 */
async function approvedWorkAfter(tx: Db, assignmentId: string, instantIso: string, timezone: string) {
  return tx.many<{ number: string; service_date: string }>(sql`
    SELECT w.number, ap.service_date FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id
    JOIN workslip_revision r ON r.id = ap.revision_id
    WHERE ap.assignment_id = ${assignmentId} AND ap.superseded_at IS NULL AND ap.assignment_type = 'brokered'
      AND ((ap.service_date + coalesce(r.start_time, time '00:00')) AT TIME ZONE ${timezone}) >= ${instantIso}::timestamptz
    ORDER BY ap.service_date LIMIT 5`);
}

/**
 * Archives a truck after its last working day. Unit number and assignment end the next day;
 * the truck ID, its tickets and history are kept and stay searchable. Never deleted.
 */
export async function archiveTruck(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(
    z.object({
      last_day: reqDate("Enter the truck's last working day."),
      reason: optText(300),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const truck = await lockRow<{ revision: number; status: string }>(tx, "truck", ctx, id);
    if (truck.revision !== data.revision)
      throw conflict("Someone else changed this truck. Reload and try again.");
    if (truck.status === "archived") throw validation("This truck is already archived.");
    const later = await tx.many<{ number: string; service_date: string }>(sql`
      SELECT w.number, r.service_date FROM workslip w
      JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
      WHERE w.company_id = ${ctx.companyId} AND r.truck_id = ${id} AND w.status <> 'rejected'
        AND r.service_date > ${data.last_day} ORDER BY r.service_date LIMIT 5`);
    if (later.length > 0) {
      throw validation(
        `Workslips after ${data.last_day} use this truck (${later.map((l) => l.number).join(", ")}). Choose a later last day.`,
        { last_day: "There is work recorded after this date." },
      );
    }
    const endDate = addDays(data.last_day, 1);
    const endInstant = zonedToInstant(endDate, "00:00", ctx.timezone).toISOString();
    const current = await openUnitNumber(tx, id);
    if (current) {
      if (current.valid_from >= endDate) {
        throw validation("The last day must be on or after the current unit number started.", {
          last_day: `The current number started on ${current.valid_from}.`,
        });
      }
      await tx.exec(sql`UPDATE truck_unit_number SET valid_to = ${endDate} WHERE id = ${current.id}`);
    }
    await tx.exec(sql`
      UPDATE truck_assignment SET valid_during = tstzrange(lower(valid_during), ${endInstant}::timestamptz, '[)'),
             ended_by = ${ctx.userId}, ended_at = now(), end_reason = 'Truck archived'
      WHERE truck_id = ${id} AND lower(valid_during) < ${endInstant}::timestamptz
        AND (upper(valid_during) IS NULL OR upper(valid_during) > ${endInstant}::timestamptz)`);
    const future = await tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM truck_assignment WHERE truck_id = ${id} AND lower(valid_during) >= ${endInstant}::timestamptz`);
    if (future.n > 0) throw validation("Remove future assignments before archiving this truck.");
    await tx.exec(sql`
      UPDATE truck SET status = 'archived', archived_at = now(), archived_reason = ${data.reason},
             revision = revision + 1, updated_at = now() WHERE id = ${id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "truck.archive",
      entityType: "truck",
      entityId: id,
      revision: truck.revision + 1,
      reason: data.reason,
      details: { last_day: data.last_day },
    });
  });
}

export async function reactivateTruck(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(
    z.object({
      unit_number: reqText("Enter the unit number.", 20),
      from_date: reqDate("Enter the date the truck returns to service."),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const truck = await lockRow<{ revision: number; status: string; fleet_scope: string }>(
      tx,
      "truck",
      ctx,
      id,
    );
    if (truck.revision !== data.revision)
      throw conflict("Someone else changed this truck. Reload and try again.");
    if (truck.status !== "archived") throw validation("This truck is already active.");
    const last = await tx.maybeOne<{ valid_to: string | null }>(sql`
      SELECT valid_to FROM truck_unit_number WHERE truck_id = ${id} ORDER BY valid_from DESC LIMIT 1`);
    if (last?.valid_to && data.from_date < last.valid_to) {
      throw validation("The return date must be after the truck was archived.", {
        from_date: `Choose ${last.valid_to} or later.`,
      });
    }
    await tx.exec(sql`
      INSERT INTO truck_unit_number (company_id, truck_id, fleet_scope, unit_number, valid_from, reason, created_by)
      VALUES (${ctx.companyId}, ${id}, ${truck.fleet_scope}, ${data.unit_number}, ${data.from_date}, 'Reactivated', ${ctx.userId})`);
    const t = await tx.one<{ ownership: string; broker_id: string | null }>(
      sql`SELECT ownership, broker_id FROM truck WHERE id = ${id}`,
    );
    if (t.ownership === "brokered") {
      const start = zonedToInstant(data.from_date, "00:00", ctx.timezone).toISOString();
      await tx.exec(sql`
        INSERT INTO truck_assignment (company_id, truck_id, assignment_type, broker_id, valid_during, created_by)
        VALUES (${ctx.companyId}, ${id}, 'brokered', ${t.broker_id}, tstzrange(${start}::timestamptz, NULL, '[)'), ${ctx.userId})`);
    }
    await tx.exec(sql`
      UPDATE truck SET status = 'active', archived_at = NULL, archived_reason = NULL, revision = revision + 1,
             updated_at = now() WHERE id = ${id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "truck.reactivate",
      entityType: "truck",
      entityId: id,
      revision: truck.revision + 1,
      details: { unit_number: data.unit_number, from_date: data.from_date },
    });
  });
}

// ---------------------------------------------------------------------------
// Assignments (who the truck's work belongs to, over time)
// ---------------------------------------------------------------------------
const assignmentSchema = z.object({
  driver_id: optUuid,
  start_date: reqDate("Enter the start date."),
  start_time: optTime,
  end_date: optDate,
  end_time: optTime,
  notes: optText(500),
});

/**
 * Adds an assignment. If an open-ended assignment started earlier, it ends when the new one
 * starts (e.g. a driver change, or a mid-day swap with a start time). Approved tickets keep the
 * payee recorded on them; an assignment cannot be cut short before approved work it covers.
 */
export async function addAssignment(
  ctx: Ctx,
  truckId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(assignmentSchema, input);
  return withTx(async (tx) => {
    const truck = await lockRow<{
      ownership: string;
      broker_id: string | null;
      status: string;
      revision: number;
    }>(tx, "truck", ctx, truckId);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "assignment.add",
        requestKey,
        body: { truckId, ...data },
        actor: ctx.userId,
      },
      async () => {
        if (truck.status !== "active") throw validation("Reactivate the truck before assigning it.");
        if (truck.ownership === "own" && !data.driver_id) {
          throw validation("Choose the driver.", { driver_id: "Choose the driver." });
        }
        if (truck.ownership === "brokered" && data.driver_id) {
          throw validation("A brokered truck's work belongs to its broker. Leave the driver empty.", {
            driver_id: "A brokered truck's work belongs only to its broker.",
          });
        }
        if (data.driver_id) {
          const d = await tx.maybeOne<{ status: string }>(
            sql`SELECT status FROM driver WHERE id = ${data.driver_id} AND company_id = ${ctx.companyId}`,
          );
          if (!d || d.status !== "active")
            throw validation("Choose an active driver.", { driver_id: "Choose an active driver." });
        }
        if (data.end_time && !data.end_date) {
          throw validation("Enter the end date for the end time.", { end_date: "Enter the end date." });
        }
        const start = zonedToInstant(data.start_date, data.start_time ?? "00:00", ctx.timezone).toISOString();
        const end = data.end_date
          ? zonedToInstant(data.end_date, data.end_time ?? "00:00", ctx.timezone).toISOString()
          : null;
        if (end && end <= start)
          throw validation("The end must be after the start.", {
            end_date: "The end must be after the start.",
          });

        // Driver change: close the open-ended assignment that started before this one.
        const open = await tx.maybeOne<{ id: string; starts_at: Date }>(sql`
          SELECT id, lower(valid_during) AS starts_at FROM truck_assignment
          WHERE truck_id = ${truckId} AND upper(valid_during) IS NULL AND lower(valid_during) < ${start}::timestamptz
          FOR UPDATE`);
        if (open) {
          const affected = await approvedWorkAfter(tx, open.id, start, ctx.timezone);
          if (affected.length > 0) {
            throw validation(
              `Approved tickets after this start belong to the current assignment (${affected.map((a) => a.number).join(", ")}). Reopen them or choose a later start.`,
              { start_date: "Approved work exists after this start." },
            );
          }
          await tx.exec(sql`
            UPDATE truck_assignment SET valid_during = tstzrange(lower(valid_during), ${start}::timestamptz, '[)'),
              ended_by = ${ctx.userId}, ended_at = now(), end_reason = 'Replaced by a new assignment'
            WHERE id = ${open.id}`);
        }
        const fk = sql.raw(truck.ownership === "own" ? "driver_id" : "broker_id");
        const payee = truck.ownership === "own" ? data.driver_id : truck.broker_id;
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO truck_assignment (company_id, truck_id, assignment_type, ${fk}, valid_during, notes, created_by)
          VALUES (${ctx.companyId}, ${truckId}, ${truck.ownership === "own" ? "drivered" : "brokered"}, ${payee},
                  tstzrange(${start}::timestamptz, ${end}::timestamptz, '[)'), ${data.notes}, ${ctx.userId})
          RETURNING id`);
        await tx.exec(
          sql`UPDATE truck SET revision = revision + 1, updated_at = now() WHERE id = ${truckId}`,
        );
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "assignment.add",
          entityType: "truck",
          entityId: truckId,
          details: {
            assignment_id: row.id,
            driver_id: data.driver_id,
            start,
            end,
            closed_previous: open?.id ?? null,
          },
        });
        return { id: row.id };
      },
    );
  });
}

export async function endAssignment(ctx: Ctx, assignmentId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "fleet.manage");
  const data = parseInput(
    z.object({
      end_date: reqDate("Enter the end date."),
      end_time: optTime,
      reason: optText(300),
    }),
    input,
  );
  if (!isUuid(assignmentId)) throw notFound("Assignment");
  return withTx(async (tx) => {
    const a = await tx.maybeOne<{ id: string; truck_id: string; starts_at: Date; ends_at: Date | null }>(sql`
      SELECT id, truck_id, lower(valid_during) AS starts_at, upper(valid_during) AS ends_at FROM truck_assignment
      WHERE id = ${assignmentId} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!a) throw notFound("Assignment");
    const end = zonedToInstant(data.end_date, data.end_time ?? "00:00", ctx.timezone);
    if (end <= a.starts_at)
      throw validation("The end must be after the assignment started.", {
        end_date: "The end must be after the start.",
      });
    if (a.ends_at && end >= a.ends_at)
      throw validation("This assignment already ends earlier.", { end_date: "Choose an earlier end." });
    const affected = await approvedWorkAfter(tx, a.id, end.toISOString(), ctx.timezone);
    if (affected.length > 0) {
      throw validation(
        `Approved tickets after this end belong to this assignment (${affected.map((x) => x.number).join(", ")}). Reopen them or choose a later end.`,
        { end_date: "Approved work exists after this end." },
      );
    }
    await tx.exec(sql`
      UPDATE truck_assignment SET valid_during = tstzrange(lower(valid_during), ${end.toISOString()}::timestamptz, '[)'),
        ended_by = ${ctx.userId}, ended_at = now(), end_reason = ${data.reason}
      WHERE id = ${a.id}`);
    await tx.exec(sql`UPDATE truck SET revision = revision + 1, updated_at = now() WHERE id = ${a.truck_id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "assignment.end",
      entityType: "truck",
      entityId: a.truck_id,
      reason: data.reason,
      details: { assignment_id: a.id, end: end.toISOString() },
    });
  });
}

// ---------------------------------------------------------------------------
// Drivers by day (company trucks). Any active driver can be put on a company truck for a day;
// tickets that day suggest that driver instead of the truck's default. Each ticket can still name
// someone else. Removing or replacing one is recorded, never deleted.
// ---------------------------------------------------------------------------
export interface DayDriverRow {
  id: string;
  work_date: string;
  driver_id: string;
  driver_name: string;
  note: string | null;
  created_by_name: string | null;
  created_at: string;
}

/** Office staff who enter tickets, and fleet managers, can set the driver for a day. */
export function canSetDayDrivers(ctx: Ctx): boolean {
  return can(ctx, "fleet.manage") || can(ctx, "workslip.enter");
}

export const MAX_DAY_DRIVER_DAYS = 31;

export async function listDayDrivers(
  ctx: Ctx,
  truckId: string,
  opts: { from?: string } = {},
  tx: Db = db(),
): Promise<DayDriverRow[]> {
  const from = opts.from ?? addDays(todayIn(ctx.timezone), -30);
  return tx.many<DayDriverRow>(sql`
    SELECT x.id, x.work_date, x.driver_id, d.display_name AS driver_name, x.note, u.name AS created_by_name, x.created_at
    FROM truck_day_driver x JOIN driver d ON d.id = x.driver_id LEFT JOIN auth_user u ON u.id = x.created_by
    WHERE x.company_id = ${ctx.companyId} AND x.truck_id = ${truckId} AND x.removed_at IS NULL
      AND x.work_date >= ${from}::date
    ORDER BY x.work_date`);
}

const dayDriverSchema = z.object({
  driver_id: reqUuid("Choose the driver."),
  from_date: reqDate("Enter the day."),
  to_date: optDate,
  note: optText(300),
});

/** Puts one driver on a company truck for a day or a run of days (up to 31). */
export async function setDayDrivers(
  ctx: Ctx,
  truckId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  if (!canSetDayDrivers(ctx)) throw forbidden("You cannot change who drives a truck.");
  const data = parseInput(dayDriverSchema, input);
  const to = data.to_date ?? data.from_date;
  if (compareDates(to, data.from_date) < 0) {
    throw validation("The last day must be on or after the first day.", { to_date: "Choose a later day." });
  }
  const days: string[] = [];
  for (let d = data.from_date; compareDates(d, to) <= 0; d = addDays(d, 1)) days.push(d);
  if (days.length > MAX_DAY_DRIVER_DAYS) {
    throw validation(`Set at most ${MAX_DAY_DRIVER_DAYS} days at a time.`, {
      to_date: `At most ${MAX_DAY_DRIVER_DAYS} days.`,
    });
  }
  return withTx(async (tx) => {
    const truck = await lockRow<{ ownership: string; status: string; revision: number }>(
      tx,
      "truck",
      ctx,
      truckId,
    );
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "truck.day_driver.set",
        requestKey,
        body: { truckId, ...data },
        actor: ctx.userId,
      },
      async () => {
        if (truck.ownership !== "own") {
          throw validation(
            "A brokered truck's work belongs to its broker. Drivers are set only on company trucks.",
          );
        }
        const driver = await tx.maybeOne<{ display_name: string; status: string }>(sql`
          SELECT display_name, status FROM driver WHERE id = ${data.driver_id} AND company_id = ${ctx.companyId}`);
        if (!driver || driver.status !== "active") {
          throw validation("Choose an active driver.", { driver_id: "Choose an active driver." });
        }
        const inService = await tx.many<{ d: string }>(sql`
          SELECT g.d::date::text AS d FROM generate_series(${data.from_date}::date, ${to}::date, interval '1 day') g(d)
          WHERE EXISTS (SELECT 1 FROM truck_unit_number n WHERE n.truck_id = ${truckId}
                          AND daterange(n.valid_from, n.valid_to) @> g.d::date)`);
        const ok = new Set(inService.map((r) => r.d));
        const out = days.filter((d) => !ok.has(d));
        if (out.length) {
          throw validation(
            `The truck was not in service on ${out.slice(0, 3).map(formatDate).join(", ")}${out.length > 3 ? " and other days" : ""}.`,
            { from_date: "Choose days the truck was in service." },
          );
        }
        let added = 0;
        let replaced = 0;
        let unchanged = 0;
        for (const day of days) {
          const existing = await tx.maybeOne<{ id: string; driver_id: string }>(sql`
            SELECT id, driver_id FROM truck_day_driver
            WHERE truck_id = ${truckId} AND work_date = ${day}::date AND removed_at IS NULL FOR UPDATE`);
          if (existing?.driver_id === data.driver_id) {
            unchanged++;
            continue;
          }
          if (existing) {
            await tx.exec(sql`
              UPDATE truck_day_driver SET removed_by = ${ctx.userId}, removed_at = now(),
                remove_reason = ${`Replaced by ${driver.display_name}`}
              WHERE id = ${existing.id}`);
            replaced++;
          }
          await tx.exec(sql`
            INSERT INTO truck_day_driver (company_id, truck_id, work_date, driver_id, note, created_by)
            VALUES (${ctx.companyId}, ${truckId}, ${day}::date, ${data.driver_id}, ${data.note}, ${ctx.userId})`);
          added++;
        }
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "truck.day_driver.set",
          entityType: "truck",
          entityId: truckId,
          details: { driver_id: data.driver_id, from: data.from_date, to, added, replaced, unchanged },
        });
        return { added, replaced, unchanged, driverName: driver.display_name, days: days.length };
      },
    );
  });
}

export async function removeDayDriver(ctx: Ctx, id: string, input: Record<string, unknown>) {
  if (!canSetDayDrivers(ctx)) throw forbidden("You cannot change who drives a truck.");
  const data = parseInput(z.object({ reason: optText(300) }), input);
  if (!isUuid(id)) throw notFound("Driver for the day");
  return withTx(async (tx) => {
    const row = await tx.maybeOne<{
      truck_id: string;
      work_date: string;
      removed_at: Date | null;
      driver_name: string;
    }>(sql`
      SELECT x.truck_id, x.work_date, x.removed_at, d.display_name AS driver_name
      FROM truck_day_driver x JOIN driver d ON d.id = x.driver_id
      WHERE x.id = ${id} AND x.company_id = ${ctx.companyId} FOR UPDATE OF x`);
    if (!row) throw notFound("Driver for the day");
    if (row.removed_at) throw conflict("This driver was already removed from that day. Reload the page.");
    await tx.exec(sql`
      UPDATE truck_day_driver SET removed_by = ${ctx.userId}, removed_at = now(), remove_reason = ${data.reason}
      WHERE id = ${id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "truck.day_driver.remove",
      entityType: "truck",
      entityId: row.truck_id,
      reason: data.reason,
      details: { day_driver_id: id, work_date: row.work_date },
    });
    return { truckId: row.truck_id, driverName: row.driver_name, workDate: row.work_date };
  });
}

export interface TruckDocumentRow {
  attachment_id: string;
  file_id: string;
  original_name: string;
  content_type: string;
  size_bytes: string;
  attached_at: string;
  attached_by_name: string;
  workslip_id: string;
  workslip_number: string;
  workslip_status: string;
  service_date: string | null;
  ticket_number: string | null;
}

/** Evidence attached to this truck's workslips (current version of each ticket). */
export async function listTruckDocuments(
  ctx: Ctx,
  truckId: string,
  tx: Db = db(),
): Promise<TruckDocumentRow[]> {
  if (!isUuid(truckId)) return [];
  return tx.many<TruckDocumentRow>(sql`
    SELECT a.id AS attachment_id, f.id AS file_id, f.original_name, f.content_type, f.size_bytes::text, a.attached_at,
           u.name AS attached_by_name, w.id AS workslip_id, w.number AS workslip_number, w.status AS workslip_status,
           r.service_date, r.ticket_number
    FROM workslip_attachment a
    JOIN stored_file f ON f.id = a.file_id
    JOIN workslip w ON w.id = a.workslip_id
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    JOIN auth_user u ON u.id = a.attached_by
    WHERE a.company_id = ${ctx.companyId} AND a.removed_at IS NULL AND r.truck_id = ${truckId}
    ORDER BY r.service_date DESC NULLS LAST, a.attached_at DESC`);
}

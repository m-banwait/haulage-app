import { addDays, instantToZoned, zonedToInstant } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import type { Ctx } from "@/server/context";
import { isUuid } from "./common";

/**
 * FL03 · One authorised truck lookup for manual entry and office review.
 * Resolves fleet (own or a specific broker), unit number alias and service date before
 * suggesting a truck, then resolves the single driver or broker from the dated assignment.
 * Ambiguous results always need an office decision — nothing is picked automatically.
 */

export type FleetScope = "own" | `broker:${string}`;

export interface TruckCandidate {
  truck_id: string;
  ownership: "own" | "brokered";
  broker_id: string | null;
  broker_name: string | null;
  unit_number: string;
  status: "active" | "archived";
}

export function parseFleetScope(value: string | null | undefined): FleetScope | null {
  if (value === "own") return "own";
  if (value && value.startsWith("broker:") && isUuid(value.slice(7))) return value as FleetScope;
  return null;
}

/** Trucks whose unit number (current or historical alias) was valid on the service date. */
export async function findTrucksByUnit(
  ctx: Ctx,
  q: { fleet: FleetScope | "any"; unit: string; date: string },
  tx: Db = db(),
): Promise<TruckCandidate[]> {
  const scope = q.fleet === "any" ? null : q.fleet === "own" ? "own" : q.fleet.slice(7);
  return tx.many<TruckCandidate>(sql`
    SELECT t.id AS truck_id, t.ownership, t.broker_id, b.display_name AS broker_name, n.unit_number, t.status
    FROM truck_unit_number n
    JOIN truck t ON t.id = n.truck_id
    LEFT JOIN broker b ON b.id = t.broker_id
    WHERE n.company_id = ${ctx.companyId}
      AND n.unit_key = normalize_unit_key(${q.unit})
      AND daterange(n.valid_from, n.valid_to) @> ${q.date}::date
      ${scope ? sql`AND n.fleet_scope = ${scope}` : sql.empty}
    ORDER BY t.ownership, b.display_name NULLS FIRST`);
}

/** Every truck with a unit number valid on the date, for the entry form's pickers. */
export async function listTruckOptions(ctx: Ctx, date: string, tx: Db = db()) {
  return tx.many<TruckCandidate & { fleet_scope: string }>(sql`
    SELECT t.id AS truck_id, t.ownership, t.broker_id, b.display_name AS broker_name, n.unit_number, t.status, n.fleet_scope
    FROM truck_unit_number n
    JOIN truck t ON t.id = n.truck_id
    LEFT JOIN broker b ON b.id = t.broker_id
    WHERE n.company_id = ${ctx.companyId} AND daterange(n.valid_from, n.valid_to) @> ${date}::date
    ORDER BY t.ownership, b.display_name NULLS FIRST,
      length(n.unit_key), n.unit_key`);
}

export interface AssignmentOption {
  assignment_id: string;
  assignment_type: "drivered" | "brokered";
  driver_id: string | null;
  broker_id: string | null;
  payee_name: string;
  starts_at: Date;
  ends_at: Date | null;
  label: string;
}

export type AssignmentResolution =
  | { status: "resolved"; option: AssignmentOption; via: "only" | "time" | "chosen" }
  | { status: "none"; message: string }
  | { status: "ambiguous"; options: AssignmentOption[]; message: string };

function shiftLabel(o: Omit<AssignmentOption, "label">, date: string, tz: string): string {
  const s = instantToZoned(o.starts_at, tz);
  const e = o.ends_at ? instantToZoned(o.ends_at, tz) : null;
  const from = s.date === date ? `from ${s.time}` : `from ${s.date}`;
  const to = e ? (e.date === date ? ` until ${e.time}` : ` until ${e.date}`) : "";
  return `${o.payee_name} (${from}${to})`;
}

/**
 * The truck's assignment for a service date. With a start time, the assignment covering that
 * moment is used. Without one, a single assignment that day is used; two or more (a driver change
 * during the day) is ambiguous and needs the reviewer to enter the time or choose the shift.
 */
export async function resolveAssignment(
  tx: Db,
  ctx: Pick<Ctx, "companyId" | "timezone">,
  q: { truckId: string; serviceDate: string; startTime?: string | null; chosenAssignmentId?: string | null },
): Promise<AssignmentResolution> {
  const dayStart = zonedToInstant(q.serviceDate, "00:00", ctx.timezone).toISOString();
  const dayEnd = zonedToInstant(addDays(q.serviceDate, 1), "00:00", ctx.timezone).toISOString();
  const rows = await tx.many<Omit<AssignmentOption, "label">>(sql`
    SELECT a.id AS assignment_id, a.assignment_type, a.driver_id, a.broker_id,
           coalesce(d.display_name, b.display_name) AS payee_name,
           lower(a.valid_during) AS starts_at, upper(a.valid_during) AS ends_at
    FROM truck_assignment a
    LEFT JOIN driver d ON d.id = a.driver_id LEFT JOIN broker b ON b.id = a.broker_id
    WHERE a.company_id = ${ctx.companyId} AND a.truck_id = ${q.truckId}
      AND a.valid_during && tstzrange(${dayStart}::timestamptz, ${dayEnd}::timestamptz, '[)')
    ORDER BY lower(a.valid_during)`);
  const options: AssignmentOption[] = rows.map((r) => ({
    ...r,
    label: shiftLabel(r, q.serviceDate, ctx.timezone),
  }));

  if (q.chosenAssignmentId) {
    const chosen = options.find((o) => o.assignment_id === q.chosenAssignmentId);
    if (chosen) return { status: "resolved", option: chosen, via: "chosen" };
  }
  if (q.startTime) {
    const at = zonedToInstant(q.serviceDate, q.startTime, ctx.timezone);
    const covering = options.filter((o) => o.starts_at <= at && (!o.ends_at || o.ends_at > at));
    if (covering.length === 1) return { status: "resolved", option: covering[0]!, via: "time" };
    if (covering.length === 0) {
      return {
        status: "none",
        message: `No driver or broker is assigned to this truck at ${q.startTime} on ${q.serviceDate}. Add the assignment in Fleet first.`,
      };
    }
  }
  if (options.length === 0) {
    return {
      status: "none",
      message: `No driver or broker is assigned to this truck on ${q.serviceDate}. Add the assignment in Fleet first.`,
    };
  }
  if (options.length === 1) return { status: "resolved", option: options[0]!, via: "only" };
  return {
    status: "ambiguous",
    options,
    message: `${options.length} assignments cover this truck on ${q.serviceDate}. Enter the start time or choose the shift.`,
  };
}

// ---------------------------------------------------------------------------------- Drivers

export type DriverSource = "default" | "day" | "ticket";

export const DRIVER_SOURCE_LABEL: Record<DriverSource, string> = {
  default: "Truck's default driver",
  day: "Driver for the day",
  ticket: "Chosen on this ticket",
};

export interface DriverSuggestion {
  /** The driver set on the truck for this day, if any. */
  day: { id: string; driver_id: string; name: string; note: string | null } | null;
  /** The truck's default driver(s) from its dated assignments. */
  defaults: AssignmentResolution;
  /** Who the ticket gets unless the office chooses someone else. */
  suggested: {
    driver_id: string;
    name: string;
    source: "day" | "default";
    assignment_id: string | null;
  } | null;
}

/** The driver set on a company truck for one day (not removed). */
export async function dayDriverFor(tx: Db, companyId: string, truckId: string, date: string) {
  return tx.maybeOne<{ id: string; driver_id: string; name: string; note: string | null }>(sql`
    SELECT x.id, x.driver_id, d.display_name AS name, x.note
    FROM truck_day_driver x JOIN driver d ON d.id = x.driver_id
    WHERE x.company_id = ${companyId} AND x.truck_id = ${truckId} AND x.work_date = ${date}::date
      AND x.removed_at IS NULL`);
}

/**
 * The suggested driver for a company truck's ticket: the driver set for that day, otherwise the
 * truck's default driver at that time. The office can choose any other driver on the ticket.
 */
export async function suggestDriver(
  tx: Db,
  ctx: Pick<Ctx, "companyId" | "timezone">,
  q: { truckId: string; serviceDate: string; startTime?: string | null; chosenAssignmentId?: string | null },
): Promise<DriverSuggestion> {
  const [day, defaults] = await Promise.all([
    dayDriverFor(tx, ctx.companyId, q.truckId, q.serviceDate),
    resolveAssignment(tx, ctx, q),
  ]);
  const def =
    defaults.status === "resolved" &&
    defaults.option.assignment_type === "drivered" &&
    defaults.option.driver_id
      ? defaults.option
      : null;
  const suggested = day
    ? { driver_id: day.driver_id, name: day.name, source: "day" as const, assignment_id: null }
    : def
      ? {
          driver_id: def.driver_id!,
          name: def.payee_name,
          source: "default" as const,
          assignment_id: def.assignment_id,
        }
      : null;
  return { day, defaults, suggested };
}

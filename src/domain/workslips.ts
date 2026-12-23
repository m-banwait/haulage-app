import { randomUUID } from "node:crypto";
import { z } from "zod";
import { elapsedHours } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import {
  BASIS_UNIT_KIND,
  KIND_NORMALIZED,
  hoursMismatch,
  normalizeQuantity,
  parseQuantity,
  type BillingBasis,
} from "@/lib/quantities";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { AppError, conflict, notFound, validation, type FieldErrors } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareUpload, writeStoredFile } from "@/server/storage";
import {
  checkbox,
  enumField,
  optDate,
  optInt,
  optText,
  optTime,
  optUuid,
  parseInput,
  reqText,
  revisionField,
} from "@/server/validation";
import { isUuid, likePattern } from "./common";
import { reopenBlock } from "./invoices";
import { findCustomerRateId, findPayeeRateId } from "./rates";
import {
  resolveAssignment,
  suggestDriver,
  type AssignmentResolution,
  type DriverSource,
  type DriverSuggestion,
} from "./truckLookup";

/**
 * F03 · Workslips (tickets): manual entry, save draft, submit, review queue, correction request,
 * rejection, approval and full history. Approval writes a constrained snapshot that copies the
 * truck's assignment and its single payee (driver XOR broker) for the service date.
 */

export type WorkslipStatus = "draft" | "in_review" | "needs_correction" | "rejected" | "approved";

export const STATUS_LABEL: Record<WorkslipStatus, string> = {
  draft: "Draft",
  in_review: "In review",
  needs_correction: "Needs correction",
  rejected: "Rejected",
  approved: "Approved",
};

export const SOURCE_LABEL: Record<string, string> = {
  paper_ticket: "Paper ticket",
  timesheet: "Timesheet",
  phone_or_email: "Phone or email",
  other: "Other",
};

const entrySchema = z.object({
  source: enumField(["paper_ticket", "timesheet", "phone_or_email", "other"] as const, "Choose the source."),
  ticket_issuer: optText(120),
  ticket_number: optText(60),
  internal_reference: checkbox,
  internal_reference_reason: optText(300),
  service_date: optDate,
  start_time: optTime,
  end_date: optDate,
  end_time: optTime,
  break_minutes: optInt(0, 720),
  customer_id: optUuid,
  job_id: optUuid,
  pickup_site_id: optUuid,
  pickup_location: optText(200),
  dropoff_site_id: optUuid,
  dropoff_location: optText(200),
  material_id: optUuid,
  truck_id: optUuid,
  assignment_id: optUuid,
  /** Company trucks only: who drove. Blank means the day's driver or the truck's default. */
  driver_id: optUuid,
  paper_driver_name: optText(120),
  billing_basis: z.preprocess(
    (v) => (v === "" || v === undefined ? null : v),
    z.enum(["hour", "weight", "load"], { error: "Choose hours, weight or loads." }).nullable(),
  ),
  quantity: optText(30),
  unit_id: optUuid,
  notes: optText(2000),
  change_note: optText(300),
});

export type EntryInput = Partial<z.input<typeof entrySchema>>;
type Entry = z.output<typeof entrySchema>;

/** The stored revision columns computed from an entry. */
interface RevisionValues {
  source: string;
  ticket_issuer: string | null;
  ticket_number: string | null;
  internal_reference: boolean;
  internal_reference_reason: string | null;
  service_date: string | null;
  start_time: string | null;
  end_date: string | null;
  end_time: string | null;
  break_minutes: number | null;
  customer_id: string | null;
  job_id: string | null;
  pickup_site_id: string | null;
  pickup_location: string | null;
  dropoff_site_id: string | null;
  dropoff_location: string | null;
  material_id: string | null;
  truck_id: string | null;
  unit_number: string | null;
  assignment_id: string | null;
  assignment_type: "drivered" | "brokered" | null;
  driver_id: string | null;
  driver_source: DriverSource | null;
  broker_id: string | null;
  payee_name: string | null;
  paper_driver_name: string | null;
  billing_basis: BillingBasis | null;
  quantity: string | null;
  quantity_written: string | null;
  unit_id: string | null;
  normalized_quantity: string | null;
  normalized_unit: "h" | "t" | "load" | null;
  elapsed_hours: string | null;
  hours_mismatch: boolean;
  notes: string | null;
  change_note: string | null;
}

/**
 * Validates an entry and derives truck, unit number, payee and normalised quantity.
 * Drafts may be incomplete; anything entered must be valid. A company truck's ticket names one
 * company driver: the one chosen on the ticket, otherwise the driver set for that day, otherwise
 * the truck's default. A brokered truck's ticket belongs only to its broker, from the truck's
 * dated assignment. Payees never come from free text.
 */
async function buildRevision(
  tx: Db,
  ctx: Ctx,
  e: Entry,
): Promise<{ values: RevisionValues; resolution: AssignmentResolution | null }> {
  const errors: FieldErrors = {};
  if (e.internal_reference && !e.internal_reference_reason) {
    errors.internal_reference_reason = "Explain why the paper has no ticket number.";
  }
  if (e.end_time && !e.start_time) errors.start_time = "Enter the start time too.";
  if (e.start_time && !e.end_time && e.end_date) errors.end_time = "Enter the end time.";

  // Customer and job
  if (e.job_id) {
    const job = await tx.maybeOne<{ customer_id: string }>(sql`
      SELECT customer_id FROM job WHERE id = ${e.job_id} AND company_id = ${ctx.companyId}`);
    if (!job) errors.job_id = "Choose a job from the list.";
    else if (e.customer_id && job.customer_id !== e.customer_id)
      errors.job_id = "This job belongs to a different customer.";
    else if (!e.customer_id) e.customer_id = job.customer_id;
  }
  if (e.customer_id) {
    const c = await tx.maybeOne<{ id: string }>(
      sql`SELECT id FROM customer WHERE id = ${e.customer_id} AND company_id = ${ctx.companyId}`,
    );
    if (!c) errors.customer_id = "Choose a customer from the list.";
  }

  // Quantity and unit
  let quantity: string | null = null;
  let normalized: string | null = null;
  let normalizedUnit: "h" | "t" | "load" | null = null;
  if (e.quantity) {
    const q = parseQuantity(e.quantity);
    if (!q.ok) errors.quantity = q.message;
    else quantity = q.value;
  }
  if (e.unit_id) {
    const unit = await tx.maybeOne<{ kind: "time" | "weight" | "count"; to_base: string }>(sql`
      SELECT kind, to_base FROM unit_of_measure WHERE id = ${e.unit_id} AND company_id = ${ctx.companyId}`);
    if (!unit) errors.unit_id = "Choose a unit from the list.";
    else {
      if (e.billing_basis && BASIS_UNIT_KIND[e.billing_basis] !== unit.kind) {
        errors.unit_id =
          e.billing_basis === "weight"
            ? "Choose a weight unit (tonnes, tons, kg or lb)."
            : e.billing_basis === "hour"
              ? "Choose hours for hourly work."
              : "Choose loads for load-count work.";
      } else if (quantity) {
        normalized = normalizeQuantity(quantity, unit.to_base);
        normalizedUnit = KIND_NORMALIZED[unit.kind];
      }
    }
  } else if (quantity && e.billing_basis === "weight") {
    errors.unit_id = "Choose the weight unit written on the ticket. Tonnes and tons are never guessed.";
  }

  // Timed work
  let elapsed: number | null = null;
  if (e.service_date && e.start_time && e.end_time) {
    const r = elapsedHours(
      {
        serviceDate: e.service_date,
        startTime: e.start_time,
        endDate: e.end_date,
        endTime: e.end_time,
        breakMinutes: e.break_minutes,
      },
      ctx.timezone,
    );
    if (!r.ok) errors[r.field] = r.message;
    else elapsed = r.hours;
  }
  const mismatch =
    elapsed !== null && e.billing_basis === "hour" && normalizedUnit === "h" && normalized !== null
      ? hoursMismatch(normalized, elapsed)
      : false;

  // Truck, unit number on the service date, and the single payee
  let unitNumber: string | null = null;
  let resolution: AssignmentResolution | null = null;
  let suggestion: DriverSuggestion | null = null;
  let ownership: "own" | "brokered" | null = null;
  if (e.truck_id) {
    const truck = await tx.maybeOne<{ id: string; ownership: "own" | "brokered" }>(
      sql`SELECT id, ownership FROM truck WHERE id = ${e.truck_id} AND company_id = ${ctx.companyId}`,
    );
    if (!truck) errors.truck_id = "Choose a truck from your fleet.";
    else {
      ownership = truck.ownership;
      if (e.service_date) {
        const num = await tx.maybeOne<{ unit_number: string }>(sql`
          SELECT unit_number FROM truck_unit_number
          WHERE truck_id = ${e.truck_id} AND daterange(valid_from, valid_to) @> ${e.service_date}::date`);
        if (!num) errors.truck_id = "This truck was not in service on that date.";
        else {
          unitNumber = num.unit_number;
          const q = {
            truckId: e.truck_id,
            serviceDate: e.service_date,
            startTime: e.start_time,
            chosenAssignmentId: e.assignment_id,
          };
          if (ownership === "own") suggestion = await suggestDriver(tx, ctx, q);
          else resolution = await resolveAssignment(tx, ctx, q);
        }
      }
    }
  }
  const resolved = ownership === "brokered" && resolution?.status === "resolved" ? resolution.option : null;
  let driver: { id: string; name: string; source: DriverSource; assignment_id: string | null } | null = null;
  if (ownership === "brokered" && e.driver_id) {
    errors.driver_id = "A brokered truck's work belongs only to its broker. Leave the driver empty.";
  } else if (ownership === "own" && e.driver_id) {
    const d = await tx.maybeOne<{ display_name: string }>(sql`
      SELECT display_name FROM driver WHERE id = ${e.driver_id} AND company_id = ${ctx.companyId}`);
    if (!d) errors.driver_id = "Choose a driver from the list.";
    else {
      const s = suggestion?.suggested;
      driver =
        s && s.driver_id === e.driver_id
          ? { id: e.driver_id, name: d.display_name, source: s.source, assignment_id: s.assignment_id }
          : { id: e.driver_id, name: d.display_name, source: "ticket", assignment_id: null };
    }
  } else if (ownership === "own" && suggestion?.suggested) {
    const s = suggestion.suggested;
    driver = { id: s.driver_id, name: s.name, source: s.source, assignment_id: s.assignment_id };
  }
  if (e.paper_driver_name && ownership === "own") {
    errors.paper_driver_name =
      "Only brokered tickets record a name written on the paper. A company truck's ticket names its driver.";
  }

  if (Object.keys(errors).length > 0) {
    const n = Object.keys(errors).length;
    throw validation(n === 1 ? "One field needs attention." : `${n} fields need attention.`, errors);
  }

  return {
    resolution,
    values: {
      source: e.source,
      ticket_issuer: e.ticket_issuer,
      ticket_number: e.ticket_number,
      internal_reference: e.internal_reference,
      internal_reference_reason: e.internal_reference ? e.internal_reference_reason : null,
      service_date: e.service_date,
      start_time: e.start_time,
      end_date: e.start_time ? e.end_date : null,
      end_time: e.end_time,
      break_minutes: e.start_time ? e.break_minutes : null,
      customer_id: e.customer_id,
      job_id: e.job_id,
      pickup_site_id: e.pickup_site_id,
      pickup_location: e.pickup_location,
      dropoff_site_id: e.dropoff_site_id,
      dropoff_location: e.dropoff_location,
      material_id: e.material_id,
      truck_id: e.truck_id,
      unit_number: unitNumber,
      assignment_id:
        ownership === "own" ? (driver?.assignment_id ?? null) : (resolved?.assignment_id ?? null),
      assignment_type: ownership === "own" ? "drivered" : ownership === "brokered" ? "brokered" : null,
      driver_id: ownership === "own" ? (driver?.id ?? null) : null,
      driver_source: ownership === "own" ? (driver?.source ?? null) : null,
      broker_id: ownership === "brokered" ? (resolved?.broker_id ?? null) : null,
      payee_name: ownership === "own" ? (driver?.name ?? null) : (resolved?.payee_name ?? null),
      paper_driver_name: ownership === "brokered" ? e.paper_driver_name : null,
      billing_basis: e.billing_basis,
      quantity,
      quantity_written: e.quantity,
      unit_id: e.unit_id,
      normalized_quantity: normalized,
      normalized_unit: normalizedUnit,
      elapsed_hours: elapsed === null ? null : elapsed.toFixed(2),
      hours_mismatch: mismatch,
      notes: e.notes,
      change_note: e.change_note,
    },
  };
}

async function insertRevision(
  tx: Db,
  ctx: Ctx,
  workslipId: string,
  revisionNo: number,
  v: RevisionValues,
): Promise<string> {
  const row = await tx.one<{ id: string }>(sql`
    INSERT INTO workslip_revision (
      company_id, workslip_id, revision_no, source, ticket_issuer, ticket_number, internal_reference,
      internal_reference_reason, service_date, start_time, end_date, end_time, break_minutes, customer_id, job_id,
      pickup_site_id, pickup_location, dropoff_site_id, dropoff_location, material_id, truck_id, unit_number,
      assignment_id, assignment_type, driver_id, driver_source, broker_id, payee_name, paper_driver_name, billing_basis,
      quantity, quantity_written, unit_id, normalized_quantity, normalized_unit, elapsed_hours, hours_mismatch, notes,
      change_note, created_by)
    VALUES (
      ${ctx.companyId}, ${workslipId}, ${revisionNo}, ${v.source}, ${v.ticket_issuer}, ${v.ticket_number},
      ${v.internal_reference}, ${v.internal_reference_reason}, ${v.service_date}, ${v.start_time}, ${v.end_date},
      ${v.end_time}, ${v.break_minutes}, ${v.customer_id}, ${v.job_id}, ${v.pickup_site_id}, ${v.pickup_location},
      ${v.dropoff_site_id}, ${v.dropoff_location}, ${v.material_id}, ${v.truck_id}, ${v.unit_number},
      ${v.assignment_id}, ${v.assignment_type}, ${v.driver_id}, ${v.driver_source}, ${v.broker_id}, ${v.payee_name},
      ${v.paper_driver_name}, ${v.billing_basis}, ${v.quantity}, ${v.quantity_written}, ${v.unit_id},
      ${v.normalized_quantity}, ${v.normalized_unit}, ${v.elapsed_hours}, ${v.hours_mismatch}, ${v.notes},
      ${v.change_note}, ${ctx.userId})
    RETURNING id`);
  return row.id;
}

async function logEvent(
  tx: Db,
  ctx: Ctx,
  workslipId: string,
  action: string,
  opts: { revisionNo?: number | null; reason?: string | null; details?: Record<string, unknown> } = {},
) {
  await tx.exec(sql`
    INSERT INTO workslip_event (company_id, workslip_id, revision_no, action, actor_user_id, reason, details)
    VALUES (${ctx.companyId}, ${workslipId}, ${opts.revisionNo ?? null}, ${action}, ${ctx.userId}, ${opts.reason ?? null},
            ${JSON.stringify(opts.details ?? {})}::jsonb)`);
  await audit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    operation: `workslip.${action}`,
    entityType: "workslip",
    entityId: workslipId,
    revision: opts.revisionNo ?? null,
    reason: opts.reason ?? null,
    details: opts.details,
  });
}

async function nextNumber(tx: Db, companyId: string): Promise<string> {
  const row = await tx.maybeOne<{ prefix: string; n: string; pad: number }>(sql`
    UPDATE document_sequence SET next_value = next_value + 1
    WHERE company_id = ${companyId} AND kind = 'workslip'
    RETURNING prefix, (next_value - 1)::text AS n, pad`);
  if (!row) throw new Error("Workslip numbering is not set up for this company");
  return `${row.prefix}${row.n.padStart(row.pad, "0")}`;
}

async function attachInTx(
  tx: Db,
  ctx: Ctx,
  workslipId: string,
  file: File,
): Promise<{ fileId: string; storageKey: string; sameFileOn: string[] }> {
  const prepared = await prepareUpload(ctx.companyId, file);
  const same = await tx.many<{ number: string }>(sql`
    SELECT DISTINCT w.number FROM stored_file f
    JOIN workslip_attachment a ON a.file_id = f.id AND a.removed_at IS NULL
    JOIN workslip w ON w.id = a.workslip_id
    WHERE f.company_id = ${ctx.companyId} AND f.sha256 = ${prepared.sha256} AND w.id <> ${workslipId}`);
  await tx.exec(sql`
    INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
    VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName}, ${prepared.contentType},
            ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
  await tx.exec(sql`
    INSERT INTO workslip_attachment (company_id, workslip_id, file_id, attached_by)
    VALUES (${ctx.companyId}, ${workslipId}, ${prepared.fileId}, ${ctx.userId})`);
  await writeStoredFile(prepared.storageKey, prepared.bytes);
  await logEvent(tx, ctx, workslipId, "attached", {
    details: { file: prepared.originalName, same_file_on: same.map((s) => s.number) },
  });
  return { fileId: prepared.fileId, storageKey: prepared.storageKey, sameFileOn: same.map((s) => s.number) };
}

/** Create a workslip (draft, or straight to review). Retrying the same form returns the same ticket. */
export async function createWorkslip(
  ctx: Ctx,
  input: EntryInput & { intent?: unknown },
  opts: { requestKey?: string | null; file?: File | null; sourceGroupId?: string | null } = {},
): Promise<{ id: string; number: string }> {
  requirePermission(ctx, "workslip.enter");
  const entry = parseInput(entrySchema, input);
  const submit = input.intent === "submit";
  return withTx((tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "workslip.create",
        requestKey: opts.requestKey,
        body: { ...entry, submit, file: opts.file ? `${opts.file.name}:${opts.file.size}` : null },
        actor: ctx.userId,
      },
      async () => {
        const { values } = await buildRevision(tx, ctx, entry);
        const number = await nextNumber(tx, ctx.companyId);
        const ws = await tx.one<{ id: string }>(sql`
          INSERT INTO workslip (company_id, number, status, source_group_id, created_by, updated_by, submitted_at, submitted_by)
          VALUES (${ctx.companyId}, ${number}, ${submit ? "in_review" : "draft"}, ${opts.sourceGroupId ?? null}, ${ctx.userId},
                  ${ctx.userId}, ${submit ? new Date().toISOString() : null}, ${submit ? ctx.userId : null})
          RETURNING id`);
        await insertRevision(tx, ctx, ws.id, 1, values);
        await logEvent(tx, ctx, ws.id, "created", { revisionNo: 1, details: { number } });
        if (submit) await logEvent(tx, ctx, ws.id, "submitted", { revisionNo: 1 });
        if (opts.file && opts.file.size > 0) await attachInTx(tx, ctx, ws.id, opts.file);
        return { id: ws.id, number };
      },
    ),
  );
}

/**
 * S02 · A draft made from a scanned ticket. It is only ever a draft: people check it against the
 * image, submit it and approve it as usual. Each value goes through the same checks as the form;
 * a value that fails is left empty and returned, so the person checking sees what was dropped.
 */
export async function createScannedDraft(
  tx: Db,
  ctx: Ctx,
  input: {
    entry: EntryInput;
    groupId: string | null;
    fileId: string | null;
    changeNote: string;
    details: Record<string, unknown>;
  },
): Promise<{ id: string; number: string; dropped: Array<{ field: string; message: string }> }> {
  requirePermission(ctx, "workslip.enter");
  const entry: Record<string, unknown> = { ...input.entry, change_note: input.changeNote.slice(0, 300) };
  const dropped: Array<{ field: string; message: string }> = [];
  let built: { values: RevisionValues } | null = null;
  for (let i = 0; i < 8 && !built; i++) {
    try {
      built = await buildRevision(tx, ctx, parseInput(entrySchema, entry));
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== "validation" || !err.fieldErrors) throw err;
      const keys = Object.keys(err.fieldErrors).filter((k) => k !== "source" && k !== "change_note");
      // An error about a value the reading did not fill (a missing unit) is cleared by leaving out
      // the value that asks for it: the billing basis first, so the quantity read stays visible.
      const RELATED: Record<string, string[]> = {
        unit_id: ["billing_basis", "quantity"],
        driver_id: ["truck_id"],
        assignment_id: ["truck_id"],
        end_date: ["end_time"],
        job_id: ["customer_id"],
      };
      const has = (k: string) => entry[k] !== undefined && entry[k] !== null;
      const present = new Map<string, string>();
      for (const k of keys) {
        const target = has(k) ? k : (RELATED[k] ?? []).find(has);
        if (target && !present.has(target)) present.set(target, err.fieldErrors[k]!);
      }
      if (present.size === 0) throw err;
      for (const [k, message] of present) {
        dropped.push({ field: k, message });
        delete entry[k];
        if (k === "truck_id")
          for (const x of ["driver_id", "assignment_id", "paper_driver_name"]) delete entry[x];
        if (["start_time", "end_time", "end_date", "break_minutes"].includes(k))
          for (const x of ["start_time", "end_time", "end_date", "break_minutes"]) delete entry[x];
      }
    }
  }
  if (!built) throw validation("The scanned values could not be used.");
  const number = await nextNumber(tx, ctx.companyId);
  const ws = await tx.one<{ id: string }>(sql`
    INSERT INTO workslip (company_id, number, status, source_group_id, created_by, updated_by)
    VALUES (${ctx.companyId}, ${number}, 'draft', ${input.groupId}, ${ctx.userId}, ${ctx.userId})
    RETURNING id`);
  await insertRevision(tx, ctx, ws.id, 1, built.values);
  await logEvent(tx, ctx, ws.id, "created", {
    revisionNo: 1,
    details: {
      number,
      ...input.details,
      ...(dropped.length ? { dropped: dropped.map((d) => d.field) } : {}),
    },
  });
  if (input.fileId) {
    await tx.exec(sql`
      INSERT INTO workslip_attachment (company_id, workslip_id, file_id, attached_by)
      VALUES (${ctx.companyId}, ${ws.id}, ${input.fileId}, ${ctx.userId})`);
    await logEvent(tx, ctx, ws.id, "attached", { details: { ...input.details } });
  }
  return { id: ws.id, number, dropped };
}

interface LockedWorkslip {
  id: string;
  number: string;
  status: WorkslipStatus;
  current_revision_no: number;
  revision: number;
  source_group_id: string | null;
  created_by: string;
}

async function lockWorkslip(tx: Db, ctx: Ctx, id: string): Promise<LockedWorkslip> {
  if (!isUuid(id)) throw notFound("Workslip");
  const ws = await tx.maybeOne<LockedWorkslip>(sql`
    SELECT id, number, status, current_revision_no, revision, source_group_id, created_by
    FROM workslip WHERE id = ${id} AND company_id = ${ctx.companyId} FOR UPDATE`);
  if (!ws) throw notFound("Workslip");
  return ws;
}

function checkRevision(ws: LockedWorkslip, expected: number) {
  if (ws.revision !== expected) {
    throw conflict(
      `${ws.number} was changed by someone else after you opened it. Reload to see the latest version — your page has not been saved.`,
    );
  }
}

const EDITABLE: WorkslipStatus[] = ["draft", "in_review", "needs_correction"];

/** Save changes as a new revision (the old one is kept). Optionally submit for review. */
export async function updateWorkslip(
  ctx: Ctx,
  id: string,
  input: EntryInput & { intent?: unknown; revision?: unknown },
  opts: { requestKey?: string | null } = {},
): Promise<{ id: string; number: string }> {
  requirePermission(ctx, "workslip.enter");
  const entry = parseInput(entrySchema, input);
  const expected = parseInput(z.object({ revision: revisionField }), { revision: input.revision }).revision;
  const submit = input.intent === "submit";
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "workslip.update",
        requestKey: opts.requestKey,
        body: { id, entry, submit, expected },
        actor: ctx.userId,
      },
      async () => {
        checkRevision(ws, expected);
        if (!EDITABLE.includes(ws.status)) {
          throw validation(
            ws.status === "approved"
              ? "Approved workslips cannot be edited. A reviewer can reopen it with a reason."
              : "Rejected workslips cannot be edited.",
          );
        }
        if (ws.status === "in_review" && !can(ctx, "workslip.review") && ws.created_by !== ctx.userId) {
          throw validation("This workslip is in review. Ask a reviewer to request a correction first.");
        }
        const { values } = await buildRevision(tx, ctx, entry);
        const revNo = ws.current_revision_no + 1;
        await insertRevision(tx, ctx, ws.id, revNo, values);
        const newStatus: WorkslipStatus = submit ? "in_review" : ws.status;
        await tx.exec(sql`
          UPDATE workslip SET current_revision_no = ${revNo}, status = ${newStatus}, revision = revision + 1,
            updated_at = now(), updated_by = ${ctx.userId}
            ${submit && ws.status !== "in_review" ? sql`, submitted_at = now(), submitted_by = ${ctx.userId}` : sql.empty}
          WHERE id = ${ws.id}`);
        await logEvent(tx, ctx, ws.id, "edited", { revisionNo: revNo, reason: values.change_note });
        if (submit && ws.status !== "in_review")
          await logEvent(tx, ctx, ws.id, "submitted", { revisionNo: revNo });
        return { id: ws.id, number: ws.number };
      },
    );
  });
}

/** Status changes from the detail page: submit, request correction, reject, reopen. */
export async function changeWorkslipStatus(
  ctx: Ctx,
  id: string,
  input: { action: unknown; reason?: unknown; revision: unknown },
  opts: { requestKey?: string | null } = {},
): Promise<{ status: WorkslipStatus }> {
  const data = parseInput(
    z.object({
      action: z.enum(["submit", "request_correction", "reject", "reopen"]),
      reason: optText(500),
      revision: revisionField,
    }),
    input,
  );
  if (data.action === "submit") requirePermission(ctx, "workslip.enter");
  else requirePermission(ctx, "workslip.review");
  if (data.action !== "submit" && !data.reason) {
    throw validation("Enter a reason. It is shown to the person who entered the ticket.", {
      reason: "Enter a reason.",
    });
  }
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: `workslip.${data.action}`,
        requestKey: opts.requestKey,
        body: { id, ...data },
        actor: ctx.userId,
      },
      async () => {
        checkRevision(ws, data.revision);
        const allowed: Record<typeof data.action, WorkslipStatus[]> = {
          submit: ["draft", "needs_correction"],
          request_correction: ["in_review"],
          reject: ["draft", "in_review", "needs_correction"],
          reopen: ["approved"],
        };
        if (!allowed[data.action].includes(ws.status)) {
          throw validation(
            `This action is not available while the workslip is ${STATUS_LABEL[ws.status].toLowerCase()}.`,
          );
        }
        const next: Record<typeof data.action, WorkslipStatus> = {
          submit: "in_review",
          request_correction: "needs_correction",
          reject: "rejected",
          reopen: "needs_correction",
        };
        if (data.action === "reopen") {
          // A ticket on a draft or issued invoice keeps its approval (I03).
          const blocked = await reopenBlock(tx, ctx.companyId, ws.id);
          if (blocked) throw validation(`This workslip cannot be reopened. ${blocked}`);
          await tx.exec(sql`
            UPDATE workslip_approval SET superseded_at = now(), superseded_by = ${ctx.userId}, superseded_reason = ${data.reason}
            WHERE workslip_id = ${ws.id} AND superseded_at IS NULL`);
        }
        await tx.exec(sql`
          UPDATE workslip SET status = ${next[data.action]}, revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
            ${data.action === "submit" ? sql`, submitted_at = now(), submitted_by = ${ctx.userId}` : sql.empty}
          WHERE id = ${ws.id}`);
        const eventName = {
          submit: "submitted",
          request_correction: "correction_requested",
          reject: "rejected",
          reopen: "reopened",
        }[data.action];
        await logEvent(tx, ctx, ws.id, eventName, {
          revisionNo: ws.current_revision_no,
          reason: data.reason,
        });
        return { status: next[data.action] };
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------
export interface DuplicateMatch {
  id: string;
  number: string;
  status: WorkslipStatus;
  ticket_issuer: string | null;
  ticket_number: string | null;
  service_date: string | null;
  unit_number: string | null;
  payee_name: string | null;
  customer_name: string | null;
  match_type: "same_reference" | "same_work";
  decision: "distinct" | "duplicate" | null;
  decision_reason: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
}

/**
 * Manual duplicate check: same issuer + ticket reference, or the same service date, truck,
 * customer and job, across all of this company's tickets (rejected ones included, except tickets
 * already rejected as duplicates). Tickets split from the same sheet are only matched by reference.
 */
export async function findDuplicates(tx: Db, ctx: Ctx, workslipId: string): Promise<DuplicateMatch[]> {
  return tx.many<DuplicateMatch>(sql`
    WITH me AS (
      SELECT r.*, w.source_group_id FROM workslip w
      JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
      WHERE w.id = ${workslipId} AND w.company_id = ${ctx.companyId}
    )
    SELECT w.id, w.number, w.status, r.ticket_issuer, r.ticket_number, r.service_date, r.unit_number, r.payee_name,
      c.name AS customer_name,
      CASE WHEN me.ticket_key IS NOT NULL AND r.ticket_key = me.ticket_key
             AND (r.issuer_key IS NULL OR me.issuer_key IS NULL OR r.issuer_key = me.issuer_key)
           THEN 'same_reference' ELSE 'same_work' END AS match_type,
      d.decision, d.reason AS decision_reason, du.name AS decided_by_name, d.decided_at
    FROM me
    JOIN workslip w ON w.company_id = ${ctx.companyId} AND w.id <> me.workslip_id
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    LEFT JOIN customer c ON c.id = r.customer_id
    LEFT JOIN LATERAL (
      SELECT dd.decision, dd.reason, dd.decided_by, dd.decided_at FROM duplicate_decision dd
      WHERE dd.company_id = ${ctx.companyId}
        AND ((dd.workslip_id = me.workslip_id AND dd.other_workslip_id = w.id)
          OR (dd.workslip_id = w.id AND dd.other_workslip_id = me.workslip_id))
      ORDER BY dd.decided_at DESC LIMIT 1
    ) d ON true
    LEFT JOIN auth_user du ON du.id = d.decided_by
    WHERE NOT (w.status = 'rejected' AND EXISTS (
        SELECT 1 FROM duplicate_decision x WHERE x.workslip_id = w.id AND x.decision = 'duplicate'))
      AND (
        (me.ticket_key IS NOT NULL AND r.ticket_key = me.ticket_key
          AND (r.issuer_key IS NULL OR me.issuer_key IS NULL OR r.issuer_key = me.issuer_key))
        OR (me.service_date IS NOT NULL AND me.truck_id IS NOT NULL
          AND r.service_date = me.service_date AND r.truck_id = me.truck_id
          AND r.customer_id IS NOT DISTINCT FROM me.customer_id AND r.job_id IS NOT DISTINCT FROM me.job_id
          AND (me.source_group_id IS NULL OR w.source_group_id IS DISTINCT FROM me.source_group_id))
      )
    ORDER BY r.service_date DESC NULLS LAST, w.number DESC
    LIMIT 20`);
}

export async function decideDuplicate(
  ctx: Ctx,
  id: string,
  input: {
    other_workslip_id: unknown;
    decision: unknown;
    reason: unknown;
    also_attach?: unknown;
    revision: unknown;
  },
  opts: { requestKey?: string | null } = {},
) {
  requirePermission(ctx, "workslip.review");
  const data = parseInput(
    z.object({
      other_workslip_id: z.uuid(),
      decision: z.enum(["distinct", "duplicate"]),
      reason: reqText("Enter a reason for this decision.", 500),
      also_attach: checkbox,
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "workslip.duplicate_decision",
        requestKey: opts.requestKey,
        body: { id, ...data },
        actor: ctx.userId,
      },
      async () => {
        checkRevision(ws, data.revision);
        if (!["draft", "in_review", "needs_correction"].includes(ws.status)) {
          throw validation("Duplicate decisions are made before approval.");
        }
        const matches = await findDuplicates(tx, ctx, ws.id);
        const other = matches.find((m) => m.id === data.other_workslip_id);
        if (!other) throw validation("That ticket is no longer a possible duplicate. Reload the page.");
        await tx.exec(sql`
          INSERT INTO duplicate_decision (company_id, workslip_id, other_workslip_id, decision, reason, decided_by)
          VALUES (${ctx.companyId}, ${ws.id}, ${other.id}, ${data.decision}, ${data.reason}, ${ctx.userId})`);
        if (data.decision === "duplicate") {
          if (data.also_attach) {
            await tx.exec(sql`
              INSERT INTO workslip_attachment (company_id, workslip_id, file_id, attached_by)
              SELECT company_id, ${other.id}, file_id, ${ctx.userId} FROM workslip_attachment
              WHERE workslip_id = ${ws.id} AND removed_at IS NULL
                AND file_id NOT IN (SELECT file_id FROM workslip_attachment WHERE workslip_id = ${other.id} AND removed_at IS NULL)`);
            await logEvent(tx, ctx, other.id, "attached", { details: { from_duplicate: ws.number } });
          }
          await tx.exec(sql`
            UPDATE workslip SET status = 'rejected', revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
            WHERE id = ${ws.id}`);
          await logEvent(tx, ctx, ws.id, "rejected", {
            revisionNo: ws.current_revision_no,
            reason: `Duplicate of ${other.number}: ${data.reason}`,
            details: { duplicate_of: other.id },
          });
        } else {
          await tx.exec(
            sql`UPDATE workslip SET revision = revision + 1, updated_at = now() WHERE id = ${ws.id}`,
          );
          await logEvent(tx, ctx, ws.id, "duplicate_kept_distinct", {
            revisionNo: ws.current_revision_no,
            reason: data.reason,
            details: { other: other.number },
          });
        }
        return { decision: data.decision };
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Approval readiness and approval
// ---------------------------------------------------------------------------
export interface CurrentRevision extends RevisionValues {
  id: string;
  revision_no: number;
  truck_ownership: "own" | "brokered" | null;
  unit_kind: "time" | "weight" | "count" | null;
  unit_code: string | null;
}

async function currentRevision(
  tx: Db,
  ws: { id: string; current_revision_no: number },
): Promise<CurrentRevision> {
  return tx.one<CurrentRevision>(sql`
    SELECT r.*, u.kind AS unit_kind, u.code AS unit_code, t.ownership AS truck_ownership FROM workslip_revision r
    LEFT JOIN unit_of_measure u ON u.id = r.unit_id
    LEFT JOIN truck t ON t.id = r.truck_id
    WHERE r.workslip_id = ${ws.id} AND r.revision_no = ${ws.current_revision_no}`);
}

export interface Blocker {
  field: string;
  message: string;
}

/**
 * Who the ticket would be paid to, checked again now. Brokered trucks: the broker's dated
 * assignment. Company trucks: the driver saved on the ticket, with the current suggestion (day
 * driver or default) to catch a default that changed after a ticket relying on it was saved.
 */
export type PayeeCheck =
  | { kind: "brokered"; resolution: AssignmentResolution | null }
  | { kind: "drivered"; suggestion: DriverSuggestion | null };

/** Everything that must be true before approval. Shared by the review screen and the server. */
export function approvalBlockers(
  rev: CurrentRevision,
  payee: PayeeCheck | null,
  duplicates: DuplicateMatch[],
): Blocker[] {
  const b: Blocker[] = [];
  if (!rev.ticket_number && !rev.internal_reference) {
    b.push({
      field: "ticket_number",
      message: "Ticket reference is missing (or mark it as an internal reference with a reason).",
    });
  }
  if (!rev.service_date) b.push({ field: "service_date", message: "Service date is missing." });
  if (!rev.customer_id) b.push({ field: "customer_id", message: "Customer is missing." });
  if (!rev.truck_id) b.push({ field: "truck_id", message: "Truck is missing." });
  else if (rev.service_date && !rev.unit_number)
    b.push({ field: "truck_id", message: "The truck was not in service on the service date." });
  if (rev.truck_id && rev.service_date && rev.unit_number && payee?.kind === "drivered") {
    const now = payee.suggestion?.suggested ?? null;
    if (!rev.driver_id) {
      b.push({
        field: "driver_id",
        message:
          payee.suggestion?.defaults.status === "ambiguous"
            ? `The truck's default driver changed during ${rev.service_date}. Enter the start time or choose the driver for this ticket.`
            : "Choose the driver for this ticket. The truck has no default driver and no driver set for that day.",
      });
    } else if (rev.driver_source !== "ticket" && now?.driver_id !== rev.driver_id) {
      b.push({
        field: "driver_id",
        message: now
          ? `The truck's driver for that day changed after this ticket was saved (saved: ${rev.payee_name ?? "none"}; now: ${now.name}). Edit the ticket and confirm who drove.`
          : `The truck's default driver for that day was removed after this ticket was saved (saved: ${rev.payee_name ?? "none"}). Edit the ticket and confirm who drove.`,
      });
    }
  }
  const resolution = payee?.kind === "brokered" ? payee.resolution : null;
  if (rev.truck_id && rev.service_date && rev.unit_number && payee?.kind === "brokered") {
    if (!resolution || resolution.status === "none") {
      b.push({
        field: "truck_id",
        message: resolution?.message ?? "No driver or broker is assigned to this truck on that date.",
      });
    } else if (resolution.status === "ambiguous") {
      b.push({ field: "assignment_id", message: resolution.message });
    } else if (resolution.option.assignment_id !== rev.assignment_id) {
      b.push({
        field: "truck_id",
        message: `The truck's assignment changed after this ticket was saved (saved: ${rev.payee_name ?? "none"}; now: ${resolution.option.payee_name}). Edit and save the ticket to refresh the payee.`,
      });
    }
  }
  if (!rev.billing_basis)
    b.push({ field: "billing_basis", message: "Billing basis (hours, weight or loads) is missing." });
  if (!rev.quantity) b.push({ field: "quantity", message: "A positive quantity is missing." });
  if (!rev.unit_id) b.push({ field: "unit_id", message: "Unit is missing." });
  else if (rev.billing_basis && rev.unit_kind !== BASIS_UNIT_KIND[rev.billing_basis]) {
    b.push({ field: "unit_id", message: "The unit does not match the billing basis." });
  }
  for (const d of duplicates) {
    if (d.decision !== "distinct") {
      b.push({
        field: "duplicates",
        message: `Possible duplicate of ${d.number} — keep it as a separate ticket (with a reason) or mark it as a duplicate.`,
      });
    }
  }
  return b;
}

export async function reviewState(tx: Db, ctx: Ctx, ws: { id: string; current_revision_no: number }) {
  const rev = await currentRevision(tx, ws);
  const q =
    rev.truck_id && rev.service_date && rev.unit_number
      ? {
          truckId: rev.truck_id,
          serviceDate: rev.service_date,
          startTime: rev.start_time,
          chosenAssignmentId: rev.start_time ? null : rev.assignment_id,
        }
      : null;
  const payee: PayeeCheck | null = !q
    ? null
    : rev.truck_ownership === "own"
      ? { kind: "drivered", suggestion: await suggestDriver(tx, ctx, q) }
      : { kind: "brokered", resolution: await resolveAssignment(tx, ctx, q) };
  const resolution = payee?.kind === "brokered" ? payee.resolution : null;
  const duplicates = await findDuplicates(tx, ctx, ws.id);
  return { rev, payee, resolution, duplicates, blockers: approvalBlockers(rev, payee, duplicates) };
}

/**
 * Approve. Rechecks everything under a row lock, re-derives the payee from the truck's
 * assignment for the service date, and rejects a mismatch. The snapshot table enforces
 * exactly one payee in the database as well.
 */
export async function approveWorkslip(
  ctx: Ctx,
  id: string,
  input: { revision: unknown },
  opts: { requestKey?: string | null } = {},
): Promise<{ approvalId: string }> {
  requirePermission(ctx, "workslip.review");
  const expected = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "workslip.approve",
        requestKey: opts.requestKey,
        body: { id, expected },
        actor: ctx.userId,
      },
      async () => {
        checkRevision(ws, expected);
        if (ws.status !== "in_review") {
          throw validation(
            ws.status === "approved"
              ? `${ws.number} is already approved.`
              : "Only workslips in review can be approved. Submit it for review first.",
          );
        }
        return approveInTx(tx, ctx, ws);
      },
    );
  });
}

/** The approval itself, inside the caller's transaction (the workslip is locked and in review). */
async function approveInTx(
  tx: Db,
  ctx: Ctx,
  ws: LockedWorkslip,
  extra: Record<string, unknown> = {},
): Promise<{ approvalId: string }> {
  const { rev, payee, resolution, blockers } = await reviewState(tx, ctx, ws);
  if (blockers.length > 0) {
    throw new AppError(
      "validation",
      `${ws.number} cannot be approved yet: ${blockers.map((b) => b.message).join(" ")}`,
      undefined,
      { blockers },
    );
  }
  // The single payee: the ticket's company driver, or the broker from the truck's assignment.
  let option: {
    assignment_id: string | null;
    assignment_type: "drivered" | "brokered";
    driver_id: string | null;
    broker_id: string | null;
    payee_name: string;
    driver_source: DriverSource | null;
  };
  if (payee?.kind === "drivered") {
    const d = await tx.one<{ display_name: string }>(sql`
        SELECT display_name FROM driver WHERE id = ${rev.driver_id} AND company_id = ${ctx.companyId}`);
    const now = payee.suggestion?.suggested ?? null;
    // Revisions saved before drivers by day carry no source: they came from the default.
    const source: DriverSource =
      rev.driver_source ?? (now && now.driver_id === rev.driver_id ? now.source : "ticket");
    option = {
      assignment_id: source === "default" ? (now?.assignment_id ?? null) : null,
      assignment_type: "drivered",
      driver_id: rev.driver_id,
      broker_id: null,
      payee_name: d.display_name,
      driver_source: source,
    };
  } else {
    const o = (resolution as Extract<AssignmentResolution, { status: "resolved" }>).option;
    option = { ...o, driver_source: null };
  }
  // Strict one-payee rule (also enforced by the database).
  if (option.assignment_type === "drivered" && (!option.driver_id || option.broker_id)) {
    throw validation("Drivered work needs exactly one company driver and no broker.");
  }
  if (option.assignment_type === "brokered" && (!option.broker_id || option.driver_id)) {
    throw validation("Brokered work needs exactly one broker and no driver.");
  }
  const customerRateId = await findCustomerRateId(tx, ctx.companyId, {
    customerId: rev.customer_id!,
    jobId: rev.job_id,
    materialId: rev.material_id,
    unitId: rev.unit_id!,
    date: rev.service_date!,
  });
  const payeeRateId = await findPayeeRateId(tx, ctx.companyId, {
    driverId: option.driver_id,
    brokerId: option.broker_id,
    unitId: rev.unit_id!,
    date: rev.service_date!,
  });
  const approval = await tx.one<{ id: string }>(sql`
      INSERT INTO workslip_approval (company_id, workslip_id, revision_id, revision_no, approved_by, ticket_reference,
        service_date, customer_id, job_id, truck_id, unit_number, assignment_id, assignment_type, driver_id, broker_id,
        payee_name, driver_source, billing_basis, quantity, unit_id, normalized_quantity, normalized_unit,
        customer_rate_id, payee_rate_id)
      VALUES (${ctx.companyId}, ${ws.id}, ${rev.id}, ${rev.revision_no}, ${ctx.userId},
        ${rev.ticket_number ?? `Internal: ${ws.number}`}, ${rev.service_date}, ${rev.customer_id}, ${rev.job_id},
        ${rev.truck_id}, ${rev.unit_number}, ${option.assignment_id}, ${option.assignment_type}, ${option.driver_id},
        ${option.broker_id}, ${option.payee_name}, ${option.driver_source}, ${rev.billing_basis}, ${rev.quantity}, ${rev.unit_id},
        ${rev.normalized_quantity}, ${rev.normalized_unit}, ${customerRateId}, ${payeeRateId})
      RETURNING id`);
  await tx.exec(sql`
      UPDATE workslip SET status = 'approved', revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE id = ${ws.id}`);
  await logEvent(tx, ctx, ws.id, "approved", {
    revisionNo: rev.revision_no,
    details: {
      payee: option.payee_name,
      assignment_type: option.assignment_type,
      driver_source: option.driver_source,
      customer_rate_missing: customerRateId === null,
      pay_rate_missing: payeeRateId === null,
      ...extra,
    },
  });
  return { approvalId: approval.id };
}

/**
 * L02 · A ticket brought in from the previous system at cutover: entered, checked by the same
 * rules as any ticket (one payee, truck on the work date, duplicates) and approved in one step.
 * The caller holds the transaction and has checked the importer's rights.
 */
export async function createOpeningTicket(
  tx: Db,
  ctx: Ctx,
  input: EntryInput,
  note: Record<string, unknown>,
): Promise<{ id: string; number: string; approvalId: string }> {
  const entry = parseInput(entrySchema, input);
  const { values } = await buildRevision(tx, ctx, entry);
  const number = await nextNumber(tx, ctx.companyId);
  const created = await tx.one<{ id: string }>(sql`
    INSERT INTO workslip (company_id, number, status, created_by, updated_by, submitted_at, submitted_by)
    VALUES (${ctx.companyId}, ${number}, 'in_review', ${ctx.userId}, ${ctx.userId}, now(), ${ctx.userId})
    RETURNING id`);
  await insertRevision(tx, ctx, created.id, 1, values);
  await logEvent(tx, ctx, created.id, "created", { revisionNo: 1, details: { number, ...note } });
  // Several tickets for one truck and day are normal on an old invoice. A ticket with a different
  // number is a separate ticket; a ticket with the same number still stops the import.
  for (const d of await findDuplicates(tx, ctx, created.id)) {
    if (d.match_type !== "same_work" || d.decision) continue;
    await tx.exec(sql`
      INSERT INTO duplicate_decision (company_id, workslip_id, other_workslip_id, decision, reason, decided_by)
      VALUES (${ctx.companyId}, ${created.id}, ${d.id}, 'distinct',
        ${`Opening balance: ticket ${entry.ticket_number ?? "?"} has its own number in the previous system, so it is not ${d.number}.`},
        ${ctx.userId})`);
  }
  const ws = await lockWorkslip(tx, ctx, created.id);
  const { approvalId } = await approveInTx(tx, ctx, ws, note);
  return { id: created.id, number, approvalId };
}

// ---------------------------------------------------------------------------
// Evidence and split tickets
// ---------------------------------------------------------------------------
export async function attachEvidence(ctx: Ctx, id: string, file: File | null) {
  requirePermission(ctx, "workslip.enter");
  if (!file || file.size === 0)
    throw validation("Choose a file to attach.", { file: "Choose a file to attach." });
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    if (ws.status === "rejected") throw validation("Rejected workslips cannot take new attachments.");
    return attachInTx(tx, ctx, ws.id, file);
  });
}

/**
 * v1.1 · Attach a file the company already holds (the pages of a scanned ticket) to a workslip,
 * for example when a scan turns out to be a photo of a ticket that was typed in by hand.
 */
export async function attachStoredFileInTx(
  tx: Db,
  ctx: Ctx,
  workslipId: string,
  fileId: string,
  details: Record<string, unknown>,
): Promise<{ number: string; already: boolean }> {
  requirePermission(ctx, "workslip.enter");
  const ws = await lockWorkslip(tx, ctx, workslipId);
  if (ws.status === "rejected") throw validation(`${ws.number} is rejected and cannot take new attachments.`);
  const file = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM stored_file WHERE id = ${fileId} AND company_id = ${ctx.companyId}`);
  if (!file) throw notFound("File");
  const existing = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM workslip_attachment WHERE workslip_id = ${ws.id} AND file_id = ${fileId} AND removed_at IS NULL`);
  if (existing) return { number: ws.number, already: true };
  await tx.exec(sql`
    INSERT INTO workslip_attachment (company_id, workslip_id, file_id, attached_by)
    VALUES (${ctx.companyId}, ${ws.id}, ${fileId}, ${ctx.userId})`);
  await logEvent(tx, ctx, ws.id, "attached", { details });
  return { number: ws.number, already: false };
}

export async function removeAttachment(
  ctx: Ctx,
  workslipId: string,
  input: { attachment_id: unknown; reason: unknown },
) {
  requirePermission(ctx, "workslip.enter");
  const data = parseInput(
    z.object({ attachment_id: z.uuid(), reason: reqText("Enter a reason.", 300) }),
    input,
  );
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, workslipId);
    if (ws.status === "approved")
      throw validation("Evidence on approved workslips is kept. Reopen the ticket first.");
    const n = await tx.exec(sql`
      UPDATE workslip_attachment SET removed_at = now(), removed_by = ${ctx.userId}, remove_reason = ${data.reason}
      WHERE id = ${data.attachment_id} AND workslip_id = ${ws.id} AND removed_at IS NULL`);
    if (n === 0) throw notFound("Attachment");
    await logEvent(tx, ctx, ws.id, "attachment_removed", { reason: data.reason });
  });
}

/**
 * A paper sheet with several separately payable tickets: create another draft linked to the same
 * source (same evidence and shared details).
 */
export async function createFromSameSheet(ctx: Ctx, id: string, requestKey?: string | null) {
  requirePermission(ctx, "workslip.enter");
  return withTx(async (tx) => {
    const ws = await lockWorkslip(tx, ctx, id);
    return onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "workslip.split", requestKey, body: { id }, actor: ctx.userId },
      async () => {
        const groupId = ws.source_group_id ?? randomUUID();
        if (!ws.source_group_id) {
          await tx.exec(
            sql`UPDATE workslip SET source_group_id = ${groupId}, revision = revision + 1 WHERE id = ${ws.id}`,
          );
        }
        const rev = await currentRevision(tx, ws);
        const number = await nextNumber(tx, ctx.companyId);
        const created = await tx.one<{ id: string }>(sql`
        INSERT INTO workslip (company_id, number, status, source_group_id, created_by, updated_by)
        VALUES (${ctx.companyId}, ${number}, 'draft', ${groupId}, ${ctx.userId}, ${ctx.userId}) RETURNING id`);
        await tx.exec(sql`
        INSERT INTO workslip_revision (company_id, workslip_id, revision_no, source, ticket_issuer, service_date, customer_id,
          job_id, pickup_site_id, pickup_location, dropoff_site_id, dropoff_location, material_id, created_by, change_note)
        VALUES (${ctx.companyId}, ${created.id}, 1, ${rev.source}, ${rev.ticket_issuer}, ${rev.service_date}, ${rev.customer_id},
          ${rev.job_id}, ${rev.pickup_site_id}, ${rev.pickup_location}, ${rev.dropoff_site_id}, ${rev.dropoff_location},
          ${rev.material_id}, ${ctx.userId}, ${`From the same sheet as ${ws.number}`})`);
        await tx.exec(sql`
        INSERT INTO workslip_attachment (company_id, workslip_id, file_id, attached_by)
        SELECT company_id, ${created.id}, file_id, ${ctx.userId} FROM workslip_attachment
        WHERE workslip_id = ${ws.id} AND removed_at IS NULL`);
        await logEvent(tx, ctx, created.id, "created", {
          revisionNo: 1,
          details: { number, same_sheet_as: ws.number },
        });
        await logEvent(tx, ctx, ws.id, "split", { details: { new_ticket: number } });
        return { id: created.id, number };
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
export interface RevisionDisplay {
  id: string;
  revision_no: number;
  source: string;
  ticket_issuer: string | null;
  ticket_number: string | null;
  internal_reference: boolean;
  internal_reference_reason: string | null;
  service_date: string | null;
  start_time: string | null;
  end_date: string | null;
  end_time: string | null;
  break_minutes: number | null;
  customer_id: string | null;
  customer_name: string | null;
  job_id: string | null;
  job_name: string | null;
  pickup_site_id: string | null;
  pickup: string | null;
  dropoff_site_id: string | null;
  dropoff: string | null;
  material_id: string | null;
  material_name: string | null;
  truck_id: string | null;
  unit_number: string | null;
  assignment_id: string | null;
  assignment_type: "drivered" | "brokered" | null;
  driver_id: string | null;
  driver_source: DriverSource | null;
  broker_id: string | null;
  payee_name: string | null;
  paper_driver_name: string | null;
  billing_basis: BillingBasis | null;
  quantity: string | null;
  quantity_written: string | null;
  unit_id: string | null;
  unit_code: string | null;
  normalized_quantity: string | null;
  normalized_unit: string | null;
  elapsed_hours: string | null;
  hours_mismatch: boolean;
  notes: string | null;
  change_note: string | null;
  created_by_name: string;
  created_at: string;
}

const REVISION_DISPLAY = sql`
  r.id, r.revision_no, r.source, r.ticket_issuer, r.ticket_number, r.internal_reference, r.internal_reference_reason,
  r.service_date, to_char(r.start_time, 'HH24:MI') AS start_time, r.end_date, to_char(r.end_time, 'HH24:MI') AS end_time,
  r.break_minutes, r.customer_id, c.name AS customer_name, r.job_id, j.name AS job_name,
  r.pickup_site_id, coalesce(ps.name, r.pickup_location) AS pickup, r.dropoff_site_id, coalesce(ds.name, r.dropoff_location) AS dropoff,
  r.material_id, m.name AS material_name, r.truck_id, r.unit_number, r.assignment_id, r.assignment_type, r.driver_id,
  r.driver_source, r.broker_id, r.payee_name, r.paper_driver_name, r.billing_basis, r.quantity, r.quantity_written, r.unit_id,
  u.code AS unit_code, r.normalized_quantity, r.normalized_unit, r.elapsed_hours, r.hours_mismatch, r.notes,
  r.change_note, cu.name AS created_by_name, r.created_at`;

const REVISION_JOINS = sql`
  LEFT JOIN customer c ON c.id = r.customer_id
  LEFT JOIN job j ON j.id = r.job_id
  LEFT JOIN site ps ON ps.id = r.pickup_site_id
  LEFT JOIN site ds ON ds.id = r.dropoff_site_id
  LEFT JOIN material m ON m.id = r.material_id
  LEFT JOIN unit_of_measure u ON u.id = r.unit_id
  LEFT JOIN auth_user cu ON cu.id = r.created_by`;

export interface WorkslipDetail {
  id: string;
  number: string;
  status: WorkslipStatus;
  revision: number;
  current_revision_no: number;
  source_group_id: string | null;
  scan_ticket_id: string | null;
  created_by: string;
  created_by_name: string;
  created_at: string;
  submitted_at: string | null;
  current: RevisionDisplay;
  revisions: RevisionDisplay[];
  events: Array<{
    id: string;
    action: string;
    actor_name: string;
    reason: string | null;
    details: Record<string, unknown>;
    created_at: string;
    revision_no: number | null;
  }>;
  attachments: Array<{
    id: string;
    file_id: string;
    original_name: string;
    content_type: string;
    size_bytes: string;
    attached_by_name: string;
    attached_at: string;
  }>;
  approval: {
    approved_by_name: string;
    approved_at: string;
    payee_name: string;
    assignment_type: string;
    unit_number: string;
    revision_no: number;
    customer_rate_id: string | null;
    payee_rate_id: string | null;
    driver_source: DriverSource | null;
  } | null;
  sameSheet: Array<{ id: string; number: string; status: WorkslipStatus }>;
}

export async function getWorkslip(ctx: Ctx, id: string, tx: Db = db()): Promise<WorkslipDetail> {
  if (!isUuid(id)) throw notFound("Workslip");
  const ws = await tx.maybeOne<
    Omit<WorkslipDetail, "current" | "revisions" | "events" | "attachments" | "approval" | "sameSheet">
  >(sql`
    SELECT w.id, w.number, w.status, w.revision, w.current_revision_no, w.source_group_id, w.scan_ticket_id, w.created_by,
           u.name AS created_by_name, w.created_at, w.submitted_at
    FROM workslip w JOIN auth_user u ON u.id = w.created_by
    WHERE w.id = ${id} AND w.company_id = ${ctx.companyId}`);
  if (!ws) throw notFound("Workslip");
  const [revisions, events, attachments, approval, sameSheet] = await Promise.all([
    tx.many<RevisionDisplay>(sql`
      SELECT ${REVISION_DISPLAY} FROM workslip_revision r ${REVISION_JOINS}
      WHERE r.workslip_id = ${ws.id} ORDER BY r.revision_no DESC`),
    tx.many<WorkslipDetail["events"][number]>(sql`
      SELECT e.id::text, e.action, u.name AS actor_name, e.reason, e.details, e.created_at, e.revision_no
      FROM workslip_event e JOIN auth_user u ON u.id = e.actor_user_id
      WHERE e.workslip_id = ${ws.id} ORDER BY e.id DESC`),
    tx.many<WorkslipDetail["attachments"][number]>(sql`
      SELECT a.id, f.id AS file_id, f.original_name, f.content_type, f.size_bytes::text, u.name AS attached_by_name, a.attached_at
      FROM workslip_attachment a JOIN stored_file f ON f.id = a.file_id JOIN auth_user u ON u.id = a.attached_by
      WHERE a.workslip_id = ${ws.id} AND a.removed_at IS NULL ORDER BY a.attached_at`),
    tx.maybeOne<NonNullable<WorkslipDetail["approval"]>>(sql`
      SELECT u.name AS approved_by_name, a.approved_at, a.payee_name, a.assignment_type, a.unit_number, a.revision_no,
             a.customer_rate_id, a.payee_rate_id, a.driver_source
      FROM workslip_approval a JOIN auth_user u ON u.id = a.approved_by
      WHERE a.workslip_id = ${ws.id} AND a.superseded_at IS NULL`),
    ws.source_group_id
      ? tx.many<WorkslipDetail["sameSheet"][number]>(sql`
          SELECT id, number, status FROM workslip
          WHERE company_id = ${ctx.companyId} AND source_group_id = ${ws.source_group_id} AND id <> ${ws.id} ORDER BY number`)
      : Promise.resolve([]),
  ]);
  return { ...ws, current: revisions[0]!, revisions, events, attachments, approval, sameSheet };
}

/** Field-level differences between consecutive revisions, for the reviewer. */
export const REVIEW_FIELDS: Array<[keyof RevisionDisplay, string]> = [
  ["source", "Source"],
  ["ticket_issuer", "Ticket issuer"],
  ["ticket_number", "Ticket number"],
  ["internal_reference_reason", "Internal reference reason"],
  ["service_date", "Service date"],
  ["start_time", "Start"],
  ["end_date", "End date"],
  ["end_time", "End"],
  ["break_minutes", "Breaks (min)"],
  ["customer_name", "Customer"],
  ["job_name", "Job"],
  ["pickup", "Pickup"],
  ["dropoff", "Drop-off"],
  ["material_name", "Material"],
  ["unit_number", "Truck"],
  ["payee_name", "Driver or broker"],
  ["paper_driver_name", "Name on paper"],
  ["billing_basis", "Billing basis"],
  ["quantity", "Quantity"],
  ["unit_code", "Unit"],
  ["notes", "Notes"],
];

export function revisionChanges(prev: RevisionDisplay, next: RevisionDisplay) {
  const out: Array<{ label: string; from: string; to: string }> = [];
  for (const [key, label] of REVIEW_FIELDS) {
    const a = prev[key] ?? null;
    const b = next[key] ?? null;
    if (String(a ?? "") !== String(b ?? ""))
      out.push({ label, from: a === null ? "—" : String(a), to: b === null ? "—" : String(b) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Work register (F04): one query for the list, counts and CSV export.
// ---------------------------------------------------------------------------
export interface RegisterFilters {
  from?: string | null;
  to?: string | null;
  jobId?: string | null;
  customerId?: string | null;
  truckId?: string | null;
  driverId?: string | null;
  brokerId?: string | null;
  status?: string | null;
  q?: string | null;
  ownership?: "own" | "brokered" | null;
}

export interface RegisterRow {
  id: string;
  number: string;
  status: WorkslipStatus;
  service_date: string | null;
  ticket_issuer: string | null;
  ticket_number: string | null;
  customer_id: string | null;
  customer_name: string | null;
  job_name: string | null;
  truck_id: string | null;
  unit_number: string | null;
  assignment_type: "drivered" | "brokered" | null;
  payee_name: string | null;
  driver_id: string | null;
  broker_id: string | null;
  material_name: string | null;
  pickup: string | null;
  dropoff: string | null;
  billing_basis: BillingBasis | null;
  quantity: string | null;
  unit_code: string | null;
  hours: string | null;
  tonnes: string | null;
  loads: string | null;
  hours_mismatch: boolean;
  created_by_name: string;
  created_at: string;
  approved_by_name: string | null;
  approved_at: string | null;
  attachment_count: number;
}

const SORTS: Record<string, ReturnType<typeof sql>> = {
  number: sql`w.number`,
  service_date: sql`r.service_date`,
  customer: sql`c.name`,
  truck: sql`r.unit_number`,
  payee: sql`r.payee_name`,
  quantity: sql`r.normalized_quantity`,
  status: sql`w.status`,
};

function registerWhere(ctx: Ctx, f: RegisterFilters, includeStatus: boolean) {
  const pattern = likePattern(f.q);
  return sql`
    WHERE w.company_id = ${ctx.companyId}
      ${f.from ? sql`AND r.service_date >= ${f.from}` : sql.empty}
      ${f.to ? sql`AND r.service_date <= ${f.to}` : sql.empty}
      ${f.jobId && isUuid(f.jobId) ? sql`AND r.job_id = ${f.jobId}` : sql.empty}
      ${f.customerId && isUuid(f.customerId) ? sql`AND r.customer_id = ${f.customerId}` : sql.empty}
      ${f.truckId && isUuid(f.truckId) ? sql`AND r.truck_id = ${f.truckId}` : sql.empty}
      ${f.driverId && isUuid(f.driverId) ? sql`AND r.driver_id = ${f.driverId}` : sql.empty}
      ${f.brokerId && isUuid(f.brokerId) ? sql`AND r.broker_id = ${f.brokerId}` : sql.empty}
      ${f.ownership === "own" ? sql`AND r.assignment_type = 'drivered'` : f.ownership === "brokered" ? sql`AND r.assignment_type = 'brokered'` : sql.empty}
      ${includeStatus && f.status && f.status in STATUS_LABEL ? sql`AND w.status = ${f.status}` : sql.empty}
      ${
        pattern
          ? sql`AND (w.number ILIKE ${pattern} OR r.ticket_number ILIKE ${pattern} OR r.ticket_issuer ILIKE ${pattern}
               OR r.unit_number ILIKE ${pattern} OR r.payee_name ILIKE ${pattern} OR c.name ILIKE ${pattern})`
          : sql.empty
      }`;
}

const REGISTER_FROM = sql`
  FROM workslip w
  JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
  LEFT JOIN customer c ON c.id = r.customer_id`;

export async function listWorkslips(
  ctx: Ctx,
  f: RegisterFilters,
  opts: { sort?: string | null; dir?: string | null; limit?: number } = {},
  tx: Db = db(),
): Promise<RegisterRow[]> {
  const sortCol = SORTS[opts.sort ?? ""] ?? SORTS.service_date!;
  const dir = opts.dir === "asc" ? sql`ASC` : sql`DESC`;
  return tx.many<RegisterRow>(sql`
    SELECT w.id, w.number, w.status, r.service_date, r.ticket_issuer, r.ticket_number, r.customer_id, c.name AS customer_name,
      j.name AS job_name, r.truck_id, r.unit_number, r.assignment_type, r.payee_name, r.driver_id, r.broker_id,
      m.name AS material_name, coalesce(ps.name, r.pickup_location) AS pickup, coalesce(ds.name, r.dropoff_location) AS dropoff,
      r.billing_basis, r.quantity, u.code AS unit_code,
      CASE WHEN r.normalized_unit = 'h' THEN r.normalized_quantity END AS hours,
      CASE WHEN r.normalized_unit = 't' THEN r.normalized_quantity END AS tonnes,
      CASE WHEN r.normalized_unit = 'load' THEN r.normalized_quantity END AS loads,
      r.hours_mismatch, cu.name AS created_by_name, w.created_at, au.name AS approved_by_name, ap.approved_at,
      (SELECT count(*)::int FROM workslip_attachment a WHERE a.workslip_id = w.id AND a.removed_at IS NULL) AS attachment_count
    ${REGISTER_FROM}
    LEFT JOIN job j ON j.id = r.job_id
    LEFT JOIN material m ON m.id = r.material_id
    LEFT JOIN site ps ON ps.id = r.pickup_site_id
    LEFT JOIN site ds ON ds.id = r.dropoff_site_id
    LEFT JOIN unit_of_measure u ON u.id = r.unit_id
    LEFT JOIN auth_user cu ON cu.id = w.created_by
    LEFT JOIN workslip_approval ap ON ap.workslip_id = w.id AND ap.superseded_at IS NULL
    LEFT JOIN auth_user au ON au.id = ap.approved_by
    ${registerWhere(ctx, f, true)}
    ORDER BY ${sortCol} ${dir} NULLS LAST, w.number DESC
    ${opts.limit ? sql`LIMIT ${opts.limit}` : sql.empty}`);
}

export async function countWorkslipsByStatus(
  ctx: Ctx,
  f: RegisterFilters,
  tx: Db = db(),
): Promise<Record<WorkslipStatus, number>> {
  const rows = await tx.many<{ status: WorkslipStatus; n: number }>(sql`
    SELECT w.status, count(*)::int AS n ${REGISTER_FROM} ${registerWhere(ctx, f, false)} GROUP BY w.status`);
  const out: Record<WorkslipStatus, number> = {
    draft: 0,
    in_review: 0,
    needs_correction: 0,
    rejected: 0,
    approved: 0,
  };
  for (const r of rows) out[r.status] = r.n;
  return out;
}

/** Approved tickets not on a draft or issued invoice (live approvals only). */
export async function listApprovedUnbilled(ctx: Ctx, customerId: string, tx: Db = db()) {
  return tx.many<{ workslip_id: string; number: string; service_date: string; payee_name: string }>(sql`
    SELECT w.id AS workslip_id, w.number, ap.service_date, ap.payee_name
    FROM workslip_approval ap JOIN workslip w ON w.id = ap.workslip_id
    WHERE ap.company_id = ${ctx.companyId} AND ap.customer_id = ${customerId}
      AND ap.superseded_at IS NULL AND w.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM invoice_line l WHERE l.workslip_id = w.id AND l.status IN ('reserved', 'issued'))
    ORDER BY ap.service_date, w.number`);
}

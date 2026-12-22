import { createHash } from "node:crypto";
import { z } from "zod";
import { todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { AppError, conflict, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { parsePageGroups, pdfPages, prepareScan } from "@/server/scanFiles";
import {
  deleteStoredFileQuietly,
  prepareGenerated,
  readStoredFile,
  writeStoredFile,
  type PreparedFile,
} from "@/server/storage";
import { checkbox, optInt, optText, parseInput, revisionField } from "@/server/validation";
import { apiKeyProblem, getApiKeyState } from "./apiKeys";
import { isUuid } from "./common";
import type { FieldSuggestion } from "./scanCompare";
import type { ScanFlag } from "./scanMatching";
import type { FieldKey } from "./scanReading";
import {
  attachStoredFileInTx,
  createScannedDraft,
  findDuplicates,
  type EntryInput,
  type WorkslipStatus,
} from "./workslips";

/**
 * v1.1 · Office scanning (S01–S04). A scan is a stored file; with AI reading on, a background
 * worker reads it (see scanWorker.ts) and makes one draft workslip per ticket found. Without AI,
 * or when reading fails, the office splits the file into tickets by hand and fills each draft in
 * beside the image. Nothing here approves work or touches money.
 */

export type ScanStatus = "queued" | "reading" | "ready" | "failed" | "manual" | "duplicate_file" | "closed";

export const SCAN_STATUS_LABEL: Record<ScanStatus, string> = {
  queued: "Waiting to be read",
  reading: "Being read",
  ready: "Drafts to check",
  failed: "Reading failed",
  manual: "Split by hand",
  duplicate_file: "Same file as before",
  closed: "Closed",
};

// ---------------------------------------------------------------------------
// Capture settings
// ---------------------------------------------------------------------------
export interface ScanSettings {
  ai_enabled: boolean;
  data_approved_at: string | null;
  data_approved_by_name: string | null;
  data_approval_note: string | null;
  monthly_budget_cents: number | null;
  max_pages: number;
  revision: number;
}

export async function getScanSettings(ctx: Pick<Ctx, "companyId">, tx: Db = db()): Promise<ScanSettings> {
  const row = await tx.maybeOne<ScanSettings>(sql`
    SELECT s.ai_enabled, s.data_approved_at, u.name AS data_approved_by_name, s.data_approval_note,
           s.monthly_budget_cents, s.max_pages, s.revision
    FROM scan_settings s LEFT JOIN auth_user u ON u.id = s.data_approved_by
    WHERE s.company_id = ${ctx.companyId}`);
  return (
    row ?? {
      ai_enabled: false,
      data_approved_at: null,
      data_approved_by_name: null,
      data_approval_note: null,
      monthly_budget_cents: null,
      max_pages: 60,
      revision: 0,
    }
  );
}

const settingsSchema = z.object({
  ai_enabled: checkbox,
  approve_data: checkbox,
  data_approval_note: optText(500),
  monthly_budget: z.preprocess(
    (v) => (typeof v === "string" ? v.replace(/[$,\s]/g, "") : v),
    z
      .string()
      .regex(/^(\d{1,6}(\.\d{1,2})?)?$/, {
        error: "Enter dollars, for example 25 or 25.50, or leave it empty.",
      })
      .optional()
      .transform((v) => (v ? Math.round(Number(v) * 100) : null)),
  ),
  max_pages: optInt(1, 300),
  // 0 while the company has never saved these settings.
  revision: z.preprocess(
    (v) => Number(v),
    z.number({ error: "Reload the page and try again." }).int().min(0),
  ),
});

export async function updateScanSettings(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(settingsSchema, input);
  return withTx(async (tx) => {
    const current = await getScanSettings(ctx, tx);
    if (current.revision !== data.revision) {
      throw conflict("Someone changed these settings after you opened them. Reload to see the latest.");
    }
    const approvedNow = data.approve_data && !current.data_approved_at;
    // The row sent must satisfy the table's checks by itself, so it carries any earlier approval.
    const approvedAt = current.data_approved_at ?? (approvedNow ? new Date().toISOString() : null);
    const approvedBy = current.data_approved_at ? null : approvedNow ? ctx.userId : null;
    if (data.ai_enabled && !current.data_approved_at && !data.approve_data) {
      throw validation("Confirm how ticket images are handled before turning on AI reading.", {
        approve_data: "Tick this to confirm, or leave AI reading off.",
      });
    }
    if (data.ai_enabled && !current.ai_enabled) {
      // Scans are read with the company's own key, so it has to be there (and usable) first.
      const problem = apiKeyProblem(await getApiKeyState(ctx, tx));
      if (problem)
        throw validation(`${problem} Add the key under "Anthropic API key" first, then turn on AI reading.`, {
          ai_enabled: "Add the company's API key first.",
        });
    }
    await tx.exec(sql`
      INSERT INTO scan_settings (company_id, ai_enabled, data_approved_at, data_approved_by, data_approval_note,
        monthly_budget_cents, max_pages, updated_by)
      VALUES (${ctx.companyId}, ${data.ai_enabled}, ${approvedAt},
        ${approvedBy}, ${approvedNow ? data.data_approval_note : null},
        ${data.monthly_budget}, ${data.max_pages ?? 60}, ${ctx.userId})
      ON CONFLICT (company_id) DO UPDATE SET
        ai_enabled = EXCLUDED.ai_enabled,
        data_approved_at = coalesce(scan_settings.data_approved_at, EXCLUDED.data_approved_at),
        data_approved_by = coalesce(scan_settings.data_approved_by, EXCLUDED.data_approved_by),
        data_approval_note = coalesce(scan_settings.data_approval_note, EXCLUDED.data_approval_note),
        monthly_budget_cents = EXCLUDED.monthly_budget_cents,
        max_pages = EXCLUDED.max_pages,
        revision = scan_settings.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.settings_updated",
      entityType: "scan_settings",
      entityId: ctx.companyId,
      details: {
        ai_enabled: data.ai_enabled,
        data_approved: approvedNow || Boolean(current.data_approved_at),
        monthly_budget_cents: data.monthly_budget,
        max_pages: data.max_pages ?? 60,
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Worker status: is reading running, and with what?
// ---------------------------------------------------------------------------
export interface WorkerStatus {
  reader: "anthropic" | "fake" | "none";
  model: string | null;
  note: string | null;
  last_seen_at: string;
  fresh: boolean;
}

export async function workerStatus(tx: Db = db()): Promise<WorkerStatus | null> {
  const row = await tx.maybeOne<Omit<WorkerStatus, "fresh"> & { age: number }>(sql`
    SELECT reader, model, note, last_seen_at, extract(epoch FROM now() - last_seen_at)::int AS age
    FROM scan_worker ORDER BY (reader <> 'none') DESC, last_seen_at DESC LIMIT 1`);
  if (!row) return null;
  const { age, ...rest } = row;
  return { ...rest, fresh: age < 120 };
}

/** What happens to a new scan right now, in plain words. */
export async function readingState(ctx: Ctx, tx: Db = db()) {
  const [settings, worker, month, apiKey] = await Promise.all([
    getScanSettings(ctx, tx),
    workerStatus(tx),
    monthCost(ctx, tx),
    getApiKeyState(ctx, tx),
  ]);
  const overBudget =
    settings.monthly_budget_cents !== null && month >= settings.monthly_budget_cents * 10_000;
  const keyProblem = apiKeyProblem(apiKey);
  let message: string;
  if (!settings.ai_enabled)
    message = "AI reading is off. Scans are stored and you split them into tickets by hand.";
  else if (overBudget) message = "This month's reading budget is used up. New scans are split by hand.";
  else if (keyProblem) message = `AI reading is on, but scans cannot be read: ${keyProblem}`;
  else if (!worker || !worker.fresh)
    message = "AI reading is on, but the scan worker is not running. Scans wait until it starts.";
  else if (worker.reader === "none")
    message = `AI reading is on, but the worker cannot read: ${worker.note ?? "no reader set up"}.`;
  else
    message =
      "AI reading is on. Each scan is read twice, independently, and every ticket becomes a draft to check.";
  return {
    settings,
    worker,
    apiKey,
    monthCostMicroUsd: month,
    overBudget,
    willRead: settings.ai_enabled && !overBudget && !keyProblem,
    readerWorking: Boolean(worker?.fresh && worker.reader !== "none"),
    message,
  };
}

/** Estimated reading cost this calendar month (company time), in millionths of a US dollar. */
export async function monthCost(ctx: Pick<Ctx, "companyId" | "timezone">, tx: Db = db()): Promise<number> {
  const month = `${todayIn(ctx.timezone).slice(0, 7)}-01`;
  const row = await tx.one<{ cost: string }>(sql`
    SELECT coalesce(sum(cost_microusd), 0)::text AS cost FROM scan_reading
    WHERE company_id = ${ctx.companyId} AND (started_at AT TIME ZONE ${ctx.timezone})::date >= ${month}::date`);
  return Number(row.cost);
}

// ---------------------------------------------------------------------------
// S01 · Intake
// ---------------------------------------------------------------------------
async function nextScanNumber(tx: Db, companyId: string): Promise<string> {
  await tx.exec(sql`
    INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
    VALUES (${companyId}, 'scan', 'SC-', 1001, 4) ON CONFLICT (company_id, kind) DO NOTHING`);
  const row = await tx.one<{ prefix: string; n: string; pad: number }>(sql`
    UPDATE document_sequence SET next_value = next_value + 1
    WHERE company_id = ${companyId} AND kind = 'scan'
    RETURNING prefix, (next_value - 1)::text AS n, pad`);
  return `${row.prefix}${row.n.padStart(row.pad, "0")}`;
}

async function insertFile(tx: Db, ctx: Ctx, f: PreparedFile) {
  await tx.exec(sql`
    INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
    VALUES (${f.fileId}, ${ctx.companyId}, ${f.storageKey}, ${f.originalName}, ${f.contentType}, ${f.sizeBytes},
            ${f.sha256}, ${ctx.userId})`);
  await writeStoredFile(f.storageKey, f.bytes);
}

const submitSchema = z.object({
  rotation: z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? 0 : Number(v)),
    z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)], { error: "Choose a rotation." }),
  ),
  capture: z.preprocess((v) => (v === "camera" ? "camera" : "upload"), z.enum(["upload", "camera"])),
  note: optText(300),
  // Set after the person confirmed they want an identical file uploaded and read again.
  allow_duplicate: checkbox,
});

/** An identical file is already in the app: the person is asked before it is uploaded again. */
export interface DuplicateFile {
  scan: { id: string; number: string } | null;
  workslips: string[];
}

export function duplicateOf(err: unknown): DuplicateFile | null {
  return err instanceof AppError && err.details?.duplicate ? (err.details.duplicate as DuplicateFile) : null;
}

export interface SubmittedScan {
  id: string;
  number: string;
  status: ScanStatus;
}

/**
 * Stores the original and its working copy, checks for an identical earlier file and queues the
 * scan for reading when AI reading is on. A retried upload returns the first result.
 */
export async function submitScan(
  ctx: Ctx,
  input: {
    name: string;
    bytes: Buffer;
    rotation?: unknown;
    capture?: unknown;
    note?: unknown;
    allow_duplicate?: unknown;
  },
  opts: { requestKey?: string | null } = {},
): Promise<SubmittedScan> {
  requirePermission(ctx, "workslip.enter");
  const data = parseInput(submitSchema, input);
  const prepared = await prepareScan(ctx.companyId, { name: input.name, bytes: input.bytes }, data.rotation);
  return withTx((tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "scan.submit",
        requestKey: opts.requestKey,
        body: {
          sha256: prepared.original.sha256,
          rotation: data.rotation,
          capture: data.capture,
          note: data.note,
          allow_duplicate: data.allow_duplicate,
        },
        actor: ctx.userId,
      },
      async () => {
        const settings = await getScanSettings(ctx, tx);
        const hashes = [...new Set([prepared.original.sha256, prepared.work.sha256])];
        const earlier = await tx.maybeOne<{ id: string; number: string }>(sql`
          SELECT s.id, s.number FROM scan_submission s
          JOIN stored_file f ON f.id = s.file_id OR f.id = s.work_file_id
          WHERE s.company_id = ${ctx.companyId} AND f.sha256 = ANY(${hashes}::text[])
          ORDER BY s.created_at LIMIT 1`);
        const onTickets = await tx.many<{ number: string }>(sql`
          SELECT DISTINCT w.number FROM stored_file f
          JOIN workslip_attachment a ON a.file_id = f.id AND a.removed_at IS NULL
          JOIN workslip w ON w.id = a.workslip_id
          WHERE f.company_id = ${ctx.companyId} AND f.sha256 = ANY(${hashes}::text[]) ORDER BY w.number LIMIT 20`);
        const month = await monthCost(ctx, tx);
        const keyProblem = settings.ai_enabled ? apiKeyProblem(await getApiKeyState(ctx, tx)) : null;
        const overBudget =
          settings.monthly_budget_cents !== null && month >= settings.monthly_budget_cents * 10_000;
        if ((earlier || onTickets.length > 0) && !data.allow_duplicate) {
          // Nothing is stored: the person is asked first, and can upload it again on purpose.
          const where = [
            earlier ? `was uploaded before as ${earlier.number}` : null,
            onTickets.length ? `is attached to ${onTickets.map((t) => t.number).join(", ")}` : null,
          ]
            .filter(Boolean)
            .join(" and ");
          throw new AppError("conflict", `This exact file ${where}. Upload it again anyway?`, undefined, {
            duplicate: {
              scan: earlier ? { id: earlier.id, number: earlier.number } : null,
              workslips: onTickets.map((t) => t.number),
            } satisfies DuplicateFile,
          });
        }
        let status: ScanStatus;
        let error: string | null = null;
        if (!settings.ai_enabled) status = "manual";
        else if (overBudget) {
          status = "manual";
          error = "This month's reading budget is used up, so this scan was not read. Split it by hand.";
        } else if (keyProblem) {
          status = "manual";
          error = `${keyProblem} This scan was not read. Split it by hand.`;
        } else if (prepared.pageCount > settings.max_pages) {
          status = "manual";
          error = `This file has ${prepared.pageCount} pages; the limit for reading is ${settings.max_pages}. Split it by hand, or upload it in smaller files.`;
        } else status = "queued";

        const number = await nextScanNumber(tx, ctx.companyId);
        await insertFile(tx, ctx, prepared.original);
        if (prepared.work !== prepared.original) await insertFile(tx, ctx, prepared.work);
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO scan_submission (company_id, number, capture, status, file_id, work_file_id, work_kind, page_count,
            rotation, same_file_as, same_file_workslips, ai_requested, note, error, uploaded_by)
          VALUES (${ctx.companyId}, ${number}, ${data.capture}, ${status}, ${prepared.original.fileId},
            ${prepared.work.fileId}, ${prepared.kind}, ${prepared.pageCount}, ${data.rotation}, ${earlier?.id ?? null},
            ${onTickets.map((t) => t.number)}::text[], ${settings.ai_enabled}, ${data.note}, ${error}, ${ctx.userId})
          RETURNING id`);
        if (status === "queued") {
          await tx.exec(sql`
            INSERT INTO scan_job (company_id, submission_id, requested_by) VALUES (${ctx.companyId}, ${row.id}, ${ctx.userId})`);
        }
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "scan.submitted",
          entityType: "scan_submission",
          entityId: row.id,
          details: {
            number,
            file: prepared.original.originalName,
            pages: prepared.pageCount,
            status,
            same_file_as: earlier?.number ?? null,
            uploaded_again: Boolean(earlier || onTickets.length),
          },
        });
        return { id: row.id, number, status };
      },
    ),
  );
}

// ---------------------------------------------------------------------------
// Lists and detail
// ---------------------------------------------------------------------------
export interface ScanRow {
  id: string;
  number: string;
  status: ScanStatus;
  capture: "upload" | "camera";
  work_kind: "pdf" | "image";
  page_count: number;
  created_at: string;
  error: string | null;
  original_name: string;
  uploaded_by_name: string;
  drafts: number;
  open_drafts: number;
  flagged: number;
  job_status: string | null;
  job_attempts: number | null;
}

export type ScanView = "to_check" | "in_progress" | "done" | "all";

/** Where a scan belongs in the list: still to do, being read, or done. */
export function scanView(r: Pick<ScanRow, "status" | "open_drafts">): Exclude<ScanView, "all"> {
  if (r.status === "queued" || r.status === "reading") return "in_progress";
  if (r.status === "closed" || (r.status === "ready" && r.open_drafts === 0)) return "done";
  return "to_check";
}

export async function listScans(ctx: Ctx, tx: Db = db()): Promise<ScanRow[]> {
  requirePermission(ctx, "workslip.enter");
  return tx.many<ScanRow>(sql`
    SELECT s.id, s.number, s.status, s.capture, s.work_kind, s.page_count, s.created_at, s.error,
      f.original_name, u.name AS uploaded_by_name,
      (SELECT count(*)::int FROM scan_ticket t WHERE t.submission_id = s.id AND t.status = 'draft_created') AS drafts,
      (SELECT count(*)::int FROM scan_ticket t JOIN workslip w ON w.id = t.workslip_id
        WHERE t.submission_id = s.id AND t.status = 'draft_created' AND w.status IN ('draft', 'needs_correction')) AS open_drafts,
      (SELECT count(*)::int FROM scan_ticket t
        WHERE t.submission_id = s.id AND t.status = 'draft_created'
          AND jsonb_path_exists(t.flags, '$[*] ? (@.level == "err" || @.level == "warn")')) AS flagged,
      j.status AS job_status, j.attempts AS job_attempts
    FROM scan_submission s
    JOIN stored_file f ON f.id = s.file_id
    JOIN auth_user u ON u.id = s.uploaded_by
    LEFT JOIN LATERAL (
      SELECT status, attempts FROM scan_job WHERE submission_id = s.id ORDER BY created_at DESC LIMIT 1
    ) j ON true
    WHERE s.company_id = ${ctx.companyId}
    ORDER BY s.created_at DESC, s.number DESC
    LIMIT 1000`);
}

export interface ScanTicketRow {
  id: string;
  seq: number;
  pages: number[];
  region: string | null;
  origin: "reading" | "manual";
  agreement: "both" | "one_reader" | "manual";
  suggestion: {
    fields?: Partial<Record<FieldKey, FieldSuggestion>>;
    entry?: Record<string, unknown>;
    dropped?: Array<{ field: string; message: string }>;
  };
  flags: ScanFlag[];
  file_id: string | null;
  status: "draft_created" | "skipped" | "superseded";
  skip_reason: string | null;
  workslip_id: string | null;
  workslip_number: string | null;
  workslip_status: WorkslipStatus | null;
  ticket_number: string | null;
  unit_number: string | null;
}

export interface ScanDetail {
  id: string;
  number: string;
  status: ScanStatus;
  capture: "upload" | "camera";
  work_kind: "pdf" | "image";
  page_count: number;
  rotation: number;
  file_id: string;
  work_file_id: string;
  original_name: string;
  original_type: string;
  original_size: string;
  same_file_as: string | null;
  same_file_number: string | null;
  same_file_workslips: string[];
  ai_requested: boolean;
  note: string | null;
  error: string | null;
  reading_note: string | null;
  tickets_found: number | null;
  uploaded_by_name: string;
  created_at: string;
  closed_at: string | null;
  close_reason: string | null;
  revision: number;
  tickets: ScanTicketRow[];
  job: {
    status: string;
    attempts: number;
    max_attempts: number;
    run_after: string;
    last_error: string | null;
  } | null;
  readings: Array<{
    attempt: number;
    reader: "a" | "b";
    first_page: number;
    last_page: number;
    provider: string;
    model: string | null;
    status: string;
    error: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_microusd: string | null;
    seconds: number;
  }>;
}

export async function getScan(ctx: Ctx, id: string, tx: Db = db()): Promise<ScanDetail> {
  requirePermission(ctx, "workslip.enter");
  if (!isUuid(id)) throw notFound("Scan");
  const s = await tx.maybeOne<Omit<ScanDetail, "tickets" | "job" | "readings">>(sql`
    SELECT s.id, s.number, s.status, s.capture, s.work_kind, s.page_count, s.rotation, s.file_id, s.work_file_id,
      f.original_name, f.content_type AS original_type, f.size_bytes::text AS original_size,
      s.same_file_as, e.number AS same_file_number, s.same_file_workslips, s.ai_requested, s.note, s.error,
      s.reading_note, s.tickets_found, u.name AS uploaded_by_name, s.created_at, s.closed_at, s.close_reason, s.revision
    FROM scan_submission s
    JOIN stored_file f ON f.id = s.file_id
    JOIN auth_user u ON u.id = s.uploaded_by
    LEFT JOIN scan_submission e ON e.id = s.same_file_as
    WHERE s.id = ${id} AND s.company_id = ${ctx.companyId}`);
  if (!s) throw notFound("Scan");
  const [tickets, job, readings] = await Promise.all([
    tx.many<ScanTicketRow>(sql`
      SELECT t.id, t.seq, t.pages, t.region, t.origin, t.agreement, t.suggestion, t.flags, t.file_id, t.status,
        t.skip_reason, t.workslip_id, w.number AS workslip_number, w.status AS workslip_status,
        r.ticket_number, r.unit_number
      FROM scan_ticket t
      LEFT JOIN workslip w ON w.id = t.workslip_id
      LEFT JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
      WHERE t.submission_id = ${s.id} ORDER BY t.seq`),
    tx.maybeOne<NonNullable<ScanDetail["job"]>>(sql`
      SELECT status, attempts, max_attempts, run_after, last_error FROM scan_job
      WHERE submission_id = ${s.id} ORDER BY created_at DESC LIMIT 1`),
    tx.many<ScanDetail["readings"][number]>(sql`
      SELECT attempt, reader, first_page, last_page, provider, model, status, error, input_tokens, output_tokens,
        cost_microusd::text, round(extract(epoch FROM finished_at - started_at))::int AS seconds
      FROM scan_reading WHERE submission_id = ${s.id} ORDER BY started_at, reader`),
  ]);
  return { ...s, tickets, job, readings };
}

/** The scan a draft came from, its pages and the reading, for the side-by-side check (S03). */
export interface ScanOrigin {
  ticket: ScanTicketRow;
  submission_id: string;
  submission_number: string;
  page_count: number;
  work_kind: "pdf" | "image";
  work_file_id: string;
  original_file_id: string;
  ticket_file_type: string | null;
  /** Other drafts from the same scan that are still open, in order, for "next ticket". */
  siblings: Array<{ workslip_id: string; number: string; seq: number; status: WorkslipStatus }>;
}

export async function scanOrigin(ctx: Ctx, workslipId: string, tx: Db = db()): Promise<ScanOrigin | null> {
  if (!isUuid(workslipId)) return null;
  const row = await tx.maybeOne<{ ticket_id: string; submission_id: string }>(sql`
    SELECT t.id AS ticket_id, t.submission_id FROM workslip w JOIN scan_ticket t ON t.id = w.scan_ticket_id
    WHERE w.id = ${workslipId} AND w.company_id = ${ctx.companyId}`);
  if (!row) return null;
  const [s, ticket, siblings] = await Promise.all([
    tx.one<{
      number: string;
      page_count: number;
      work_kind: "pdf" | "image";
      work_file_id: string;
      file_id: string;
    }>(sql`
      SELECT number, page_count, work_kind, work_file_id, file_id FROM scan_submission WHERE id = ${row.submission_id}`),
    tx.one<ScanTicketRow & { file_type: string | null }>(sql`
      SELECT t.id, t.seq, t.pages, t.region, t.origin, t.agreement, t.suggestion, t.flags, t.file_id, t.status,
        t.skip_reason, t.workslip_id, w.number AS workslip_number, w.status AS workslip_status,
        r.ticket_number, r.unit_number, f.content_type AS file_type
      FROM scan_ticket t
      LEFT JOIN workslip w ON w.id = t.workslip_id
      LEFT JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
      LEFT JOIN stored_file f ON f.id = t.file_id
      WHERE t.id = ${row.ticket_id}`),
    tx.many<ScanOrigin["siblings"][number]>(sql`
      SELECT w.id AS workslip_id, w.number, t.seq, w.status FROM scan_ticket t JOIN workslip w ON w.id = t.workslip_id
      WHERE t.submission_id = ${row.submission_id} AND t.status = 'draft_created' ORDER BY t.seq`),
  ]);
  const { file_type, ...t } = ticket;
  return {
    ticket: t,
    submission_id: row.submission_id,
    submission_number: s.number,
    page_count: s.page_count,
    work_kind: s.work_kind,
    work_file_id: s.work_file_id,
    original_file_id: s.file_id,
    ticket_file_type: file_type,
    siblings,
  };
}

// ---------------------------------------------------------------------------
// Tickets: files and drafts (used by hand splitting and by the worker)
// ---------------------------------------------------------------------------

/** One group per page of a scan: tickets on the same sheet share it (see findDuplicates). */
export function pageGroupId(submissionId: string, page: number): string {
  const h = createHash("sha1").update(`scan-page:${submissionId}:${page}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(
    (parseInt(h.slice(16, 18), 16) & 0x3f) |
    0x80
  )
    .toString(16)
    .padStart(2, "0")}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export function pagesLabel(pages: number[]): string {
  if (pages.length === 1) return `page ${pages[0]}`;
  const sorted = [...pages].sort((a, b) => a - b);
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1]! + 1);
  return contiguous ? `pages ${sorted[0]}–${sorted[sorted.length - 1]}` : `pages ${sorted.join(", ")}`;
}

export interface SubmissionForTickets {
  id: string;
  number: string;
  work_kind: "pdf" | "image";
  page_count: number;
  work_file_id: string;
  work_storage_key: string;
}

/** Builds (and caches per page set) the file attached to each ticket's draft. */
export function ticketFiles(tx: Db, ctx: Ctx, sub: SubmissionForTickets) {
  const cache = new Map<string, string>();
  let work: Buffer | null = null;
  return async (pages: number[]): Promise<string> => {
    if (sub.work_kind === "image" || sub.page_count === 1) return sub.work_file_id;
    const key = pages.join(",");
    const hit = cache.get(key);
    if (hit) return hit;
    work ??= await readStoredFile(sub.work_storage_key);
    const bytes = await pdfPages(work, pages);
    const f = prepareGenerated(
      ctx.companyId,
      bytes,
      `${sub.number} ${pagesLabel(pages)}.pdf`,
      "application/pdf",
    );
    await insertFile(tx, ctx, f);
    cache.set(key, f.fileId);
    return f.fileId;
  };
}

/** Creates the draft for one ticket and records the ticket against the scan. */
export async function addScanTicket(
  tx: Db,
  ctx: Ctx,
  sub: SubmissionForTickets,
  t: {
    seq: number;
    pages: number[];
    region: string | null;
    origin: "reading" | "manual";
    agreement: "both" | "one_reader" | "manual";
    entry: EntryInput;
    suggestion: ScanTicketRow["suggestion"];
    flags: ScanFlag[];
    fileId: string;
    attempt: number | null;
  },
): Promise<{ workslipId: string; number: string }> {
  const draft = await createScannedDraft(tx, ctx, {
    entry: t.entry,
    groupId: pageGroupId(sub.id, t.pages[0]!),
    fileId: t.fileId,
    changeNote:
      t.origin === "reading"
        ? `Suggested by reading scan ${sub.number} (${pagesLabel(t.pages)})`
        : `From scan ${sub.number} (${pagesLabel(t.pages)}), split by hand`,
    details: { from_scan: sub.number, pages: t.pages },
  });
  const duplicates = await findDuplicates(tx, ctx, draft.id);
  const flags = [
    ...t.flags,
    ...draft.dropped.map<ScanFlag>((d) => ({
      field: "ticket",
      level: "warn",
      message: `Not filled in: ${d.message}`,
    })),
    ...duplicates.slice(0, 3).map<ScanFlag>((d) => ({
      field: "ticket",
      level: "err",
      message:
        d.match_type === "same_reference"
          ? `${d.number} already has this ticket number. If this scan is the same ticket, attach the scan to ${d.number} and mark this draft as a duplicate.`
          : `${d.number} has the same date, truck, customer and job. Check whether it is the same work.`,
    })),
  ];
  const row = await tx.one<{ id: string }>(sql`
    INSERT INTO scan_ticket (company_id, submission_id, seq, pages, region, origin, agreement, suggestion, flags,
      file_id, workslip_id, status, reading_attempt, created_by)
    VALUES (${ctx.companyId}, ${sub.id}, ${t.seq}, ${t.pages}::int[], ${t.region}, ${t.origin}, ${t.agreement},
      ${JSON.stringify({ ...t.suggestion, dropped: draft.dropped })}::jsonb, ${JSON.stringify(flags)}::jsonb,
      ${t.fileId}, ${draft.id}, 'draft_created', ${t.attempt}, ${ctx.userId})
    RETURNING id`);
  await tx.exec(sql`UPDATE workslip SET scan_ticket_id = ${row.id} WHERE id = ${draft.id}`);
  return { workslipId: draft.id, number: draft.number };
}

async function lockSubmission(tx: Db, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw notFound("Scan");
  const s = await tx.maybeOne<
    SubmissionForTickets & { status: ScanStatus; revision: number; uploaded_by: string }
  >(sql`
    SELECT s.id, s.number, s.status, s.work_kind, s.page_count, s.work_file_id, f.storage_key AS work_storage_key,
      s.revision, s.uploaded_by
    FROM scan_submission s JOIN stored_file f ON f.id = s.work_file_id
    WHERE s.id = ${id} AND s.company_id = ${ctx.companyId} FOR UPDATE OF s`);
  if (!s) throw notFound("Scan");
  return s;
}

async function cancelOpenJobs(tx: Db, submissionId: string, why: string) {
  await tx.exec(sql`
    UPDATE scan_job SET status = 'cancelled', finished_at = now(), last_error = ${why}
    WHERE submission_id = ${submissionId} AND status IN ('queued', 'retry')`);
}

const splitSchema = z.object({
  mode: z.enum(["each_page", "pages", "count"], { error: "Choose how to split the scan." }),
  pages: optText(500),
  count: optInt(1, 20),
  revision: revisionField,
});

/**
 * S03 without AI: one draft per ticket, split by hand. A PDF is split by page ("1, 2-3, 4"; a page
 * listed twice holds two tickets); a photo becomes as many drafts as there are tickets on it.
 */
export async function splitScanByHand(
  ctx: Ctx,
  id: string,
  input: Record<string, unknown>,
  opts: { requestKey?: string | null } = {},
): Promise<{ created: Array<{ workslipId: string; number: string }> }> {
  requirePermission(ctx, "workslip.enter");
  const data = parseInput(splitSchema, input);
  return withTx(async (tx) => {
    const sub = await lockSubmission(tx, ctx, id);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "scan.split",
        requestKey: opts.requestKey,
        body: { id, ...data },
        actor: ctx.userId,
      },
      async () => {
        if (sub.revision !== data.revision)
          throw conflict(`${sub.number} changed after you opened it. Reload to see the latest.`);
        if (sub.status === "reading")
          throw validation("This scan is being read right now. Wait a moment, then reload.");
        if (sub.status === "closed") throw validation("This scan is closed. Reopen it first.");
        let groups: number[][];
        if (sub.work_kind === "image" || data.mode === "count") {
          const n = data.count ?? 1;
          groups = Array.from({ length: n }, () => [1]);
        } else if (data.mode === "each_page") {
          groups = Array.from({ length: sub.page_count }, (_, i) => [i + 1]);
        } else {
          const parsed = parsePageGroups(data.pages ?? "", sub.page_count);
          if (typeof parsed === "string") throw validation(parsed, { pages: parsed });
          groups = parsed;
        }
        await cancelOpenJobs(tx, sub.id, "Split by hand");
        const max = await tx.one<{ n: number }>(sql`
          SELECT coalesce(max(seq), 0)::int AS n FROM scan_ticket WHERE submission_id = ${sub.id}`);
        const fileFor = ticketFiles(tx, ctx, sub);
        const created: Array<{ workslipId: string; number: string }> = [];
        let seq = max.n;
        for (const pages of groups) {
          seq += 1;
          created.push(
            await addScanTicket(tx, ctx, sub, {
              seq,
              pages,
              region: null,
              origin: "manual",
              agreement: "manual",
              entry: { source: "paper_ticket" },
              suggestion: {},
              flags: [],
              fileId: await fileFor(pages),
              attempt: null,
            }),
          );
        }
        await tx.exec(sql`
          UPDATE scan_submission SET status = 'ready', revision = revision + 1, updated_at = now()
          WHERE id = ${sub.id}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "scan.split_by_hand",
          entityType: "scan_submission",
          entityId: sub.id,
          details: { number: sub.number, tickets: created.map((c) => c.number), pages: groups },
        });
        return { created };
      },
    );
  });
}

/**
 * Queue a scan to be read (again). Drafts already made from it are kept exactly as people left
 * them; the new reading only adds tickets that do not have a draft yet.
 */
export async function readScanAgain(ctx: Ctx, id: string, input: { revision: unknown }) {
  requirePermission(ctx, "workslip.enter");
  const expected = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const sub = await lockSubmission(tx, ctx, id);
    if (sub.revision !== expected)
      throw conflict(`${sub.number} changed after you opened it. Reload to see the latest.`);
    const state = await readingState(ctx, tx);
    if (!state.settings.ai_enabled)
      throw validation("AI reading is off. Turn it on in Settings → Scanning first.");
    if (state.overBudget)
      throw validation("This month's reading budget is used up. Raise it in Settings → Scanning.");
    const keyProblem = apiKeyProblem(state.apiKey);
    if (keyProblem) throw validation(keyProblem);
    if (sub.status === "queued" || sub.status === "reading")
      throw validation("This scan is already waiting to be read.");
    if (sub.status === "closed") throw validation("This scan is closed. Reopen it first.");
    if (sub.page_count > state.settings.max_pages)
      throw validation(
        `This file has ${sub.page_count} pages; the limit for reading is ${state.settings.max_pages}.`,
      );
    await tx.exec(sql`
      INSERT INTO scan_job (company_id, submission_id, requested_by) VALUES (${ctx.companyId}, ${sub.id}, ${ctx.userId})`);
    await tx.exec(sql`
      UPDATE scan_submission SET status = 'queued', error = NULL, ai_requested = true, revision = revision + 1,
        updated_at = now() WHERE id = ${sub.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.read_requested",
      entityType: "scan_submission",
      entityId: sub.id,
      details: { number: sub.number },
    });
  });
}

export async function closeScan(ctx: Ctx, id: string, input: { reason: unknown; revision: unknown }) {
  requirePermission(ctx, "workslip.enter");
  const data = parseInput(z.object({ reason: optText(300), revision: revisionField }), input);
  return withTx(async (tx) => {
    const sub = await lockSubmission(tx, ctx, id);
    if (sub.revision !== data.revision)
      throw conflict(`${sub.number} changed after you opened it. Reload to see the latest.`);
    if (sub.status === "reading")
      throw validation("This scan is being read right now. Wait a moment, then reload.");
    if (sub.status === "closed") return;
    await cancelOpenJobs(tx, sub.id, "Closed");
    await tx.exec(sql`
      UPDATE scan_submission SET status = 'closed', closed_at = now(), closed_by = ${ctx.userId},
        close_reason = ${data.reason}, revision = revision + 1, updated_at = now()
      WHERE id = ${sub.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.closed",
      entityType: "scan_submission",
      entityId: sub.id,
      reason: data.reason,
      details: { number: sub.number },
    });
  });
}

export async function reopenScan(ctx: Ctx, id: string, input: { revision: unknown }) {
  requirePermission(ctx, "workslip.enter");
  const expected = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const sub = await lockSubmission(tx, ctx, id);
    if (sub.revision !== expected)
      throw conflict(`${sub.number} changed after you opened it. Reload to see the latest.`);
    if (sub.status !== "closed") return;
    const tickets = await tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM scan_ticket WHERE submission_id = ${sub.id} AND status = 'draft_created'`);
    await tx.exec(sql`
      UPDATE scan_submission SET status = ${tickets.n > 0 ? "ready" : "manual"}, closed_at = NULL, closed_by = NULL,
        close_reason = NULL, revision = revision + 1, updated_at = now()
      WHERE id = ${sub.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.reopened",
      entityType: "scan_submission",
      entityId: sub.id,
      details: { number: sub.number },
    });
  });
}

// ---------------------------------------------------------------------------
// Deleting a scan
// ---------------------------------------------------------------------------

/**
 * Workslips that depend on a scan: drafts made from it, and workslips its files are attached to.
 * Their pages are the evidence for those tickets, so while there are any the scan is kept.
 */
export async function scanDeleteBlockers(ctx: Pick<Ctx, "companyId">, id: string, tx: Db = db()) {
  const rows = await tx.many<{ number: string }>(sql`
    WITH files AS (
      SELECT s.file_id AS id FROM scan_submission s WHERE s.id = ${id} AND s.company_id = ${ctx.companyId}
      UNION SELECT s.work_file_id FROM scan_submission s WHERE s.id = ${id} AND s.company_id = ${ctx.companyId}
      UNION SELECT t.file_id FROM scan_ticket t WHERE t.submission_id = ${id} AND t.file_id IS NOT NULL
    )
    SELECT DISTINCT w.number FROM workslip w
    WHERE w.company_id = ${ctx.companyId} AND (
      w.id IN (SELECT t.workslip_id FROM scan_ticket t WHERE t.submission_id = ${id})
      OR w.scan_ticket_id IN (SELECT t.id FROM scan_ticket t WHERE t.submission_id = ${id})
      OR w.id IN (SELECT a.workslip_id FROM workslip_attachment a WHERE a.file_id IN (SELECT id FROM files))
    )
    ORDER BY w.number`);
  return rows.map((r) => r.number);
}

/**
 * Deletes a scan nobody's work depends on: its files and drafts-to-be are removed for good. Its
 * readings stay, without what was read, so the month's cost and limit still count them.
 */
export async function deleteScan(ctx: Ctx, id: string, input: { revision: unknown }) {
  requirePermission(ctx, "workslip.enter");
  const expected = parseInput(z.object({ revision: revisionField }), input).revision;
  if (!isUuid(id)) throw notFound("Scan");
  const removed = await withTx(async (tx) => {
    // Same order as the worker (job, then scan), so the two never wait on each other.
    await tx.exec(
      sql`SELECT id FROM scan_job WHERE submission_id = ${id} AND company_id = ${ctx.companyId} FOR UPDATE`,
    );
    const sub = await lockSubmission(tx, ctx, id);
    if (sub.revision !== expected)
      throw conflict(`${sub.number} changed after you opened it. Reload to see the latest.`);
    if (sub.status === "reading")
      throw validation("This scan is being read right now. Wait for the reading to finish, then delete it.");
    const blockers = await scanDeleteBlockers(ctx, sub.id, tx);
    if (blockers.length)
      throw validation(
        `${blockers.join(", ")} ${blockers.length === 1 ? "was" : "were"} made from this scan or ${blockers.length === 1 ? "has" : "have"} its pages attached, so the scan is kept as their evidence. Close it instead.`,
      );
    const info = await tx.one<{
      original_name: string;
      sha256: string;
      page_count: number;
      status: string;
    }>(sql`
      SELECT f.original_name, f.sha256, s.page_count, s.status FROM scan_submission s
      JOIN stored_file f ON f.id = s.file_id WHERE s.id = ${sub.id}`);
    const fileIds = (
      await tx.many<{ id: string }>(sql`
        SELECT file_id AS id FROM scan_submission WHERE id = ${sub.id}
        UNION SELECT work_file_id FROM scan_submission WHERE id = ${sub.id}
        UNION SELECT file_id FROM scan_ticket WHERE submission_id = ${sub.id} AND file_id IS NOT NULL`)
    ).map((r) => r.id);
    // Later copies of the same file no longer point here; one that was only held back as a copy
    // can now be split or read like any other scan.
    await tx.exec(sql`
      UPDATE scan_submission SET same_file_as = NULL,
        status = CASE WHEN status = 'duplicate_file' AND cardinality(same_file_workslips) = 0 THEN 'manual' ELSE status END,
        revision = revision + 1, updated_at = now()
      WHERE company_id = ${ctx.companyId} AND same_file_as = ${sub.id}`);
    // What the readers read goes with the scan; their tokens and cost stay for the totals.
    await tx.exec(sql`UPDATE scan_reading SET output = NULL WHERE submission_id = ${sub.id}`);
    await tx.exec(sql`DELETE FROM scan_submission WHERE id = ${sub.id}`);
    const gone = await tx.many<{ storage_key: string }>(sql`
      DELETE FROM stored_file f WHERE f.company_id = ${ctx.companyId} AND f.id = ANY(${fileIds}::uuid[])
        AND NOT EXISTS (SELECT 1 FROM workslip_attachment a WHERE a.file_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM scan_submission s WHERE s.file_id = f.id OR s.work_file_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM scan_ticket t WHERE t.file_id = f.id)
      RETURNING f.storage_key`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.deleted",
      entityType: "scan_submission",
      entityId: sub.id,
      details: {
        number: sub.number,
        file: info.original_name,
        sha256: info.sha256,
        pages: info.page_count,
        status: info.status,
        files_removed: gone.length,
      },
    });
    return { number: sub.number, keys: gone.map((g) => g.storage_key) };
  });
  // Only after the database change is saved; a file left behind is harmless.
  for (const key of removed.keys) await deleteStoredFileQuietly(key);
  return { number: removed.number };
}

/**
 * S04 · A scan of a ticket that was already entered: put the scanned pages on the existing
 * workslip as evidence. The draft made from the scan stays as it is; mark it as a duplicate on its
 * own page so the duplicate decision is recorded the usual way.
 */
export async function attachScanToWorkslip(
  ctx: Ctx,
  input: { scan_ticket_id: unknown; workslip_id: unknown },
): Promise<{ number: string; already: boolean }> {
  requirePermission(ctx, "workslip.enter");
  const data = parseInput(
    z.object({
      scan_ticket_id: z.uuid({ error: "Choose a scanned ticket." }),
      workslip_id: z.uuid({ error: "Choose a workslip." }),
    }),
    input,
  );
  return withTx(async (tx) => {
    const t = await tx.maybeOne<{
      file_id: string | null;
      pages: number[];
      number: string;
      workslip_id: string | null;
    }>(sql`
      SELECT t.file_id, t.pages, s.number, t.workslip_id FROM scan_ticket t JOIN scan_submission s ON s.id = t.submission_id
      WHERE t.id = ${data.scan_ticket_id} AND t.company_id = ${ctx.companyId}`);
    if (!t || !t.file_id) throw notFound("Scanned ticket");
    if (t.workslip_id === data.workslip_id) throw validation("These pages are already on that workslip.");
    const res = await attachStoredFileInTx(tx, ctx, data.workslip_id, t.file_id, {
      from_scan: t.number,
      pages: t.pages,
    });
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.attached_to_workslip",
      entityType: "scan_ticket",
      entityId: data.scan_ticket_id,
      details: { scan: t.number, pages: t.pages, workslip: res.number },
    });
    return res;
  });
}

// ---------------------------------------------------------------------------
// Reports: scan status and extraction metrics (C03)
// ---------------------------------------------------------------------------
export interface ScanMetrics {
  scans: Record<ScanStatus, number>;
  pages: number;
  ticketsRead: number;
  ticketsBoth: number;
  ticketsByHand: number;
  fieldStatus: Array<{
    field: FieldKey;
    agreed: number;
    unclear: number;
    one_reader: number;
    conflict: number;
    blank: number;
  }>;
  approved: {
    tickets: number;
    checked: number;
    kept: number;
    byField: Array<{ field: string; suggested: number; kept: number }>;
  };
  calls: {
    total: number;
    ok: number;
    timeout: number;
    failed: number;
    refused: number;
    invalid: number;
    avgSeconds: number | null;
  };
  jobs: { done: number; dead: number; retried: number };
  tokens: { input: number; output: number };
  costMicroUsd: number;
  costUnknownCalls: number;
}

/** Fields compared between the reading's suggestion and the approved ticket. */
const KEPT_FIELDS = [
  ["ticket_number", "Ticket number"],
  ["service_date", "Date"],
  ["customer_id", "Customer"],
  ["truck_id", "Truck"],
  ["quantity", "Quantity"],
  ["unit_id", "Unit"],
  ["start_time", "Start"],
  ["end_time", "End"],
] as const;

function same(field: string, a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
  if (field === "quantity") return Number(a) === Number(b);
  if (field === "start_time" || field === "end_time")
    return String(a).slice(0, 5) === String(b ?? "").slice(0, 5);
  if (field === "ticket_number")
    return (
      String(a)
        .replace(/[^0-9A-Z]/gi, "")
        .toUpperCase() ===
      String(b ?? "")
        .replace(/[^0-9A-Z]/gi, "")
        .toUpperCase()
    );
  return String(a) === String(b ?? "");
}

export async function scanMetrics(
  ctx: Ctx,
  range: { from: string; to: string },
  tx: Db = db(),
): Promise<ScanMetrics> {
  const tz = ctx.timezone;
  const inRange = (col: string) =>
    sql`(${sql.raw(col)} AT TIME ZONE ${tz})::date BETWEEN ${range.from}::date AND ${range.to}::date`;
  const [statusRows, pages, tickets, fieldRows, approvedRows, calls, jobs] = await Promise.all([
    tx.many<{ status: ScanStatus; n: number }>(sql`
      SELECT status, count(*)::int AS n FROM scan_submission s
      WHERE company_id = ${ctx.companyId} AND ${inRange("s.created_at")} GROUP BY status`),
    tx.one<{ n: number }>(sql`
      SELECT coalesce(sum(page_count), 0)::int AS n FROM scan_submission s
      WHERE company_id = ${ctx.companyId} AND ${inRange("s.created_at")}`),
    tx.one<{ read: number; both: number; hand: number }>(sql`
      SELECT count(*) FILTER (WHERE origin = 'reading')::int AS read,
             count(*) FILTER (WHERE origin = 'reading' AND agreement = 'both')::int AS both,
             count(*) FILTER (WHERE origin = 'manual')::int AS hand
      FROM scan_ticket t WHERE company_id = ${ctx.companyId} AND status = 'draft_created' AND ${inRange("t.created_at")}`),
    tx.many<{ field: FieldKey; status: string; n: number }>(sql`
      SELECT f.key AS field, f.value->>'status' AS status, count(*)::int AS n
      FROM scan_ticket t, jsonb_each(coalesce(t.suggestion->'fields', '{}'::jsonb)) f
      WHERE t.company_id = ${ctx.companyId} AND t.origin = 'reading' AND t.status = 'draft_created'
        AND ${inRange("t.created_at")}
      GROUP BY 1, 2`),
    tx.many<{ entry: Record<string, unknown> | null; approved: Record<string, unknown> }>(sql`
      SELECT t.suggestion->'entry' AS entry,
        jsonb_build_object('ticket_number', r.ticket_number, 'service_date', r.service_date, 'customer_id', r.customer_id,
          'truck_id', r.truck_id, 'quantity', r.quantity, 'unit_id', r.unit_id,
          'start_time', to_char(r.start_time, 'HH24:MI'), 'end_time', to_char(r.end_time, 'HH24:MI')) AS approved
      FROM scan_ticket t
      JOIN workslip w ON w.id = t.workslip_id AND w.status = 'approved'
      JOIN workslip_approval ap ON ap.workslip_id = w.id AND ap.superseded_at IS NULL
      JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = ap.revision_no
      WHERE t.company_id = ${ctx.companyId} AND t.origin = 'reading' AND ${inRange("t.created_at")}`),
    tx.one<{
      total: number;
      ok: number;
      timeout: number;
      failed: number;
      refused: number;
      invalid: number;
      avg: string | null;
      input: string;
      output: string;
      cost: string;
      unknown: number;
    }>(sql`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status = 'ok')::int AS ok,
        count(*) FILTER (WHERE status = 'timeout')::int AS timeout,
        count(*) FILTER (WHERE status = 'failed')::int AS failed,
        count(*) FILTER (WHERE status = 'refused')::int AS refused,
        count(*) FILTER (WHERE status = 'invalid')::int AS invalid,
        round(avg(extract(epoch FROM finished_at - started_at)) FILTER (WHERE status = 'ok'), 1)::text AS avg,
        coalesce(sum(input_tokens), 0)::text AS input, coalesce(sum(output_tokens), 0)::text AS output,
        coalesce(sum(cost_microusd), 0)::text AS cost,
        count(*) FILTER (WHERE cost_microusd IS NULL AND input_tokens IS NOT NULL)::int AS unknown
      FROM scan_reading x WHERE company_id = ${ctx.companyId} AND ${inRange("x.started_at")}`),
    tx.one<{ done: number; dead: number; retried: number }>(sql`
      SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'dead')::int AS dead,
        count(*) FILTER (WHERE attempts > 1)::int AS retried
      FROM scan_job j WHERE company_id = ${ctx.companyId} AND ${inRange("j.created_at")}`),
  ]);
  const scans = Object.fromEntries(
    (Object.keys(SCAN_STATUS_LABEL) as ScanStatus[]).map((s) => [
      s,
      statusRows.find((r) => r.status === s)?.n ?? 0,
    ]),
  ) as Record<ScanStatus, number>;
  const fields = new Map<FieldKey, ScanMetrics["fieldStatus"][number]>();
  for (const r of fieldRows) {
    const f = fields.get(r.field) ?? {
      field: r.field,
      agreed: 0,
      unclear: 0,
      one_reader: 0,
      conflict: 0,
      blank: 0,
    };
    if (
      r.status === "agreed" ||
      r.status === "unclear" ||
      r.status === "one_reader" ||
      r.status === "conflict" ||
      r.status === "blank"
    )
      f[r.status] += r.n;
    fields.set(r.field, f);
  }
  const byField = KEPT_FIELDS.map(([key, label]) => {
    let suggested = 0;
    let kept = 0;
    for (const a of approvedRows) {
      const v = a.entry?.[key];
      if (v === null || v === undefined || v === "") continue;
      suggested += 1;
      if (same(key, v, a.approved[key])) kept += 1;
    }
    return { field: label, suggested, kept };
  });
  return {
    scans,
    pages: pages.n,
    ticketsRead: tickets.read,
    ticketsBoth: tickets.both,
    ticketsByHand: tickets.hand,
    fieldStatus: [...fields.values()],
    approved: {
      tickets: approvedRows.length,
      checked: byField.reduce((s, f) => s + f.suggested, 0),
      kept: byField.reduce((s, f) => s + f.kept, 0),
      byField,
    },
    calls: {
      total: calls.total,
      ok: calls.ok,
      timeout: calls.timeout,
      failed: calls.failed,
      refused: calls.refused,
      invalid: calls.invalid,
      avgSeconds: calls.avg === null ? null : Number(calls.avg),
    },
    jobs,
    tokens: { input: Number(calls.input), output: Number(calls.output) },
    costMicroUsd: Number(calls.cost),
    costUnknownCalls: calls.unknown,
  };
}

export function formatUsd(microUsd: number | string | null | undefined): string {
  if (microUsd === null || microUsd === undefined) return "—";
  const v = Number(microUsd) / 1_000_000;
  // One reading can cost a fraction of a cent, so small amounts keep a third decimal.
  return `US$${v.toFixed(v > 0 && v < 1 ? 3 : 2)}`;
}

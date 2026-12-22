import { hostname } from "node:os";
import { todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { AppError } from "@/server/errors";
import { pdfPages } from "@/server/scanFiles";
import { ReaderError, type ReaderAnswer, type ReaderSource, type TicketReader } from "@/server/scanReaders";
import { readStoredFile } from "@/server/storage";
import { markApiKeyRefused, readCompanyApiKey, type CompanyApiKey } from "./apiKeys";
import { ctxFor } from "./ctx";
import { combineReadings, offsetReading, type CombinedPages, type CombinedTicket } from "./scanCompare";
import { loadDirectory, matchTicket } from "./scanMatching";
import type { Reading } from "./scanReading";
import {
  addScanTicket,
  getScanSettings,
  monthCost,
  pagesLabel,
  ticketFiles,
  type SubmissionForTickets,
} from "./scans";

/**
 * v1.1 · The scan worker (S02). Jobs live in scan_job: claimed with SKIP LOCKED, retried with
 * backoff, and left "dead" (the dead-letter list) after the last attempt. Each scan is read twice
 * by independent readers; code compares the two readings and builds one draft per ticket, using the
 * API key of the company whose scan it is. Only this process decrypts those keys. Nothing here
 * approves a ticket or touches money.
 */

export interface WorkerOptions {
  /** Makes a reader from a company's API key; null when this worker does not read. */
  readers: ReaderSource | null;
  /** Shown on Settings → Scanning when reading cannot run. */
  note: string;
  /** Finds a company's API key. Defaults to the encrypted key stored for the company. */
  keyFor?: (companyId: string) => Promise<CompanyApiKey>;
  workerId?: string;
  pagesPerRead?: number;
  /** Seconds to wait before attempt 2, 3, … */
  retrySeconds?: number[];
  staleMinutes?: number;
}

export function workerId(): string {
  return `${hostname()}:${process.pid}`;
}

function options(o: WorkerOptions) {
  return {
    readers: o.readers,
    keyFor: o.keyFor ?? ((companyId: string) => readCompanyApiKey(companyId)),
    note: o.note,
    workerId: o.workerId ?? workerId(),
    pagesPerRead: Math.max(1, Math.min(20, o.pagesPerRead ?? Number(process.env.SCAN_PAGES_PER_READ ?? 8))),
    retrySeconds:
      o.retrySeconds ??
      (process.env.SCAN_RETRY_SECONDS ?? "60,300")
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0),
    staleMinutes: o.staleMinutes ?? 30,
  };
}

export async function heartbeat(o: WorkerOptions, tx: Db = db()) {
  const opt = options(o);
  await tx.exec(sql`
    INSERT INTO scan_worker (id, reader, model, note, started_at, last_seen_at)
    VALUES (${opt.workerId}, ${opt.readers?.provider ?? "none"}, ${opt.readers?.model ?? null}, ${opt.note}, now(), now())
    ON CONFLICT (id) DO UPDATE SET reader = EXCLUDED.reader, model = EXCLUDED.model, note = EXCLUDED.note,
      last_seen_at = now()`);
  // Forget workers that stopped long ago.
  await tx.exec(sql`DELETE FROM scan_worker WHERE last_seen_at < now() - interval '7 days'`);
}

interface ClaimedJob {
  id: string;
  company_id: string;
  submission_id: string;
  attempts: number;
  max_attempts: number;
  requested_by: string;
}

/** Takes the next due job, or null. Jobs left running by a stopped worker go back in the queue. */
export async function claimNextJob(o: WorkerOptions): Promise<ClaimedJob | null> {
  const opt = options(o);
  return withTx(async (tx) => {
    const stale = await tx.many<{ submission_id: string }>(sql`
      UPDATE scan_job SET status = 'retry', run_after = now(), locked_at = NULL, locked_by = NULL,
        last_error = 'The worker stopped while reading. Trying again.'
      WHERE status = 'running' AND locked_at < now() - make_interval(mins => ${opt.staleMinutes})
      RETURNING submission_id`);
    for (const s of stale) {
      await tx.exec(sql`
        UPDATE scan_submission SET status = 'queued', updated_at = now(), revision = revision + 1
        WHERE id = ${s.submission_id} AND status = 'reading'`);
    }
    const job = await tx.maybeOne<ClaimedJob>(sql`
      SELECT id, company_id, submission_id, attempts, max_attempts, requested_by FROM scan_job
      WHERE status IN ('queued', 'retry') AND run_after <= now()
      ORDER BY run_after, created_at
      FOR UPDATE SKIP LOCKED LIMIT 1`);
    if (!job) return null;
    await tx.exec(sql`
      UPDATE scan_job SET status = 'running', attempts = attempts + 1, locked_at = now(), locked_by = ${opt.workerId}
      WHERE id = ${job.id}`);
    await tx.exec(sql`
      UPDATE scan_submission SET status = 'reading', updated_at = now(), revision = revision + 1
      WHERE id = ${job.submission_id}`);
    return { ...job, attempts: job.attempts + 1 };
  });
}

type Outcome = { ok: true; answer: ReaderAnswer } | { ok: false; error: ReaderError };

async function readOnce(
  reader: TicketReader,
  job: ClaimedJob,
  call: { bytes: Buffer; mediaType: "application/pdf" | "image/jpeg"; firstPage: number; lastPage: number },
  which: "a" | "b",
): Promise<Outcome> {
  const started = new Date();
  let outcome: Outcome;
  try {
    outcome = { ok: true, answer: await reader.read(call, which) };
  } catch (err) {
    const error =
      err instanceof ReaderError
        ? err
        : new ReaderError(`The reader failed: ${(err as Error).message ?? String(err)}`, "unavailable", true);
    outcome = { ok: false, error };
  }
  const status = outcome.ok
    ? "ok"
    : outcome.error.kind === "timeout"
      ? "timeout"
      : outcome.error.kind === "refused"
        ? "refused"
        : outcome.error.kind === "invalid"
          ? "invalid"
          : "failed";
  const a = outcome.ok ? outcome.answer : outcome.error.answer;
  // Kept even when the job later fails: every call is counted for cost and error rates.
  await db().exec(sql`
    INSERT INTO scan_reading (company_id, submission_id, job_id, attempt, reader, first_page, last_page, provider,
      model, status, output, error, input_tokens, output_tokens, cost_microusd, started_at, finished_at)
    VALUES (${job.company_id}, ${job.submission_id}, ${job.id}, ${job.attempts}, ${which}, ${call.firstPage},
      ${call.lastPage}, ${reader.provider}, ${a?.model ?? reader.model}, ${status},
      ${a ? JSON.stringify(a.raw ?? null) : null}::jsonb, ${outcome.ok ? null : outcome.error.message},
      ${a?.inputTokens ?? null}, ${a?.outputTokens ?? null}, ${a?.costMicroUsd ?? null}, ${started.toISOString()}, now())`);
  return outcome;
}

function backoffSeconds(opt: ReturnType<typeof options>, attempt: number): number {
  if (opt.retrySeconds.length === 0) return 60;
  return opt.retrySeconds[Math.min(attempt - 1, opt.retrySeconds.length - 1)]!;
}

async function finishWithoutReading(
  job: ClaimedJob,
  jobStatus: "cancelled" | "dead",
  subStatus: "manual" | "failed",
  message: string,
) {
  await withTx(async (tx) => {
    const current = await tx.maybeOne<{ status: string }>(sql`
      SELECT status FROM scan_job WHERE id = ${job.id} FOR UPDATE`);
    if (current?.status !== "running") return;
    await tx.exec(sql`
      UPDATE scan_job SET status = ${jobStatus}, finished_at = now(), locked_at = NULL, last_error = ${message}
      WHERE id = ${job.id}`);
    await tx.exec(sql`
      UPDATE scan_submission SET status = ${subStatus}, error = ${message}, updated_at = now(), revision = revision + 1
      WHERE id = ${job.submission_id} AND status = 'reading'`);
    await audit(tx, {
      companyId: job.company_id,
      actorUserId: null,
      operation: jobStatus === "dead" ? "scan.read_failed" : "scan.read_skipped",
      entityType: "scan_submission",
      entityId: job.submission_id,
      details: { attempt: job.attempts, message },
    });
  });
}

async function retryLater(opt: ReturnType<typeof options>, job: ClaimedJob, message: string) {
  const wait = backoffSeconds(opt, job.attempts);
  await withTx(async (tx) => {
    const current = await tx.maybeOne<{ status: string }>(
      sql`SELECT status FROM scan_job WHERE id = ${job.id} FOR UPDATE`,
    );
    if (current?.status !== "running") return;
    await tx.exec(sql`
      UPDATE scan_job SET status = 'retry', run_after = now() + make_interval(secs => ${wait}), locked_at = NULL,
        locked_by = NULL, last_error = ${message}
      WHERE id = ${job.id}`);
    await tx.exec(sql`
      UPDATE scan_submission SET status = 'queued',
        error = ${`Attempt ${job.attempts} of ${job.max_attempts} failed: ${message} It will be tried again.`},
        updated_at = now(), revision = revision + 1
      WHERE id = ${job.submission_id} AND status = 'reading'`);
  });
}

export type JobResult = "done" | "retry" | "dead" | "skipped";

/** Reads one claimed scan and creates its drafts. Never throws for reader problems. */
export async function processJob(o: WorkerOptions, job: ClaimedJob): Promise<JobResult> {
  const opt = options(o);
  const sub = await db().maybeOne<
    SubmissionForTickets & { page_count: number; timezone: string; status: string }
  >(sql`
    SELECT s.id, s.number, s.work_kind, s.page_count, s.work_file_id, f.storage_key AS work_storage_key, s.status,
      c.timezone
    FROM scan_submission s JOIN stored_file f ON f.id = s.work_file_id JOIN company c ON c.id = s.company_id
    WHERE s.id = ${job.submission_id}`);
  if (!sub) {
    await finishWithoutReading(job, "cancelled", "manual", "The scan no longer exists.");
    return "skipped";
  }
  const companyRef = { companyId: job.company_id, timezone: sub.timezone };
  const settings = await getScanSettings(companyRef);
  if (!settings.ai_enabled) {
    await finishWithoutReading(
      job,
      "cancelled",
      "manual",
      "AI reading was turned off before this scan was read. Split it by hand.",
    );
    return "skipped";
  }
  if (
    settings.monthly_budget_cents !== null &&
    (await monthCost(companyRef)) >= settings.monthly_budget_cents * 10_000
  ) {
    await finishWithoutReading(
      job,
      "cancelled",
      "manual",
      "This month's reading budget is used up, so this scan was not read. Split it by hand.",
    );
    return "skipped";
  }
  if (!opt.readers) {
    // Not reachable from runOnce; put the job back without counting the attempt.
    await db().exec(sql`
      UPDATE scan_job SET status = 'queued', attempts = attempts - 1, locked_at = NULL, locked_by = NULL
      WHERE id = ${job.id} AND status = 'running'`);
    await db().exec(sql`
      UPDATE scan_submission SET status = 'queued' WHERE id = ${job.submission_id} AND status = 'reading'`);
    return "skipped";
  }
  // Each company's scans are read with that company's own API key.
  const key = await opt.keyFor(job.company_id);
  if (!key.ok) {
    await finishWithoutReading(job, "cancelled", "manual", key.problem);
    return "skipped";
  }
  const reader = opt.readers.make(key.apiKey);

  const work = await readStoredFile(sub.work_storage_key);
  const chunks: Array<{ first: number; last: number }> = [];
  if (sub.work_kind === "image") chunks.push({ first: 1, last: 1 });
  else
    for (let p = 1; p <= sub.page_count; p += opt.pagesPerRead)
      chunks.push({ first: p, last: Math.min(sub.page_count, p + opt.pagesPerRead - 1) });

  const lastAttempt = job.attempts >= job.max_attempts;
  const combined: CombinedTicket[] = [];
  const pageNotes: CombinedPages = { noTicket: [], disputed: [] };
  let singleReader = 0;
  for (const chunk of chunks) {
    const bytes =
      sub.work_kind === "image"
        ? work
        : chunk.first === 1 && chunk.last === sub.page_count
          ? work
          : await pdfPages(work, range(chunk.first, chunk.last));
    const call = {
      bytes,
      mediaType: sub.work_kind === "image" ? ("image/jpeg" as const) : ("application/pdf" as const),
      firstPage: chunk.first,
      lastPage: chunk.last,
    };
    const [a, b] = await Promise.all([readOnce(reader, job, call, "a"), readOnce(reader, job, call, "b")]);
    const failures = [a, b].filter((x): x is { ok: false; error: ReaderError } => !x.ok);
    const refused = failures.find((f) => f.error.kind === "auth");
    if (refused) await markApiKeyRefused(job.company_id, key.version, refused.error.message);
    const retryable = failures.some((f) => f.error.retryable);
    const message = failures[0]?.error.message ?? "";
    if (failures.length === 2 || (failures.length === 1 && retryable && !lastAttempt)) {
      if (retryable && !lastAttempt) {
        await retryLater(opt, job, message);
        return "retry";
      }
      await finishWithoutReading(
        job,
        "dead",
        "failed",
        `${message} Split this scan by hand, or read it again later.`,
      );
      return "dead";
    }
    const ra = a.ok ? offsetReading(a.answer.reading, chunk.first) : null;
    const rb = b.ok ? offsetReading(b.answer.reading, chunk.first) : null;
    const first = (ra ?? rb) as Reading;
    const second = ra && rb ? rb : null;
    if (!second) singleReader += 1;
    const res = combineReadings(first, second);
    combined.push(...res.tickets);
    pageNotes.noTicket.push(...res.pages.noTicket);
    pageNotes.disputed.push(...res.pages.disputed);
  }

  try {
    return await createDrafts(job, sub, combined, pageNotes, singleReader);
  } catch (err) {
    const message =
      err instanceof AppError
        ? err.message
        : `The drafts could not be saved: ${(err as Error).message ?? String(err)}`;
    if (!lastAttempt) {
      await retryLater(opt, job, message);
      return "retry";
    }
    await finishWithoutReading(job, "dead", "failed", `${message} Split this scan by hand.`);
    return "dead";
  }
}

/** How a ticket is recognised when a scan is read again: its pages and its ticket number. */
export function canonicalTicket(pages: number[], number: string | null | undefined) {
  const n = (number ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  return { pages: [...pages].sort((a, b) => a - b).join(","), number: n || null };
}

/** Tickets of this scan that already have drafts, with the number as people left it. */
async function existingTicketKeys(tx: Db, submissionId: string) {
  const rows = await tx.many<{ pages: number[]; current: string | null; suggested: string | null }>(sql`
    SELECT t.pages, r.ticket_number AS current, t.suggestion->'entry'->>'ticket_number' AS suggested
    FROM scan_ticket t
    JOIN workslip w ON w.id = t.workslip_id
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    WHERE t.submission_id = ${submissionId} AND t.status = 'draft_created'
    ORDER BY t.seq`);
  return rows.map((r) => canonicalTicket(r.pages, r.current ?? r.suggested));
}

function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

async function createDrafts(
  job: ClaimedJob,
  sub: SubmissionForTickets & { timezone: string },
  tickets: CombinedTicket[],
  pageNotes: CombinedPages,
  singleReader: number,
): Promise<JobResult> {
  return withTx(async (tx) => {
    const current = await tx.maybeOne<{ status: string }>(
      sql`SELECT status FROM scan_job WHERE id = ${job.id} FOR UPDATE`,
    );
    // Split by hand or closed while it was being read: the reading is kept, no drafts are made.
    if (current?.status !== "running") return "skipped";
    await tx.exec(sql`SELECT 1 FROM scan_submission WHERE id = ${sub.id} FOR UPDATE`);
    const ctx = await ctxFor(tx, job.requested_by, job.company_id);
    const dir = await loadDirectory(tx, ctx);
    const today = todayIn(ctx.timezone);
    const fileFor = ticketFiles(tx, ctx, sub);
    const existing = await existingTicketKeys(tx, sub.id);
    const maxSeq = await tx.one<{ n: number }>(sql`
      SELECT coalesce(max(seq), 0)::int AS n FROM scan_ticket WHERE submission_id = ${sub.id}`);
    let seq = maxSeq.n;
    const created: string[] = [];
    let kept = 0;
    for (const t of tickets) {
      const key = canonicalTicket(t.pages, t.fields.ticket_number.value ?? t.fields.ticket_number.text);
      const hit = existing.findIndex(
        (e) => e.pages === key.pages && (e.number === null || key.number === null || e.number === key.number),
      );
      if (hit >= 0) {
        existing.splice(hit, 1);
        kept += 1;
        continue;
      }
      const matched = await matchTicket(tx, ctx, dir, t, today);
      seq += 1;
      const draft = await addScanTicket(tx, ctx, sub, {
        seq,
        pages: t.pages,
        region: t.region,
        origin: "reading",
        agreement: t.agreement === "both" ? "both" : "one_reader",
        entry: matched.entry,
        suggestion: { fields: t.fields, entry: matched.entry as Record<string, unknown> },
        flags: matched.flags,
        fileId: await fileFor(t.pages),
        attempt: job.attempts,
      });
      created.push(draft.number);
    }
    const notes: string[] = [];
    if (pageNotes.noTicket.length)
      notes.push(
        `No ticket found on ${pagesLabel(pageNotes.noTicket.map((p) => p.page))}${
          pageNotes.noTicket.some((p) => p.note)
            ? ` (${pageNotes.noTicket
                .filter((p) => p.note)
                .map((p) => `page ${p.page}: ${p.note}`)
                .join("; ")})`
            : ""
        }.`,
      );
    if (pageNotes.disputed.length)
      notes.push(`Only one reader found a ticket on ${pagesLabel(pageNotes.disputed)}. Check those pages.`);
    if (singleReader)
      notes.push(
        "One reader could not finish, so parts of this scan were read only once. Check every value.",
      );
    if (kept)
      notes.push(
        `${kept} ticket${kept === 1 ? " already had a draft" : "s already had drafts"}, kept as they are.`,
      );
    const total = created.length + kept + existing.length;
    const anyDrafts = await tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM scan_ticket WHERE submission_id = ${sub.id} AND status = 'draft_created'`);
    const status = anyDrafts.n > 0 ? "ready" : "manual";
    if (anyDrafts.n === 0)
      notes.unshift(
        "No tickets were found in this scan. Check the pages and split it by hand if it holds tickets.",
      );
    await tx.exec(sql`
      UPDATE scan_submission SET status = ${status}, error = NULL, reading_note = ${notes.join(" ") || null},
        tickets_found = ${tickets.length}, updated_at = now(), revision = revision + 1
      WHERE id = ${sub.id}`);
    await tx.exec(sql`
      UPDATE scan_job SET status = 'done', finished_at = now(), locked_at = NULL, last_error = NULL WHERE id = ${job.id}`);
    await audit(tx, {
      companyId: job.company_id,
      actorUserId: null,
      operation: "scan.read",
      entityType: "scan_submission",
      entityId: sub.id,
      details: {
        number: sub.number,
        tickets_found: tickets.length,
        drafts: created,
        kept,
        total,
        attempt: job.attempts,
      },
    });
    return "done";
  });
}

/** Claims and processes due jobs until none are left; returns how many were handled. */
export async function runOnce(o: WorkerOptions, limit = 50): Promise<number> {
  // A worker that cannot read leaves the queue alone; Settings → Scanning says why.
  if (!o.readers) return 0;
  let n = 0;
  while (n < limit) {
    const job = await claimNextJob(o);
    if (!job) break;
    await processJob(o, job);
    n += 1;
  }
  return n;
}

/** The worker loop: heartbeat, then read whatever is due; repeat until stopped. */
export async function runWorker(
  o: WorkerOptions & { pollMs?: number; signal?: AbortSignal; log?: (m: string) => void },
) {
  const log = o.log ?? ((m: string) => console.log(`[scan-worker] ${m}`));
  const poll = o.pollMs ?? Number(process.env.SCAN_POLL_MS ?? 3000);
  log(
    o.readers
      ? `reading with ${o.readers.provider} (${o.readers.model}), each company's own API key`
      : `not reading: ${o.note}`,
  );
  while (!o.signal?.aborted) {
    try {
      await heartbeat(o);
      const n = await runOnce(o);
      if (n) log(`handled ${n} scan${n === 1 ? "" : "s"}`);
    } catch (err) {
      log(`error: ${(err as Error).message ?? String(err)}`);
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, poll);
      o.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

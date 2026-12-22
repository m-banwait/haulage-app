import { readdirSync } from "node:fs";
import path from "node:path";
import { todayIn } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { backupStatus } from "./backups";
import { exceptionCounts, type ExceptionCounts } from "./launch";

/**
 * C02 · Monitoring. One status for the whole installation: database health, migrations, backups
 * and unresolved financial exceptions. Counts only: no amounts or business records. Company names
 * appear in the operator's status only; the log line has numbers alone, so it can feed an alarm.
 *
 * Backups: locally the Docker backup service records each run. In AWS, RDS and AWS Backup make the
 * backups and their own alarms watch them, so OPS_BACKUP_SOURCE=aws skips the local check.
 */

export interface OpsCompany {
  company: string;
  live: boolean;
  financial_exceptions: number;
  counts: ExceptionCounts;
}

export interface OpsStatus {
  ok: boolean;
  checked_at: string;
  problems: string[];
  database: { ok: boolean; latency_ms: number; migrations_applied: number; migrations_missing: string[] };
  backups: {
    source: "app" | "aws";
    last_backup_at: string | null;
    backup_age_hours: number | null;
    backup_fresh: boolean | null;
    last_restore_check_at: string | null;
    restore_check_fresh: boolean | null;
    last_failure_at: string | null;
  };
  /** v1.1: the scan worker. Counts only. */
  scanning: { ai_companies: number; worker_running: boolean; jobs_waiting_long: number };
  financial_exceptions: number;
  companies: OpsCompany[];
}

/** Exceptions someone has to resolve; holds and overdue invoices are ordinary work and are only listed. */
export function financialExceptions(c: ExceptionCounts): number {
  return c.payable_exceptions + c.receipts_to_classify + c.tax_flags_unreviewed;
}

function expectedMigrations(): string[] {
  try {
    return readdirSync(path.resolve(process.cwd(), "db", "migrations"))
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .sort();
  } catch {
    return [];
  }
}

export async function opsStatus(
  opts: { tx?: Db; now?: Date; backupSource?: "app" | "aws" } = {},
): Promise<OpsStatus> {
  const tx = opts.tx ?? db();
  const now = opts.now ?? new Date();
  const source = opts.backupSource ?? (process.env.OPS_BACKUP_SOURCE === "aws" ? "aws" : "app");
  const problems: string[] = [];
  const started = performance.now();
  let dbOk = true;
  let applied: string[] = [];
  try {
    applied = (
      await tx.many<{ version: string }>(sql`SELECT version FROM schema_migration ORDER BY version`)
    ).map((r) => r.version);
  } catch {
    dbOk = false;
  }
  const latency = Math.round(performance.now() - started);
  const status: OpsStatus = {
    ok: false,
    checked_at: now.toISOString(),
    problems,
    database: { ok: dbOk, latency_ms: latency, migrations_applied: applied.length, migrations_missing: [] },
    backups: {
      source,
      last_backup_at: null,
      backup_age_hours: null,
      backup_fresh: null,
      last_restore_check_at: null,
      restore_check_fresh: null,
      last_failure_at: null,
    },
    scanning: { ai_companies: 0, worker_running: false, jobs_waiting_long: 0 },
    financial_exceptions: 0,
    companies: [],
  };
  if (!dbOk) {
    problems.push("The database cannot be reached.");
    return status;
  }
  const have = new Set(applied);
  status.database.migrations_missing = expectedMigrations().filter((m) => !have.has(m));
  if (status.database.migrations_missing.length) {
    problems.push(`Migrations not applied: ${status.database.migrations_missing.join(", ")}.`);
  }
  if (latency > 2000) problems.push(`The database answered slowly (${latency} ms).`);

  if (source === "app") {
    const b = await backupStatus(tx, now);
    status.backups = {
      source,
      last_backup_at: b.lastBackup ? new Date(b.lastBackup.recorded_at).toISOString() : null,
      backup_age_hours: b.backupAgeHours,
      backup_fresh: b.backupFresh,
      last_restore_check_at: b.lastRestoreCheck
        ? new Date(b.lastRestoreCheck.recorded_at).toISOString()
        : null,
      restore_check_fresh: b.restoreCheckFresh,
      last_failure_at: b.lastFailure ? new Date(b.lastFailure.recorded_at).toISOString() : null,
    };
    if (!b.backupFresh)
      problems.push(b.lastBackup ? "The last backup is too old." : "No backup has been recorded.");
    if (!b.restoreCheckFresh) problems.push("No passing restore check in the last 30 days.");
    if (
      b.lastFailure &&
      (!b.lastBackup || new Date(b.lastFailure.recorded_at) > new Date(b.lastBackup.recorded_at))
    ) {
      problems.push("The most recent backup or restore check failed.");
    }
  }

  // v1.1: when any company reads scans with AI, the worker must be running and jobs must move.
  const scan = await tx.one<{ ai_companies: number; seen_age: number | null; waiting: number }>(sql`
    SELECT
      (SELECT count(*)::int FROM scan_settings WHERE ai_enabled) AS ai_companies,
      (SELECT extract(epoch FROM ${now.toISOString()}::timestamptz - max(last_seen_at))::int
         FROM scan_worker WHERE reader <> 'none') AS seen_age,
      (SELECT count(*)::int FROM scan_job
         WHERE status IN ('queued', 'retry') AND run_after < ${now.toISOString()}::timestamptz - interval '30 minutes') AS waiting`);
  status.scanning = {
    ai_companies: scan.ai_companies,
    worker_running: scan.seen_age !== null && scan.seen_age < 120,
    jobs_waiting_long: scan.waiting,
  };
  if (scan.ai_companies > 0 && !status.scanning.worker_running)
    problems.push("AI reading of scans is on, but the scan worker is not running or has no API key.");
  if (scan.waiting > 0) problems.push(`${scan.waiting} scan(s) have waited more than 30 minutes to be read.`);

  const companies = await tx.many<{ id: string; name: string; timezone: string; live: boolean }>(sql`
    SELECT c.id, coalesce(c.trade_name, c.legal_name) AS name, c.timezone, coalesce(l.status = 'live', false) AS live
    FROM company c LEFT JOIN company_launch l ON l.company_id = c.id
    WHERE NOT c.is_demo ORDER BY c.created_at`);
  for (const c of companies) {
    const counts = await exceptionCounts(c.id, todayIn(c.timezone, now), tx);
    const n = financialExceptions(counts);
    status.companies.push({ company: c.name, live: c.live, financial_exceptions: n, counts });
    status.financial_exceptions += n;
  }
  status.ok = problems.length === 0;
  return status;
}

/** One JSON line for logs. CloudWatch metric filters read ops_check_run, problems and financial_exceptions. */
export function opsLogLine(s: OpsStatus): string {
  return JSON.stringify({
    ops_check_run: 1,
    ok: s.ok,
    problems: s.problems.length,
    financial_exceptions: s.financial_exceptions,
    database_ok: s.database.ok ? 1 : 0,
    latency_ms: s.database.latency_ms,
    backup_age_hours: s.backups.backup_age_hours,
    messages: s.problems,
  });
}

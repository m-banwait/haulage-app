import { db, sql, type Db } from "@/lib/db";

/**
 * L04 / C02 · Backup and restore-check history. Rows are written by the Docker tools (backup,
 * restore-check, restore), not by the web app, and cover the whole installation.
 */

export type BackupKind = "backup" | "restore_check" | "restore";

export interface BackupRun {
  id: string;
  kind: BackupKind;
  ok: boolean;
  backup_name: string;
  database_bytes: string | null;
  files_bytes: string | null;
  details: Record<string, unknown>;
  recorded_at: Date;
}

export const BACKUP_MAX_AGE_HOURS = 48;
export const RESTORE_CHECK_MAX_AGE_DAYS = 30;

export interface BackupStatus {
  lastBackup: BackupRun | null;
  lastRestoreCheck: BackupRun | null;
  lastFailure: BackupRun | null;
  recent: BackupRun[];
  backupFresh: boolean;
  restoreCheckFresh: boolean;
  backupAgeHours: number | null;
}

export async function backupStatus(tx: Db = db(), now: Date = new Date()): Promise<BackupStatus> {
  const [lastBackup, lastRestoreCheck, lastFailure, recent] = await Promise.all([
    tx.maybeOne<BackupRun>(sql`
      SELECT * FROM backup_run WHERE kind = 'backup' AND ok ORDER BY recorded_at DESC LIMIT 1`),
    tx.maybeOne<BackupRun>(sql`
      SELECT * FROM backup_run WHERE kind = 'restore_check' AND ok ORDER BY recorded_at DESC LIMIT 1`),
    tx.maybeOne<BackupRun>(sql`
      SELECT * FROM backup_run WHERE NOT ok ORDER BY recorded_at DESC LIMIT 1`),
    tx.many<BackupRun>(sql`SELECT * FROM backup_run ORDER BY recorded_at DESC LIMIT 15`),
  ]);
  const ageHours = lastBackup
    ? (now.getTime() - new Date(lastBackup.recorded_at).getTime()) / 3_600_000
    : null;
  const checkAgeDays = lastRestoreCheck
    ? (now.getTime() - new Date(lastRestoreCheck.recorded_at).getTime()) / 86_400_000
    : null;
  return {
    lastBackup,
    lastRestoreCheck,
    lastFailure,
    recent,
    backupFresh: ageHours !== null && ageHours <= BACKUP_MAX_AGE_HOURS,
    restoreCheckFresh: checkAgeDays !== null && checkAgeDays <= RESTORE_CHECK_MAX_AGE_DAYS,
    backupAgeHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
  };
}

export async function recordBackupRun(
  tx: Db,
  run: {
    kind: BackupKind;
    ok: boolean;
    backupName: string;
    databaseBytes?: number | null;
    filesBytes?: number | null;
    details?: Record<string, unknown>;
  },
): Promise<string> {
  const r = await tx.one<{ id: string }>(sql`
    INSERT INTO backup_run (kind, ok, backup_name, database_bytes, files_bytes, details)
    VALUES (${run.kind}, ${run.ok}, ${run.backupName}, ${run.databaseBytes ?? null}, ${run.filesBytes ?? null},
      ${JSON.stringify(run.details ?? {})}::jsonb)
    RETURNING id`);
  return r.id;
}

export function formatBytes(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

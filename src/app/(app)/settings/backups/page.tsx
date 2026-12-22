import { Badge, EmptyState, Forbidden, Notice, PageHeader } from "@/components/ui";
import {
  BACKUP_MAX_AGE_HOURS,
  RESTORE_CHECK_MAX_AGE_DAYS,
  backupStatus,
  formatBytes,
  type BackupKind,
  type BackupRun,
} from "@/domain/backups";
import { formatDateTime } from "@/lib/dates";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Backups and restore" };

/**
 * L03 / L04 · Backup status and the commands that back up, check, restore and roll back. The web
 * app only reads the history: the Docker tools write it and cover every company in the
 * installation.
 */

const KIND_LABEL: Record<BackupKind, string> = {
  backup: "Backup",
  restore_check: "Restore check",
  restore: "Restore",
};

function problemsOf(run: BackupRun): string[] {
  const p = (run.details as { problems?: unknown }).problems;
  return Array.isArray(p) ? p.map(String) : [];
}

function Command({ children }: { children: string }) {
  return (
    <pre className="command">
      <code>{children}</code>
    </pre>
  );
}

export default async function BackupsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="backups and restore" />;
  const status = await backupStatus();
  const failureIsLatest =
    status.lastFailure &&
    (!status.lastBackup ||
      new Date(status.lastFailure.recorded_at) > new Date(status.lastBackup.recorded_at));

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Backups and restore"
        subtitle="Backups cover every company in this installation: the database, PDFs, photos and attachments."
      />
      <div className="grid grid-main-side">
        <div className="stack">
          {failureIsLatest && status.lastFailure ? (
            <Notice tone="err" title={`The last ${KIND_LABEL[status.lastFailure.kind].toLowerCase()} failed`}>
              <p className="small" style={{ margin: 0 }}>
                {formatDateTime(status.lastFailure.recorded_at, ctx.timezone)} ·{" "}
                {status.lastFailure.backup_name}
              </p>
              {problemsOf(status.lastFailure).length ? (
                <ul className="small">
                  {problemsOf(status.lastFailure).map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
              ) : null}
            </Notice>
          ) : null}

          <section className="card stack" aria-labelledby="backup-h">
            <h2 id="backup-h">1. Back up</h2>
            <p className="small">
              Run this in PowerShell, inside the app folder. It saves three files in the{" "}
              <code>backups</code> folder, named with the date and time. Keep the three files together and
              copy them somewhere safe, such as a USB drive, at least once a week.
            </p>
            <Command>docker compose run --rm backup</Command>
          </section>

          <section className="card stack" aria-labelledby="check-h">
            <h2 id="check-h">2. Prove the newest backup can be restored</h2>
            <p className="small">
              Once a month, and after every new version. It restores the newest backup into a separate
              scratch copy and checks every PDF, attachment and locked GST/HST return. Your live data is not
              changed. It ends with <strong>RESTORE CHECK PASSED</strong>, and the result appears on this page.
            </p>
            <Command>docker compose run --rm restore-check</Command>
          </section>

          <section className="card stack" aria-labelledby="restore-h">
            <h2 id="restore-h">Restore a backup</h2>
            <Notice tone="warn">
              Restoring replaces <strong>every company&apos;s</strong> data with the backup&apos;s. Only do this
              if the data is damaged. A safety backup of the current data is saved first.
            </Notice>
            <ol className="small stack" style={{ gap: 8, paddingLeft: 20, margin: 0 }}>
              <li>
                Stop the app:
                <Command>docker compose stop app worker</Command>
              </li>
              <li>
                Restore, using the backup&apos;s name without <code>.dump</code>:
                <Command>
                  {`$env:BACKUP="haulage-20261222-093152"; $env:CONFIRM="RESTORE"; docker compose run --rm restore`}
                </Command>
              </li>
              <li>
                Clear the two settings, then start the app:
                <Command>{`Remove-Item Env:BACKUP, Env:CONFIRM\ndocker compose up -d`}</Command>
              </li>
              <li>
                Check it. This should end with <strong>RESULT: OK</strong>:
                <Command>docker compose exec app npm run ops:check</Command>
              </li>
            </ol>
          </section>

          <section className="card stack" aria-labelledby="rollback-h">
            <h2 id="rollback-h">Go back to the previous version</h2>
            <p className="small">
              Before installing a new version, keep the current one with{" "}
              <code>docker tag haulage-app:local haulage-app:previous</code>. If the new version misbehaves:
            </p>
            <Command>
              {`docker compose stop app worker\ndocker tag haulage-app:previous haulage-app:local\ndocker compose up -d --no-build`}
            </Command>
            <p className="small muted">
              Everything entered with the new version stays in the database. The previous version ignores
              what it does not know.
            </p>
          </section>
        </div>

        <aside className="stack">
          <section className="card stack" aria-labelledby="status-h">
            <h2 id="status-h">Status</h2>
            <dl className="kv">
              <dt>Last backup</dt>
              <dd>
                {status.lastBackup ? (
                  <>
                    {status.backupFresh ? (
                      <Badge tone="ok">✓ Recent</Badge>
                    ) : (
                      <Badge tone="warn">Older than {BACKUP_MAX_AGE_HOURS} hours</Badge>
                    )}{" "}
                    {formatDateTime(status.lastBackup.recorded_at, ctx.timezone)}
                    <div className="meta">{status.lastBackup.backup_name}</div>
                  </>
                ) : (
                  <Badge tone="warn">None recorded</Badge>
                )}
              </dd>
              <dt>Last restore check</dt>
              <dd>
                {status.lastRestoreCheck ? (
                  <>
                    {status.restoreCheckFresh ? (
                      <Badge tone="ok">✓ Passed</Badge>
                    ) : (
                      <Badge tone="warn">Older than {RESTORE_CHECK_MAX_AGE_DAYS} days</Badge>
                    )}{" "}
                    {formatDateTime(status.lastRestoreCheck.recorded_at, ctx.timezone)}
                    <div className="meta">{status.lastRestoreCheck.backup_name}</div>
                  </>
                ) : (
                  <Badge tone="warn">None yet</Badge>
                )}
              </dd>
            </dl>
          </section>

          <section className="card stack" aria-labelledby="recent-h">
            <h2 id="recent-h">Recent runs</h2>
            {status.recent.length ? (
              <div className="table-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">When</th>
                      <th scope="col">What</th>
                      <th scope="col" className="num">
                        Size
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.recent.map((r) => (
                      <tr key={r.id}>
                        <td className="nowrap">{formatDateTime(r.recorded_at, ctx.timezone)}</td>
                        <td>
                          {KIND_LABEL[r.kind]}{" "}
                          {r.ok ? <Badge tone="ok">✓ OK</Badge> : <Badge tone="err">Failed</Badge>}
                        </td>
                        <td className="num">
                          {r.database_bytes ? formatBytes(Number(r.database_bytes) + Number(r.files_bytes ?? 0)) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState title="No backups recorded yet">
                Run <code>docker compose run --rm backup</code> in PowerShell.
              </EmptyState>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

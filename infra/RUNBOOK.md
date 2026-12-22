# Runbook: deploy, monitor, restore and roll back (C02)

> **Nothing here has been run in AWS.** No AWS account was used and nothing was created. The AWS
> parts were checked offline only (`terraform validate`). The local parts (this computer, Docker
> Desktop) were rehearsed on 22 December 2026. See "Rehearsal record" at the end.

This page has two halves:

- **This computer** is how the app runs today.
- **AWS** is for later, only after you authorize it and the pilot is accepted (WORKPLAN.md, C02).

---

## This computer (Docker Desktop)

All commands are for PowerShell, in the app folder (`cd "$HOME\Documents\haulage-app"`).

### Every day

1. Open the app. On the **Overview**, look at anything marked as needing attention.
2. After going live, until the end of the first GST/HST period: **Settings → Launch → Daily
   reconciliation**, then save the day's check.

### Every week

1. Back up: `docker compose run --rm backup`
2. Copy the three newest files in the `backups` folder (`.dump`, `-files.tar.gz`, `.sha256`) to a
   USB drive or another safe place that is not this computer.

### Every month, and after every new version

1. Prove the newest backup can be restored: `docker compose run --rm restore-check`. It must end
   with **RESTORE CHECK PASSED**.
2. Check the app: `docker compose exec app npm run ops:check`. It must end with **RESULT: OK**.

What the check looks at:

| Check | Problem when |
| --- | --- |
| Database | It cannot be reached, or answers slower than 2 seconds |
| Migrations | A database change shipped with the app is not applied |
| Backup | None in the last 48 hours, or the last backup or restore check failed |
| Restore check | None passed in the last 30 days |
| Financial exceptions | Counted per company (payable exceptions, receipts waiting for a tax decision, flagged GST/HST entries). Shown, not treated as a failure. |

**Settings → Backups and restore** shows the same backup history inside the app.

### Install a new version

1. `docker compose run --rm backup`
2. `docker tag haulage-app:local haulage-app:previous`
3. `docker compose up -d --build`
4. `docker compose exec app npm run ops:check` should say **RESULT: OK**.
5. `docker compose run --rm restore-check`

### Roll back to the previous version

Use this when a new version misbehaves but the data is fine.

```powershell
docker compose stop app
docker tag haulage-app:previous haulage-app:local
docker compose up -d --no-build
docker compose exec app npm run ops:check
```

Nothing is removed from the database. Every transaction posted since the update stays there.
Database changes are only ever added, and the older version's migration step skips newer changes
it does not know about.

### Restore a backup

Use this only when data is damaged or lost. It replaces every company's data with the backup's.

```powershell
docker compose stop app
$env:BACKUP="haulage-YYYYMMDD-HHMMSS"; $env:CONFIRM="RESTORE"; docker compose run --rm restore
Remove-Item Env:BACKUP, Env:CONFIRM
docker compose up -d
docker compose exec app npm run ops:check
```

What it does, in order:

1. Checks the backup's SHA-256 fingerprints. Stops if they do not match.
2. Saves a safety backup of the current data as `backups\pre-restore-<time>`.
3. Restores into a new database, then swaps it in within one transaction. The replaced database is
   kept as `haulage_before_restore_<time>`.
4. Unpacks the backup's files next to the existing ones. Nothing is deleted.

To undo it, restore the safety backup the same way (`$env:BACKUP="pre-restore-<time>"`).

### Rehearse a restore without touching live data

The restore can run against a scratch database instead of `haulage`. For example, after loading
any backup into a database called `haulage_rehearsal`:

```powershell
$env:BACKUP="haulage-YYYYMMDD-HHMMSS"; $env:CONFIRM="RESTORE"; $env:RESTORE_REHEARSAL_DB="haulage_rehearsal"
docker compose run --rm restore
Remove-Item Env:BACKUP, Env:CONFIRM, Env:RESTORE_REHEARSAL_DB
```

The name must start with `haulage_rehearsal`. The safety backup and files go to a throwaway folder
inside the container.

### Dated export

**Settings → Exports → Download company data (ZIP)** saves every record of the company as CSV files,
with a manifest of row counts and SHA-256 fingerprints. Keep one with each period close if your
accountant wants it.

---

## AWS (later, with your authorization)

Deployment steps are in [README.md](README.md). This section covers what v1.0 adds.

### Monitoring

Every alarm goes to the SNS topic `haulage-<env>-alarms`. Subscribe an email address with the
`alarm_email` variable, and confirm the email AWS sends.

| Alarm | Fires when |
| --- | --- |
| `alb-target-5xx`, `alb-elb-5xx` | The app or the load balancer returns errors |
| `alb-unhealthy-targets` | A web task fails its health check (`/api/health`, which also checks the database) |
| `db-cpu`, `db-free-storage`, `db-connections` | The database is busy, full or out of connections |
| `ops-check-missing` | The hourly app check has not run for 2 hours |
| `ops-check-problems` | The hourly app check found a problem (database, migrations) |
| `financial-exceptions` | Financial exceptions stayed open for 24 hours in a row |
| AWS Backup job failed | A backup or copy job failed, was aborted or expired (EventBridge rule) |

The hourly check is the `haulage-<env>-ops` task (`npm run ops:check`), started by EventBridge
Scheduler. It prints one JSON line of numbers to `/ecs/haulage-<env>/ops`. CloudWatch metric
filters turn that line into metrics under `Haulage/haulage-<env>`. In AWS the check leaves backups
to RDS and AWS Backup (`OPS_BACKUP_SOURCE=aws`).

### Deploy

GitHub → Actions → **Deploy**. It builds the image, runs migrations once, updates the web service,
and then runs the app check with the new image. If that check fails, the new release is still
running: read the log and decide whether to roll back.

### Roll back

GitHub → Actions → **Rollback**, with the environment and the commit SHA of an earlier successful
deploy (its image is still in ECR, because tags are immutable). It points the web service and the
hourly check at that image, waits until the service is stable, and runs the app check. It never
runs migrations and never touches the database.

### Restore

- **Point in time:** RDS keeps 14 days of point-in-time recovery in both environments.
  Restore to a **new** instance (`aws rds restore-db-instance-to-point-in-time`), run the app check
  against it with a one-off ops task, then point the app at it by changing `DB_HOST` and deploying.
  Never restore over the running instance.
- **Snapshots:** AWS Backup keeps daily snapshots for 14 days (staging) or 35 days (production),
  and monthly ones for 90 days or 7 years, in the vault (and in Canada West if
  `backup_copy_enabled`). Restore a snapshot to a new instance the same way.
- **Files:** the evidence bucket is versioned. Restore a deleted or overwritten PDF or attachment
  by restoring its previous version in S3.
- **Monthly restore drill:** restore the newest snapshot to a temporary instance, run the restore
  verification against it (`RESTORE_DATABASE_URL` pointing at the temporary instance), record the
  result, then delete the temporary instance. Budget about one hour of a small instance per drill.

### Monthly cost assumptions

**Assumptions, not quotes.** Rough on-demand prices for `ca-central-1` in US dollars, before tax,
as of late 2026. They are rounded up, and AWS prices change. Check them in the AWS Pricing
Calculator before you approve anything.

| Part | Staging | Production | Assumption |
| --- | ---: | ---: | --- |
| Web app (ECS Fargate, 0.5 vCPU / 1 GB, 24 × 7) | $20 | $40 | 1 task in staging, 2 in production |
| Load balancer | $25 | $25 | One ALB, light traffic |
| NAT gateway | $40 | $80 | 1 in staging, 1 per zone (2) in production, little data |
| Database (RDS PostgreSQL) | $16 | $60 | t4g.micro single zone; t4g.small Multi-AZ; 20 GB gp3 |
| Database backups (PITR and AWS Backup) | $3 | $10 | Grows with the years of monthly snapshots kept |
| File storage (S3, versioned) | $1 | $2 | A few GB of PDFs and photos |
| Secrets Manager | $2 | $2 | 3 secrets |
| CloudWatch (logs, alarms, metrics, Container Insights) | $8 | $20 | Logs kept 30 days (staging) or 365 days (production), 9 alarms |
| Hourly app check (Fargate, 1 minute an hour) | $1 | $1 | 720 short runs a month |
| Image registry (ECR) | $1 | $1 | A few images |
| Sign-in (Cognito) | $0 | $0 | Under the free monthly active users |
| **Total, about** | **$115** | **$240** | Before data transfer out and tax |

What moves the cost most: the NAT gateways (production has two), Multi-AZ for the database, and how
long monthly backups are kept (production keeps them 7 years). Staging can be stopped by setting
`web_desired_count = 0` and stopping the database when not in use.

---

## Rehearsal record

Run on this computer on 22 December 2026, with Docker Desktop. Synthetic data only, except where
noted that the live database was only read.

| Rehearsal | Result |
| --- | --- |
| Backup before installing v1.0 | `haulage-20261222-092927`, with SHA-256 file |
| Install v1.0 (`up -d --build`) | Migration 0012 applied by itself; the real company's records fingerprinted before and after, identical |
| Restore check | Passed: database restored into a scratch database, 12 of 12 files present with matching fingerprints, counts recorded |
| Locked return after restore | Automated test: a locked GST/HST return recomputed from the restored registers matches line by line; a missing invoice PDF makes the check fail |
| Restore with database swap | Rehearsed into `haulage_rehearsal` (loaded from the pre-v1.0 backup, then restored from the v1.0 backup): swap in one transaction worked, old database kept, restore recorded; live database fingerprint unchanged; rehearsal databases removed |
| Rollback | The v0.5 image (`haulage-app:previous`) run against a copy of the test database at v1.0: migration step reported "up to date"; health, sign-in, Overview, invoices (including opening-balance invoices), receipts, reports, fleet and GST/HST pages loaded. Removed afterwards |
| App check | `npm run ops:check` in the running app: RESULT OK |
| AWS plan | `terraform fmt -check` and `terraform validate` pass for staging and production |

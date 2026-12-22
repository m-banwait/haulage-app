/**
 * C02 · npm run ops:check — the monitoring check from the command line (or a scheduled task).
 * Prints a short report and one JSON line for log-based alarms. Exit code 1 means a problem.
 * Reads DATABASE_URL. Changes nothing.
 */
import { opsLogLine, opsStatus } from "@/domain/ops";
import { closePool } from "@/lib/db";

async function main() {
  const s = await opsStatus();
  const line = (label: string, value: string) => console.log(`${label.padEnd(28)} ${value}`);
  console.log(`Haulage app check — ${s.checked_at}`);
  line("Database", s.database.ok ? `OK (${s.database.latency_ms} ms)` : "NOT REACHABLE");
  line("Migrations applied", String(s.database.migrations_applied));
  if (s.backups.source === "app") {
    line(
      "Last backup",
      s.backups.last_backup_at ? `${s.backups.last_backup_at} (${s.backups.backup_age_hours} h ago)` : "none",
    );
    line("Last restore check", s.backups.last_restore_check_at ?? "none");
  } else {
    line("Backups", "watched by AWS Backup and RDS alarms");
  }
  if (s.scanning.ai_companies > 0) {
    line("Scan worker", s.scanning.worker_running ? "running" : "NOT RUNNING");
  }
  for (const c of s.companies) {
    line("Open financial exceptions", `${c.financial_exceptions} · ${c.company}${c.live ? " (live)" : ""}`);
  }
  console.log(s.ok ? "RESULT: OK" : `RESULT: ${s.problems.length} problem(s)`);
  for (const p of s.problems) console.log(`  - ${p}`);
  console.log(opsLogLine(s));
  process.exitCode = s.ok ? 0 : 1;
}

main()
  .catch((e: unknown) => {
    console.error(JSON.stringify({ ops_check_run: 1, ok: false, problems: 1, messages: [String(e)] }));
    process.exitCode = 1;
  })
  .finally(() => closePool());

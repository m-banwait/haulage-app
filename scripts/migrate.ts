/**
 * Applies versioned SQL migrations in db/migrations in order, once each.
 * - Each file runs in its own transaction.
 * - An advisory lock ensures only one migrator runs at a time (one run per release).
 * - A changed checksum for an already-applied file stops the run: migrations are append-only.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";

export async function migrate(connectionString: string, log: (m: string) => void = console.log) {
  const dir = path.resolve(process.cwd(), "db", "migrations");
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const client = new pg.Client({ connectionString, application_name: "haulage-migrate" });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migration (
      version text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = new Map<string, string>(
      (await client.query("SELECT version, checksum FROM schema_migration")).rows.map(
        (r: { version: string; checksum: string }) => [r.version, r.checksum],
      ),
    );
    let count = 0;
    for (const file of files) {
      const body = readFileSync(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(body.replace(/\r\n/g, "\n")).digest("hex");
      const existing = applied.get(file);
      if (existing) {
        if (existing !== checksum) {
          throw new Error(`Migration ${file} was changed after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(body);
        await client.query("INSERT INTO schema_migration (version, checksum) VALUES ($1, $2)", [
          file,
          checksum,
        ]);
        await client.query("COMMIT");
        log(`applied ${file}`);
        count++;
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    log(count === 0 ? "Database is up to date." : `Applied ${count} migration(s).`);
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => undefined);
    await client.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).includes(path.join("scripts", "migrate"));
if (isMain) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  migrate(url).catch((err) => {
    console.error(err.message ?? err);
    process.exit(1);
  });
}

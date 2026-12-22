/**
 * Starts the built app on port 3100 against the separate end-to-end database, after resetting
 * that database and loading the demo company. Never touches the main app database.
 * Run `npm run build` first; Playwright starts this script automatically.
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { migrate } from "./migrate";

const url =
  process.env.E2E_DATABASE_URL ?? "postgres://haulage:haulage-local-only@localhost:54329/haulage_e2e";
if (!/haulage_e2e/.test(url)) throw new Error("E2E_DATABASE_URL must point at the haulage_e2e database.");

async function main() {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("DROP SCHEMA public CASCADE");
  await client.query("CREATE SCHEMA public");
  await client.end();
  await migrate(url, () => undefined);

  const filesDir = path.resolve(".data", "e2e-files");
  rmSync(filesDir, { recursive: true, force: true });
  process.env.DATABASE_URL = url;
  process.env.FILE_STORAGE_DIR = filesDir;
  const { ensureDemo } = await import("../src/demo/seed");
  const demo = await ensureDemo();
  const { loadReceiptFixture } = await import("./e2e-fixtures");
  await loadReceiptFixture(demo.companyId);
  const { closePool } = await import("../src/lib/db");
  await closePool();

  const env = {
    ...process.env,
    DATABASE_URL: url,
    FILE_STORAGE_DIR: filesDir,
    BETTER_AUTH_URL: "http://localhost:3100",
    SHOW_DEMO_LOGIN: "true",
    NODE_ENV: "production" as const,
  };
  const child = spawn(
    process.execPath,
    [path.resolve("node_modules/next/dist/bin/next"), "start", "-p", "3100"],
    {
      env,
      stdio: "inherit",
    },
  );
  const stop = () => child.kill();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("exit", (code) => process.exit(code ?? 0));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

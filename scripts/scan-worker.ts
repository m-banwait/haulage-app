/**
 * v1.1 · The scan worker: reads uploaded ticket scans in the background and turns each ticket into
 * a draft workslip for the office to check. It is the only part of the app that holds the
 * ANTHROPIC_API_KEY (from .env.local). Without a key it still runs, reads nothing, and Settings →
 * Scanning says why.
 *
 *   npm run worker          keep running (Docker runs this as the "worker" service)
 *   npm run worker -- once  read whatever is waiting, then stop
 */
import { closePool } from "../src/lib/db";
import { heartbeat, runOnce, runWorker } from "../src/domain/scanWorker";
import { readerFromEnv } from "../src/server/scanReaders";

async function main() {
  const { reader, note } = readerFromEnv(process.env);
  const options = { reader, note };
  if (process.argv.includes("once")) {
    await heartbeat(options);
    const n = await runOnce(options);
    console.log(`[scan-worker] handled ${n} scan${n === 1 ? "" : "s"}`);
    await closePool();
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await runWorker({ ...options, signal: controller.signal });
  await closePool();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

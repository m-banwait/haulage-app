/**
 * v1.1 · The scan worker: reads uploaded ticket scans in the background and turns each ticket into
 * a draft workslip for the office to check. Each company's scans are read with that company's own
 * Anthropic API key, which an administrator enters in Settings → Scanning; only this process
 * decrypts it. A company without a key has its scans split by hand.
 *
 *   npm run worker          keep running (Docker runs this as the "worker" service)
 *   npm run worker -- once  read whatever is waiting, then stop
 */
import { closePool } from "../src/lib/db";
import { heartbeat, runOnce, runWorker } from "../src/domain/scanWorker";
import { readerSourceFromEnv } from "../src/server/scanReaders";

async function main() {
  const { source, note } = readerSourceFromEnv(process.env);
  const options = { readers: source, note };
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

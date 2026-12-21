/**
 * Demo data commands (only ever touch "Ridgeline Haulage (Demo) Ltd."):
 *   npm run db:seed-demo   → create the demo company if it is missing
 *   npm run db:reset-demo  → delete and reload the demo company (other companies untouched)
 */
import { closePool } from "../src/lib/db";
import { DEMO_COMPANY_NAME, DEMO_PASSWORD, ensureDemo, resetDemo } from "../src/demo/seed";

async function main() {
  const mode = process.argv[2] ?? "ensure";
  if (mode === "reset") {
    console.log(`Resetting ${DEMO_COMPANY_NAME} (your other companies are not touched)...`);
    await resetDemo();
    console.log("Demo company reloaded.");
  } else {
    const r = await ensureDemo();
    console.log(r.created ? `Loaded ${DEMO_COMPANY_NAME}.` : `${DEMO_COMPANY_NAME} is already loaded.`);
  }
  console.log(`Demo sign-in: admin@demo.test / ${DEMO_PASSWORD}`);
}

main()
  .catch((err) => {
    console.error(err?.message ?? err);
    if (err?.fieldErrors) console.error(err.fieldErrors);
    process.exitCode = 1;
  })
  .finally(() => closePool());

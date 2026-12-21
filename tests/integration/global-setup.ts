import pg from "pg";
import { migrate } from "../../scripts/migrate";

/** Fresh schema in the separate test database for every run. Never touches the app database. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !/haulage_test/.test(url))
    throw new Error("TEST_DATABASE_URL must point at the haulage_test database.");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("DROP SCHEMA public CASCADE");
    await client.query("CREATE SCHEMA public");
  } finally {
    await client.end();
  }
  await migrate(url, () => undefined);
}

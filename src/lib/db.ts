import pg from "pg";

const { Pool, types } = pg;

// Keep dates as plain 'YYYY-MM-DD' strings (no timezone shifting) and exact numerics as strings.
types.setTypeParser(1082, (v: string) => v); // date
types.setTypeParser(1700, (v: string) => v); // numeric
types.setTypeParser(20, (v: string) => v); // int8 (counts are cast to int in SQL)

// ---------------------------------------------------------------------------
// Tagged-template SQL builder: values are always sent as bind parameters.
// ---------------------------------------------------------------------------
export class SqlFragment {
  constructor(
    readonly parts: readonly string[],
    readonly params: readonly unknown[],
  ) {}
}

class RawSql {
  constructor(readonly value: string) {}
}

export function sql(strings: TemplateStringsArray, ...params: unknown[]): SqlFragment {
  return new SqlFragment(strings, params);
}

/** Trusted SQL text (identifiers / fixed keywords chosen in code). Never pass user input. */
sql.raw = (value: string) => new RawSql(value);

sql.join = (fragments: SqlFragment[], separator = ", "): SqlFragment => {
  if (fragments.length === 0) return sql``;
  const parts: string[] = [""];
  for (let i = 1; i < fragments.length; i++) parts.push(separator);
  parts.push("");
  return new SqlFragment(parts, fragments);
};

sql.empty = new SqlFragment([""], []);

export function compile(fragment: SqlFragment): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  let text = "";
  const walk = (f: SqlFragment) => {
    f.parts.forEach((part, i) => {
      text += part;
      if (i < f.params.length) {
        const p = f.params[i];
        if (p instanceof SqlFragment) walk(p);
        else if (p instanceof RawSql) text += p.value;
        else {
          values.push(p === undefined ? null : p);
          text += `$${values.length}`;
        }
      }
    });
  };
  walk(fragment);
  return { text, values };
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------
type Client = pg.Pool | pg.PoolClient;

export class Db {
  /** A transaction uses one connection, which runs one query at a time: queue them in order. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly client: Client) {}

  private run(text: string, values: unknown[]): Promise<pg.QueryResult> {
    if (this.client instanceof pg.Pool) return this.client.query(text, values);
    const next = this.queue.then(
      () => this.client.query(text, values),
      () => this.client.query(text, values),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  async many<T>(fragment: SqlFragment): Promise<T[]> {
    const { text, values } = compile(fragment);
    const res = await this.run(text, values);
    return res.rows as T[];
  }

  async maybeOne<T>(fragment: SqlFragment): Promise<T | null> {
    const rows = await this.many<T>(fragment);
    return rows[0] ?? null;
  }

  async one<T>(fragment: SqlFragment): Promise<T> {
    const row = await this.maybeOne<T>(fragment);
    if (row === null) throw new Error("Expected one row, got none");
    return row;
  }

  async exec(fragment: SqlFragment): Promise<number> {
    const { text, values } = compile(fragment);
    const res = await this.run(text, values);
    return res.rowCount ?? 0;
  }
}

declare global {
  var __haulagePool: pg.Pool | undefined;
  var __haulagePoolUrl: string | undefined;
}

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

export function getPool(): pg.Pool {
  const url = databaseUrl();
  if (!globalThis.__haulagePool || globalThis.__haulagePoolUrl !== url) {
    globalThis.__haulagePool = new Pool({
      connectionString: url,
      // Keep connections bounded (RDS limit planning: tasks × max must stay well below the limit).
      max: Number(process.env.DB_POOL_MAX ?? 10),
      idleTimeoutMillis: 30_000,
      application_name: "haulage-app",
    });
    globalThis.__haulagePoolUrl = url;
  }
  return globalThis.__haulagePool;
}

export function db(): Db {
  return new Db(getPool());
}

export async function closePool(): Promise<void> {
  if (globalThis.__haulagePool) {
    await globalThis.__haulagePool.end();
    globalThis.__haulagePool = undefined;
  }
}

/**
 * Runs fn inside one database transaction. Everything commits together or nothing does.
 * Serialization failures and deadlocks are retried a few times.
 */
export async function withTx<T>(fn: (tx: Db) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const result = await fn(new Db(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (err as { code?: string }).code;
      if ((code === "40001" || code === "40P01") && attempt < attempts) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

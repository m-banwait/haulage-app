import { createHash } from "node:crypto";
import { sql, type Db } from "@/lib/db";
import { conflict, validation } from "./errors";

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function hashBody(body: unknown): string {
  return createHash("sha256").update(stableStringify(body)).digest("hex");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` once per (scope, operation, request key) inside the caller's transaction.
 * - An identical retry returns the original result without running again.
 * - Reusing a key with different data is rejected.
 * Concurrent identical requests serialise on the primary key; the second sees the first's result.
 */
export async function onceForRequest<T>(
  tx: Db,
  opts: {
    scope: string;
    operation: string;
    requestKey: string | null | undefined;
    body: unknown;
    actor: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (!opts.requestKey) return fn();
  if (!UUID_RE.test(opts.requestKey)) throw validation("The form's request key is invalid. Reload the page.");
  const bodyHash = hashBody(opts.body);
  const inserted = await tx.maybeOne<{ request_key: string }>(sql`
    INSERT INTO request_log (scope, operation, request_key, body_hash, actor_user_id)
    VALUES (${opts.scope}, ${opts.operation}, ${opts.requestKey}, ${bodyHash}, ${opts.actor})
    ON CONFLICT DO NOTHING
    RETURNING request_key`);
  if (!inserted) {
    const existing = await tx.one<{ body_hash: string; result: T | null }>(sql`
      SELECT body_hash, result FROM request_log
      WHERE scope = ${opts.scope} AND operation = ${opts.operation} AND request_key = ${opts.requestKey}`);
    if (existing.body_hash !== bodyHash) {
      throw conflict(
        "This form was already submitted with different details. Reload the page to start again.",
      );
    }
    if (existing.result === null)
      throw conflict("This request is still being processed. Please wait a moment.");
    return existing.result;
  }
  const result = await fn();
  await tx.exec(sql`
    UPDATE request_log SET result = ${JSON.stringify(result ?? null)}::jsonb
    WHERE scope = ${opts.scope} AND operation = ${opts.operation} AND request_key = ${opts.requestKey}`);
  return result;
}

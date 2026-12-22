import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { validation } from "@/server/errors";
import { checkAnthropicKey, type KeyCheck } from "@/server/scanReaders";
import { currentSecretsKeyId, openSecret, sealSecret } from "@/server/secrets";

/**
 * v1.1 · Bring your own key. A company's administrator enters the company's own Anthropic API key
 * in Settings → Scanning; that company's scans are read, and billed, with it.
 *
 * - Only administrators (company.configure) can add, replace or remove it.
 * - It is encrypted before it is stored (src/server/secrets.ts) and never shown again: pages,
 *   history and exports only ever see its last 4 characters.
 * - Only the scan worker decrypts it, for the scan it is reading.
 */

const KIND = "anthropic_api_key";
const binding = (companyId: string) => `company:${companyId}:${KIND}`;

export type ApiKeyCheckStatus = "accepted" | "not_checked" | "refused";

export type ApiKeyState =
  | { present: false }
  | {
      present: true;
      last4: string;
      set_at: Date;
      set_by_name: string | null;
      check_status: ApiKeyCheckStatus;
      check_note: string | null;
      checked_at: Date | null;
      /** False when this computer cannot decrypt it (for example, restored from another computer). */
      readable: boolean;
    };

/** What the settings page shows about the key. Never the key itself. */
export async function getApiKeyState(ctx: Pick<Ctx, "companyId">, tx: Db = db()): Promise<ApiKeyState> {
  const row = await tx.maybeOne<{
    last4: string;
    set_at: Date;
    set_by_name: string | null;
    check_status: ApiKeyCheckStatus;
    check_note: string | null;
    checked_at: Date | null;
    key_id: string;
  }>(sql`
    SELECT s.last4, s.set_at, u.name AS set_by_name, s.check_status, s.check_note, s.checked_at, s.key_id
    FROM company_secret s LEFT JOIN auth_user u ON u.id = s.set_by
    WHERE s.company_id = ${ctx.companyId} AND s.kind = ${KIND}`);
  if (!row) return { present: false };
  const { key_id, ...rest } = row;
  return { present: true, ...rest, readable: key_id === currentSecretsKeyId() };
}

/** Problems with the key that stop scans being read, in plain words; null when it can be used. */
export function apiKeyProblem(state: ApiKeyState): string | null {
  if (!state.present) return "No Anthropic API key has been added for this company.";
  if (!state.readable)
    return "The company's API key cannot be read on this computer (it was probably saved on another computer). An administrator must enter it again.";
  if (state.check_status === "refused")
    return "Anthropic refused the company's API key. An administrator must check it.";
  return null;
}

const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,400}$/;

function parseKey(input: Record<string, unknown>): string {
  const raw = typeof input.api_key === "string" ? input.api_key : "";
  // Copying from a web page can bring spaces or line breaks with it.
  const key = raw.replace(/\s+/g, "");
  if (!key) throw validation("Paste the API key.", { api_key: "Paste the API key." });
  if (key.startsWith("sk-ant-admin"))
    throw validation("That is an Admin key, which cannot read scans.", {
      api_key: "Create a regular API key in the Anthropic Console, under API keys.",
    });
  if (!KEY_RE.test(key))
    throw validation("That does not look like an Anthropic API key.", {
      api_key: "An Anthropic API key starts with sk-ant-. Copy the whole key.",
    });
  return key;
}

function defaultCheck(key: string): Promise<KeyCheck> {
  if (process.env.SCAN_KEY_CHECK === "off")
    return Promise.resolve({ status: "not_checked", note: "Checking with Anthropic is switched off here." });
  return checkAnthropicKey(key, process.env.SCAN_MODEL?.trim() || "claude-opus-5-5");
}

/** Adds or replaces the company's key. Anthropic is asked first; a key it refuses is not saved. */
export async function saveApiKey(
  ctx: Ctx,
  input: Record<string, unknown>,
  opts: { check?: (key: string) => Promise<KeyCheck> } = {},
): Promise<{ last4: string; check: Exclude<KeyCheck, { status: "refused" }> }> {
  requirePermission(ctx, "company.configure");
  const key = parseKey(input);
  const check = await (opts.check ?? defaultCheck)(key);
  if (check.status === "refused") throw validation(check.message, { api_key: check.message });
  const sealed = sealSecret(key, binding(ctx.companyId));
  const last4 = key.slice(-4);
  const note = check.status === "accepted" ? (check.note ?? null) : check.note;
  await withTx(async (tx) => {
    const before = await tx.maybeOne<{ last4: string }>(sql`
      SELECT last4 FROM company_secret WHERE company_id = ${ctx.companyId} AND kind = ${KIND} FOR UPDATE`);
    await tx.exec(sql`
      INSERT INTO company_secret (company_id, kind, ciphertext, iv, auth_tag, key_id, last4, check_status, check_note,
        checked_at, set_by)
      VALUES (${ctx.companyId}, ${KIND}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.authTag}, ${sealed.keyId},
        ${last4}, ${check.status}, ${note}, ${check.status === "accepted" ? new Date().toISOString() : null},
        ${ctx.userId})
      ON CONFLICT (company_id, kind) DO UPDATE SET
        key_version = gen_random_uuid(), ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv,
        auth_tag = EXCLUDED.auth_tag, key_id = EXCLUDED.key_id, last4 = EXCLUDED.last4,
        check_status = EXCLUDED.check_status, check_note = EXCLUDED.check_note, checked_at = EXCLUDED.checked_at,
        set_by = EXCLUDED.set_by, set_at = now()`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.api_key_set",
      entityType: "company_secret",
      entityId: ctx.companyId,
      details: { ending: last4, replaced: before ? before.last4 : null, check: check.status },
    });
  });
  return { last4, check };
}

/** Removes the company's key. AI reading is turned off with it. */
export async function removeApiKey(ctx: Ctx): Promise<{ removed: boolean; aiTurnedOff: boolean }> {
  requirePermission(ctx, "company.configure");
  return withTx(async (tx) => {
    const gone = await tx.maybeOne<{ last4: string }>(sql`
      DELETE FROM company_secret WHERE company_id = ${ctx.companyId} AND kind = ${KIND} RETURNING last4`);
    if (!gone) return { removed: false, aiTurnedOff: false };
    const off = await tx.maybeOne<{ company_id: string }>(sql`
      UPDATE scan_settings SET ai_enabled = false, revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId} AND ai_enabled RETURNING company_id`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "scan.api_key_removed",
      entityType: "company_secret",
      entityId: ctx.companyId,
      details: { ending: gone.last4, ai_turned_off: Boolean(off) },
    });
    return { removed: true, aiTurnedOff: Boolean(off) };
  });
}

export type CompanyApiKey = { ok: true; apiKey: string; version: string } | { ok: false; problem: string };

/** For the scan worker only: the company's key, decrypted, or why it cannot be used. */
export async function readCompanyApiKey(companyId: string, tx: Db = db()): Promise<CompanyApiKey> {
  const row = await tx.maybeOne<{
    key_version: string;
    ciphertext: Buffer;
    iv: Buffer;
    auth_tag: Buffer;
    key_id: string;
  }>(sql`
    SELECT key_version, ciphertext, iv, auth_tag, key_id FROM company_secret
    WHERE company_id = ${companyId} AND kind = ${KIND}`);
  if (!row)
    return {
      ok: false,
      problem:
        "No Anthropic API key has been added for this company, so this scan was not read. An administrator can add it in Settings → Scanning; then read the scan again, or split it by hand.",
    };
  const apiKey = openSecret(
    { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyId: row.key_id },
    binding(companyId),
  );
  if (!apiKey)
    return {
      ok: false,
      problem:
        "The company's API key cannot be read on this computer, so this scan was not read. An administrator can enter it again in Settings → Scanning; then read the scan again, or split it by hand.",
    };
  return { ok: true, apiKey, version: row.key_version };
}

/** Anthropic refused the key while reading: shown on Settings → Scanning until it is replaced. */
export async function markApiKeyRefused(companyId: string, version: string, message: string) {
  await db().exec(sql`
    UPDATE company_secret SET check_status = 'refused', check_note = ${message}, checked_at = now()
    WHERE company_id = ${companyId} AND kind = ${KIND} AND key_version = ${version}`);
}

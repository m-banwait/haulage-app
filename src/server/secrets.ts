import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * v1.1 · Encrypts secrets a company gives the app (its own Anthropic API key), so the database and
 * its backups never hold them in readable form. AES-256-GCM, with the company and the kind of secret
 * bound in, so a value copied to another company or another field does not decrypt.
 *
 * The encryption key ("app secrets key") is 32 random bytes, kept outside the database:
 * - APP_SECRETS_KEY (base64), when set. In AWS it comes from Secrets Manager.
 * - Otherwise the file app-secrets.key in SECRETS_DIR (default .data/secrets; in Docker the
 *   "haulage_secrets" volume), created the first time a secret is saved.
 * That key is not in backups: after restoring on another computer, administrators enter their
 * companies' API keys again.
 */

const KEY_FILE = "app-secrets.key";

export class SecretsKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretsKeyError";
  }
}

function secretsDir(): string {
  // Outside the app code; the comment stops the build bundling the project folder.
  return path.resolve(/*turbopackIgnore: true*/ process.env.SECRETS_DIR ?? ".data/secrets");
}

function parseKey(text: string, where: string): Buffer {
  const key = Buffer.from(text.trim(), "base64");
  if (key.length !== 32) throw new SecretsKeyError(`${where} must be 32 random bytes, written in base64.`);
  return key;
}

let cached: Buffer | null = null;

/** The app secrets key, or null when none exists yet (and `create` is false). */
function secretsKey(create: boolean): Buffer | null {
  if (cached) return cached;
  const fromEnv = process.env.APP_SECRETS_KEY;
  if (fromEnv && fromEnv.trim()) {
    cached = parseKey(fromEnv, "APP_SECRETS_KEY");
    return cached;
  }
  const dir = secretsDir();
  const file = path.join(dir, KEY_FILE);
  if (!existsSync(file)) {
    if (!create) return null;
    createKeyFile(dir, file);
  }
  cached = parseKey(readFileSync(file, "utf8"), `The file ${file}`);
  return cached;
}

/** Writes a new key file. Two processes doing this at once end up with the same file. */
function createKeyFile(dir: string, file: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const data = `${randomBytes(32).toString("base64")}\n`;
  const tmp = path.join(dir, `.${KEY_FILE}.${process.pid}.${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  try {
    // A hard link appears whole, and fails if another process made the file first.
    linkSync(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      try {
        writeFileSync(file, data, { mode: 0o600, flag: "wx" });
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException).code !== "EEXIST") throw err2;
      }
    }
  } finally {
    unlinkSync(tmp);
  }
}

/** A short fingerprint of an encryption key. It does not reveal the key. */
function fingerprint(key: Buffer): string {
  return createHash("sha256").update("haulage-app-secrets-key-id:").update(key).digest("hex").slice(0, 16);
}

/** The fingerprint of this computer's app secrets key, or null when there is none (or it is damaged). */
export function currentSecretsKeyId(): string | null {
  try {
    const key = secretsKey(false);
    return key ? fingerprint(key) : null;
  } catch {
    return null;
  }
}

export interface Sealed {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyId: string;
}

/** Encrypts a secret; creates the app secrets key on first use. */
export function sealSecret(plaintext: string, binding: string): Sealed {
  const key = secretsKey(true)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(binding, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyId: fingerprint(key) };
}

/** Decrypts a secret, or returns null when this computer cannot (other key, or altered data). */
export function openSecret(sealed: Sealed, binding: string): string | null {
  let key: Buffer | null;
  try {
    key = secretsKey(false);
  } catch {
    return null;
  }
  if (!key || fingerprint(key) !== sealed.keyId) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.iv);
    decipher.setAAD(Buffer.from(binding, "utf8"));
    decipher.setAuthTag(sealed.authTag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Tests only: forget the key read earlier, so a changed SECRETS_DIR or APP_SECRETS_KEY is used. */
export function forgetSecretsKeyForTests() {
  cached = null;
}

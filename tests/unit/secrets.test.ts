import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  currentSecretsKeyId,
  forgetSecretsKeyForTests,
  openSecret,
  sealSecret,
  SecretsKeyError,
} from "@/server/secrets";

const KEY = "sk-ant-api03-invented-test-key-not-real-0000";
const saved = { dir: process.env.SECRETS_DIR, key: process.env.APP_SECRETS_KEY };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "haulage-secrets-unit-"));
  process.env.SECRETS_DIR = dir;
  delete process.env.APP_SECRETS_KEY;
  forgetSecretsKeyForTests();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (saved.dir === undefined) delete process.env.SECRETS_DIR;
  else process.env.SECRETS_DIR = saved.dir;
  if (saved.key === undefined) delete process.env.APP_SECRETS_KEY;
  else process.env.APP_SECRETS_KEY = saved.key;
  forgetSecretsKeyForTests();
});

describe("encrypted company secrets", () => {
  it("encrypts and decrypts, and the stored form does not contain the key", () => {
    expect(currentSecretsKeyId()).toBeNull();
    const sealed = sealSecret(KEY, "company:a:anthropic_api_key");
    expect(existsSync(path.join(dir, "app-secrets.key"))).toBe(true);
    expect(sealed.ciphertext.toString("utf8")).not.toContain("sk-ant");
    expect(sealed.ciphertext.toString("base64")).not.toContain(Buffer.from(KEY).toString("base64"));
    expect(sealed.keyId).toBe(currentSecretsKeyId());
    expect(openSecret(sealed, "company:a:anthropic_api_key")).toBe(KEY);
    // A new random IV each time.
    expect(sealSecret(KEY, "company:a:anthropic_api_key").iv.equals(sealed.iv)).toBe(false);
  });

  it("does not decrypt for another company, or after the data was altered", () => {
    const sealed = sealSecret(KEY, "company:a:anthropic_api_key");
    expect(openSecret(sealed, "company:b:anthropic_api_key")).toBeNull();
    const altered = Buffer.from(sealed.ciphertext);
    altered[0] = altered[0]! ^ 1;
    expect(openSecret({ ...sealed, ciphertext: altered }, "company:a:anthropic_api_key")).toBeNull();
  });

  it("cannot be read on a computer with a different key (as after restoring elsewhere)", () => {
    const sealed = sealSecret(KEY, "company:a:anthropic_api_key");
    const other = mkdtempSync(path.join(tmpdir(), "haulage-secrets-unit-other-"));
    try {
      process.env.SECRETS_DIR = other;
      forgetSecretsKeyForTests();
      expect(currentSecretsKeyId()).toBeNull();
      expect(openSecret(sealed, "company:a:anthropic_api_key")).toBeNull();
      sealSecret("something else", "company:z:anthropic_api_key");
      expect(currentSecretsKeyId()).not.toBe(sealed.keyId);
      expect(openSecret(sealed, "company:a:anthropic_api_key")).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("keeps using the key file it created", () => {
    const sealed = sealSecret(KEY, "company:a:anthropic_api_key");
    const file = readFileSync(path.join(dir, "app-secrets.key"), "utf8");
    forgetSecretsKeyForTests();
    expect(openSecret(sealed, "company:a:anthropic_api_key")).toBe(KEY);
    expect(readFileSync(path.join(dir, "app-secrets.key"), "utf8")).toBe(file);
  });

  it("uses APP_SECRETS_KEY when it is set, and rejects a key of the wrong size", () => {
    process.env.APP_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
    forgetSecretsKeyForTests();
    const sealed = sealSecret(KEY, "company:a:anthropic_api_key");
    expect(existsSync(path.join(dir, "app-secrets.key"))).toBe(false);
    expect(openSecret(sealed, "company:a:anthropic_api_key")).toBe(KEY);

    process.env.APP_SECRETS_KEY = Buffer.alloc(16, 7).toString("base64");
    forgetSecretsKeyForTests();
    expect(() => sealSecret(KEY, "company:a:anthropic_api_key")).toThrow(SecretsKeyError);
    expect(currentSecretsKeyId()).toBeNull();
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { validation } from "./errors";

/**
 * Private evidence storage. Locally: a folder outside the web root (Docker volume in compose).
 * Files are only ever served through an authorised route that checks company membership.
 * The AWS deployment will use a private S3 bucket behind the same interface.
 */
const ALLOWED: Record<string, string> = {
  "application/pdf": "PDF",
  "image/jpeg": "JPEG image",
  "image/png": "PNG image",
  "image/webp": "WebP image",
  "image/heic": "HEIC image",
  "image/heif": "HEIF image",
};

export const ALLOWED_UPLOAD_LABEL = "PDF, JPEG, PNG, WebP or HEIC";

function root(): string {
  // Uploaded files live outside the app code; the comment stops the build bundling the project folder.
  return path.resolve(/*turbopackIgnore: true*/ process.env.FILE_STORAGE_DIR ?? ".data/files");
}

export function maxUploadBytes(): number {
  return Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024;
}

const KEY_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

function keyPath(key: string): string {
  if (!KEY_RE.test(key)) throw new Error("Invalid storage key");
  return path.join(root(), ...key.split("/"));
}

export interface PreparedFile {
  fileId: string;
  storageKey: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  originalName: string;
  bytes: Buffer;
}

/** A narrower rule than evidence uploads, e.g. company logos. */
export interface UploadRule {
  types: string[];
  /** Shown in the error, e.g. "PNG or JPEG". */
  typesLabel: string;
  maxBytes: number;
  /** Shown in the error, e.g. "2 MB". */
  maxLabel: string;
}

/** Validates size and the actual file type (by content, not by name). */
export async function prepareUpload(companyId: string, file: File, rule?: UploadRule): Promise<PreparedFile> {
  if (file.size === 0) throw validation("The file is empty.", { file: "The file is empty." });
  const maxBytes = rule?.maxBytes ?? maxUploadBytes();
  if (file.size > maxBytes) {
    const msg = `Files can be up to ${rule?.maxLabel ?? `${process.env.MAX_UPLOAD_MB ?? 15} MB`}.`;
    throw validation(msg, { file: msg });
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  const detected = await fileTypeFromBuffer(bytes);
  const allowed = rule
    ? rule.types.includes(detected?.mime ?? "")
    : Boolean(detected && ALLOWED[detected.mime]);
  if (!detected || !allowed) {
    const msg = `Only ${rule?.typesLabel ?? ALLOWED_UPLOAD_LABEL} files can be ${rule ? "used" : "attached"}.`;
    throw validation(msg, { file: msg });
  }
  const fileId = randomUUID();
  const originalName = (file.name || "attachment").replace(/[^\w.\- ()]+/g, "_").slice(0, 120);
  return {
    fileId,
    storageKey: `${companyId}/${fileId}`,
    contentType: detected.mime,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    originalName,
    bytes,
  };
}

/** A document the app made itself (an issued invoice PDF), stored like any private file. */
export function prepareGenerated(
  companyId: string,
  bytes: Buffer,
  name: string,
  contentType: string,
): PreparedFile {
  const fileId = randomUUID();
  return {
    fileId,
    storageKey: `${companyId}/${fileId}`,
    contentType,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    originalName: name.replace(/[^\w.\- ()]+/g, "_").slice(0, 120),
    bytes,
  };
}

export async function writeStoredFile(storageKey: string, bytes: Buffer): Promise<void> {
  const p = keyPath(storageKey);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, bytes, { flag: "wx" });
}

export async function readStoredFile(storageKey: string): Promise<Buffer> {
  return readFile(keyPath(storageKey));
}

export async function deleteStoredFileQuietly(storageKey: string): Promise<void> {
  await rm(keyPath(storageKey), { force: true }).catch(() => undefined);
}

/** Demo reset only: removes the demo company's files. */
export async function removeCompanyFiles(companyId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(companyId)) throw new Error("Invalid company id");
  await rm(path.join(root(), companyId), { recursive: true, force: true });
}

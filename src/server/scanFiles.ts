import { fileTypeFromBuffer } from "file-type";
import { degrees, PDFDocument } from "pdf-lib";
import { validation } from "./errors";
import { prepareGenerated, type PreparedFile } from "./storage";

/**
 * S01 · Scanned tickets: the original exactly as received, and a working copy that people see and
 * the readers read. Photos are turned upright (camera orientation plus any rotation chosen before
 * upload), converted from HEIC and reduced to a size the reader accepts. PDFs keep their pages;
 * a rotation chosen before upload is applied to every page of the working copy.
 */

export const SCAN_TYPES: Record<string, "pdf" | "image"> = {
  "application/pdf": "pdf",
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "image/heic": "image",
  "image/heif": "image",
};

export const SCAN_TYPES_LABEL = "PDF, JPEG, PNG, WebP or HEIC (iPhone)";

/** Long edge of the working image: enough for handwriting, small enough for the reader. */
const WORK_LONG_EDGE = 2400;

export function scanMaxBytes(): number {
  return Number(process.env.SCAN_MAX_UPLOAD_MB ?? 40) * 1024 * 1024;
}

export interface PreparedScan {
  original: PreparedFile;
  /** The same object as `original` when nothing needed changing (an unrotated PDF). */
  work: PreparedFile;
  kind: "pdf" | "image";
  pageCount: number;
}

function baseName(name: string) {
  return name.replace(/\.[^.]+$/, "") || "scan";
}

async function loadPdf(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const encrypted = (err as Error).name === "EncryptedPDFError" || /encrypt/i.test((err as Error).message);
    const msg = encrypted
      ? "This PDF is password-protected. Save it without a password and upload it again."
      : "This PDF could not be opened. Scan or save it again and upload the new file.";
    throw validation(msg, { file: msg });
  }
}

/** Validates the real file type and size, then makes the working copy. Nothing is stored yet. */
export async function prepareScan(
  companyId: string,
  input: { name: string; bytes: Buffer },
  rotation: 0 | 90 | 180 | 270,
): Promise<PreparedScan> {
  if (input.bytes.length === 0) throw validation("The file is empty.", { file: "The file is empty." });
  if (input.bytes.length > scanMaxBytes()) {
    const msg = `Scans can be up to ${process.env.SCAN_MAX_UPLOAD_MB ?? 40} MB. Scan at a lower resolution or split the file.`;
    throw validation(msg, { file: msg });
  }
  const detected = await fileTypeFromBuffer(input.bytes);
  const kind = detected ? SCAN_TYPES[detected.mime] : undefined;
  if (!detected || !kind) {
    const msg = `Only ${SCAN_TYPES_LABEL} files can be scanned.`;
    throw validation(msg, { file: msg });
  }
  const original = prepareGenerated(
    companyId,
    input.bytes,
    input.name || `scan.${detected.ext}`,
    detected.mime,
  );

  if (kind === "pdf") {
    const doc = await loadPdf(input.bytes);
    const pageCount = doc.getPageCount();
    if (pageCount === 0) throw validation("This PDF has no pages.", { file: "This PDF has no pages." });
    if (rotation === 0) return { original, work: original, kind, pageCount };
    for (const page of doc.getPages()) {
      page.setRotation(degrees((page.getRotation().angle + rotation) % 360));
    }
    const bytes = Buffer.from(await doc.save());
    const work = prepareGenerated(
      companyId,
      bytes,
      `${baseName(original.originalName)}.pdf`,
      "application/pdf",
    );
    return { original, work, kind, pageCount };
  }

  let source: Buffer = input.bytes;
  if (detected.mime === "image/heic" || detected.mime === "image/heif") {
    try {
      const convert = (await import("heic-convert")).default;
      source = Buffer.from(
        await convert({ buffer: new Uint8Array(input.bytes), format: "JPEG", quality: 0.92 }),
      );
    } catch {
      const msg = "This HEIC photo could not be converted. Take the photo again or save it as JPEG.";
      throw validation(msg, { file: msg });
    }
  }
  const sharp = (await import("sharp")).default;
  let bytes: Buffer;
  try {
    bytes = await sharp(source, { failOn: "error" })
      .rotate() // camera orientation (EXIF)
      .rotate(rotation)
      .resize({ width: WORK_LONG_EDGE, height: WORK_LONG_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer();
  } catch {
    const msg = "This image could not be read. Take the photo again or save it as JPEG.";
    throw validation(msg, { file: msg });
  }
  const work = prepareGenerated(companyId, bytes, `${baseName(original.originalName)}.jpg`, "image/jpeg");
  return { original, work, kind, pageCount: 1 };
}

/** A new PDF holding only the given pages (1-based, in the order given). */
export async function pdfPages(pdfBytes: Uint8Array, pages: number[]): Promise<Buffer> {
  const src = await loadPdf(pdfBytes);
  const out = await PDFDocument.create();
  const subject = src.getSubject();
  if (subject) out.setSubject(subject);
  const copied = await out.copyPages(
    src,
    pages.map((p) => p - 1),
  );
  for (const p of copied) out.addPage(p);
  return Buffer.from(await out.save());
}

export async function pdfPageCount(pdfBytes: Uint8Array): Promise<number> {
  return (await loadPdf(pdfBytes)).getPageCount();
}

/** The Subject line of a PDF (used only by the test reader, which keeps its fixture there). */
export async function pdfSubject(pdfBytes: Uint8Array): Promise<string | null> {
  return (await loadPdf(pdfBytes)).getSubject() ?? null;
}

/**
 * "1-3, 5, 5, 7-8" → [[1,2,3],[5],[5],[7,8]]. Each group becomes one ticket; a page listed twice
 * holds two tickets (two slips on one sheet).
 */
export function parsePageGroups(text: string, pageCount: number): number[][] | string {
  const groups: number[][] = [];
  const parts = text
    .split(/[,;\n]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "Enter the pages of each ticket, for example 1, 2-3, 4.";
  for (const part of parts) {
    const m = /^(\d{1,4})(?:\s*[-–]\s*(\d{1,4}))?$/.exec(part);
    if (!m) return `"${part}" is not a page or a range like 2-3.`;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    if (from < 1 || to > pageCount || to < from) return `"${part}" is outside pages 1 to ${pageCount}.`;
    const group: number[] = [];
    for (let p = from; p <= to; p++) group.push(p);
    groups.push(group);
  }
  if (groups.length > 200) return "Split at most 200 tickets at a time.";
  return groups;
}

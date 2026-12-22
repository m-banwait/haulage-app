import { PDFDocument, StandardFonts } from "pdf-lib";
import type { FakeFixture } from "@/server/scanReaders";

/**
 * A scanned-ticket PDF for tests: each page shows invented ticket text, and the test reader's
 * answers are stored as JSON in the PDF's Subject. All names and numbers are made up.
 */
export async function ticketPdf(pages: string[][], fixture: FakeFixture | null): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 792]);
    lines.forEach((line, i) => page.drawText(line, { x: 60, y: 720 - i * 24, size: 16, font }));
  }
  if (fixture) doc.setSubject(JSON.stringify(fixture));
  return Buffer.from(await doc.save());
}

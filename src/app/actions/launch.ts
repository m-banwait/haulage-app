"use server";

import {
  commitDirectoryImport,
  DIRECTORY_IMPORTS,
  isDirectoryKind,
  previewDirectoryImport,
} from "@/domain/directoryImport";
import {
  goLive,
  recordDailyReconciliation,
  setChecklistHidden,
  setCutoverDate,
  setOwner,
  signOff,
} from "@/domain/launch";
import { postOpening, previewOpening, verifyOpeningBatch } from "@/domain/openingBalances";
import { formatCents } from "@/lib/money";
import { formatDate } from "@/lib/dates";
import { act, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import type { CsvPreview } from "@/components/csv-import";
import { validation } from "@/server/errors";
import { setExportPolicy } from "@/server/exports";

async function importText(fd: FormData): Promise<{ fileName: string; text: string }> {
  const file = fileOf(fd);
  if (file) {
    if (file.size > 4 * 1024 * 1024)
      throw validation("Use a CSV file under 4 MB.", { file: "Use a CSV file under 4 MB." });
    return { fileName: file.name, text: await file.text() };
  }
  const text = String(fd.get("text") ?? "");
  if (!text.trim())
    throw validation("Choose a CSV file or paste the rows.", {
      file: "Choose a CSV file or paste the rows.",
    });
  if (text.length > 4 * 1024 * 1024) throw validation("Paste less than 4 MB of text.");
  return { fileName: String(fd.get("file_name") ?? "") || "pasted.csv", text };
}

// ----------------------------------------------------------------- Launch page
export async function setCutoverAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await setCutoverDate(ctx, { cutover_date: fd.get("cutover_date"), revision: fd.get("revision") });
    return { ok: true, message: "Cutover date saved." };
  });
}

export async function signOffAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const outcome = String(fd.get("outcome") ?? "done");
    await signOff(ctx, { item: fd.get("item"), outcome, note: fd.get("note") });
    return {
      ok: true,
      message:
        outcome === "reopened"
          ? "Reopened."
          : outcome === "not_applicable"
            ? "Marked as not needed."
            : "Signed off.",
    };
  });
}

export async function setOwnerAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await setOwner(ctx, { area: fd.get("area"), user_id: fd.get("user_id") });
    return { ok: true, message: "Owner saved." };
  });
}

export async function goLiveAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await goLive(ctx, { note: fd.get("note") });
    return { ok: true, message: "Recorded: the company is live." };
  });
}

export async function dailyReconciliationAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await recordDailyReconciliation(ctx, {
      check_date: fd.get("check_date"),
      note: fd.get("note"),
    });
    return {
      ok: true,
      message:
        r.difference === 0
          ? "Saved: every figure agrees."
          : `Saved with an explained difference of ${formatCents(r.difference)}.`,
    };
  });
}

export async function checklistVisibilityAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const hide = fd.get("hide") === "1";
    await setChecklistHidden(ctx, hide);
    return {
      ok: true,
      message: hide
        ? "Checklist hidden. Settings → Launch still shows it."
        : "Checklist shown on the Overview.",
    };
  });
}

// ----------------------------------------------------------------- Opening balances
export async function previewOpeningAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await importText(fd);
    const p = await previewOpening(ctx, fileName, text);
    const notices: string[] = [];
    if (p.previousBatch) {
      notices.push(
        `This exact file was posted on ${formatDate(p.previousBatch.posted_at.toISOString().slice(0, 10))}. Posting it again adds nothing.`,
      );
    }
    if (p.cutover)
      notices.push(`Cutover date: ${formatDate(p.cutover)}. Every date in the file must be before it.`);
    const t = p.totals;
    const preview: CsvPreview = {
      fileName: p.fileName,
      headers: [
        "Type",
        "Customer",
        "Invoice or reference",
        "Date",
        "Ticket",
        "Truck",
        "Paid to",
        "Total",
        "Tax",
        "Paid",
        "Tax reported before",
        "Payee paid before",
      ],
      rows: p.rows.map((r) => ({
        rowNumber: r.rowNumber,
        status: r.status,
        errors: r.errors,
        cells: [
          r.kind === "unapplied_cash" ? "Unapplied cash" : r.kind === "ticket" ? "Ticket" : "",
          r.customer,
          r.document,
          r.date,
          r.ticket,
          r.truck,
          r.payee,
          r.gross ? formatCents(r.gross) : "",
          r.kind === "ticket" ? formatCents(r.tax) : "",
          r.kind === "ticket" ? formatCents(r.paid) : "",
          r.taxReportedBefore === null ? "" : r.taxReportedBefore ? "Yes" : "No",
          r.payeePaidBefore === null ? "" : r.payeePaidBefore ? "Yes" : "No",
        ],
      })),
      counts: p.counts,
      headerErrors: p.headerErrors,
      notices,
      summary: [
        { label: "Opening invoices", value: String(t.invoices) },
        { label: "Tickets", value: String(t.tickets) },
        { label: "Billed (with tax)", value: formatCents(t.gross) },
        { label: "Paid before cutover", value: formatCents(t.paidBefore) },
        { label: "Owing at cutover", value: formatCents(t.open) },
        { label: "GST/HST already reported", value: formatCents(t.taxReportedBefore) },
        { label: "GST/HST to report in the app", value: formatCents(t.taxToReport) },
        {
          label: "Driver or broker already paid",
          value: `${t.payeesPaid} ticket${t.payeesPaid === 1 ? "" : "s"}`,
        },
        { label: "Pay held until checked", value: `${t.payeesHeld} ticket${t.payeesHeld === 1 ? "" : "s"}` },
        { label: "Unapplied cash", value: `${formatCents(t.unappliedCash)} (${t.unappliedCount})` },
      ],
    };
    return { ok: true, data: { preview, text, fileName } };
  });
}

export async function postOpeningAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await importText(fd);
    const r = await postOpening(ctx, fileName, text, { requestKey: requestKeyOf(fd) });
    return {
      ok: true,
      message: `Posted ${r.tickets} ticket${r.tickets === 1 ? "" : "s"} on ${r.invoices} opening invoice${r.invoices === 1 ? "" : "s"} and ${r.receipts} opening receipt${r.receipts === 1 ? "" : "s"}.${r.skipped ? ` ${r.skipped} row(s) were already in the app.` : ""} Check the batch next.`,
      data: { link: `/settings/launch/opening?batch=${r.batchId}`, linkLabel: "Open the batch" },
    };
  });
}

export async function verifyOpeningAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const id = String(fd.get("id") ?? "");
    const r = await verifyOpeningBatch(ctx, id, { note: fd.get("note") });
    // The form is replaced by "Checked by …" once the batch is checked, so the page shows the result.
    return { ok: true, redirectTo: `/settings/launch/opening?batch=${id}&released=${r.released}` };
  });
}

// ----------------------------------------------------------------- Directory imports
export async function previewDirectoryAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const kind = fd.get("kind");
    if (!isDirectoryKind(kind)) throw validation("Choose what to import.");
    const { fileName, text } = await importText(fd);
    const p = await previewDirectoryImport(ctx, kind, fileName, text);
    const preview: CsvPreview = {
      fileName: p.fileName,
      headers: p.headers,
      rows: p.rows.map(({ rowNumber, status, errors, cells }) => ({ rowNumber, status, errors, cells })),
      counts: p.counts,
      headerErrors: p.headerErrors,
    };
    return { ok: true, data: { preview, text, fileName } };
  });
}

export async function commitDirectoryAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const kind = fd.get("kind");
    if (!isDirectoryKind(kind)) throw validation("Choose what to import.");
    const { fileName, text } = await importText(fd);
    const r = await commitDirectoryImport(ctx, kind, fileName, text);
    const label = DIRECTORY_IMPORTS[kind].label.toLowerCase();
    return {
      ok: true,
      message: `${r.created} ${label} added.${r.skipped ? ` ${r.skipped} row(s) skipped.` : ""}${r.failed.length ? ` ${r.failed.length} row(s) could not be added: ${r.failed.map((f) => `row ${f.row}: ${f.message}`).join(" ")}` : ""}`,
    };
  });
}

// ----------------------------------------------------------------- Exports
export async function exportPolicyAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await setExportPolicy(ctx, formObject(fd));
    return { ok: true, message: "Saved." };
  });
}

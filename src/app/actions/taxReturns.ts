"use server";

import { approveAndLock } from "@/domain/taxReturnExports";
import {
  addOutsideEntry,
  decideOutsideEntry,
  importOutsideEntries,
  previewOutsideImport,
  reconcileOutside,
  recordFiling,
  recordRemittance,
  reviewTaxEvent,
  unlockReturn,
  withdrawRemittance,
} from "@/domain/taxReturns";
import { act, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { validation } from "@/server/errors";

const idOf = (fd: FormData, name = "id") => String(fd.get(name) ?? "");

async function csvText(fd: FormData): Promise<{ fileName: string; text: string }> {
  const file = fileOf(fd);
  if (file) {
    if (file.size > 2 * 1024 * 1024)
      throw validation("Use a CSV file under 2 MB.", { file: "Use a CSV file under 2 MB." });
    return { fileName: file.name, text: await file.text() };
  }
  const text = String(fd.get("text") ?? "");
  if (!text.trim()) throw validation("Choose a CSV file.", { file: "Choose a CSV file." });
  if (text.length > 2 * 1024 * 1024) throw validation("Use a CSV file under 2 MB.");
  return { fileName: String(fd.get("file_name") ?? "") || "outside-entries.csv", text };
}

export async function addOutsideEntryAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addOutsideEntry(ctx, idOf(fd, "period_id"), formObject(fd), fileOf(fd), requestKeyOf(fd));
    return {
      ok: true,
      message: "Outside entry saved. It counts once a tax reviewer accepts it.",
    };
  });
}

export async function previewOutsideImportAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await csvText(fd);
    const preview = await previewOutsideImport(ctx, idOf(fd, "period_id"), fileName, text);
    return { ok: true, data: { preview, text, fileName } };
  });
}

export async function importOutsideEntriesAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await csvText(fd);
    const r = await importOutsideEntries(ctx, idOf(fd, "period_id"), fileName, text, requestKeyOf(fd));
    return {
      ok: true,
      message: r.replay
        ? "This file was already imported for this period. Nothing changed."
        : `${r.added} entr${r.added === 1 ? "y" : "ies"} added for review.${r.already ? ` ${r.already} already recorded, skipped.` : ""}`,
    };
  });
}

export async function decideOutsideEntryAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await decideOutsideEntry(ctx, idOf(fd), formObject(fd));
    return {
      ok: true,
      message:
        r.status === "accepted" ? "Entry accepted. It now counts on the worksheet." : "Entry withdrawn.",
    };
  });
}

export async function reconcileOutsideAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    await reconcileOutside(ctx, idOf(fd, "period_id"), input);
    return {
      ok: true,
      message:
        input.decision === "none"
          ? "Recorded: nothing outside the app for this period."
          : input.decision === "pending"
            ? "Reconciliation reopened."
            : "Outside records reconciled to your books.",
    };
  });
}

export async function reviewTaxEventAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await reviewTaxEvent(ctx, formObject(fd));
    return { ok: true, message: "Review note saved." };
  });
}

export async function approveReturnAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const periodId = idOf(fd, "period_id");
    const r = await approveAndLock(ctx, periodId, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/gst-hst/${periodId}?tab=filing&done=locked&v=${r.version}` };
  });
}

export async function unlockReturnAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const periodId = idOf(fd, "period_id");
    await unlockReturn(ctx, periodId, formObject(fd));
    return { ok: true, redirectTo: `/gst-hst/${periodId}?done=unlocked` };
  });
}

export async function recordFilingAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const periodId = idOf(fd, "period_id");
    const r = await recordFiling(ctx, periodId, formObject(fd));
    return {
      ok: true,
      redirectTo: `/gst-hst/${periodId}?tab=filing&done=${r.corrected ? "filing_corrected" : "filed"}`,
    };
  });
}

export async function recordRemittanceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await recordRemittance(ctx, idOf(fd, "period_id"), formObject(fd), requestKeyOf(fd));
    return { ok: true, message: "Recorded." };
  });
}

export async function withdrawRemittanceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await withdrawRemittance(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Withdrawn. It stays in the history." };
  });
}

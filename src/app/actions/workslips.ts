"use server";

import {
  approveWorkslip,
  attachEvidence,
  changeWorkslipStatus,
  createFromSameSheet,
  createWorkslip,
  decideDuplicate,
  removeAttachment,
  updateWorkslip,
} from "@/domain/workslips";
import { act, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

export async function createWorkslipAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    const ws = await createWorkslip(ctx, input, { requestKey: requestKeyOf(fd), file: fileOf(fd) });
    const done = input.intent === "submit" ? "submitted" : "draft";
    return { ok: true, redirectTo: `/workslips/${ws.id}?done=${done}` };
  });
}

export async function updateWorkslipAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    const ws = await updateWorkslip(ctx, idOf(fd), input, { requestKey: requestKeyOf(fd) });
    const done = input.intent === "submit" ? "submitted" : "saved";
    // v1.1: checking scanned drafts one after another (only paths inside the app).
    const next = typeof input.after_save === "string" ? input.after_save : "";
    if (/^\/(workslips\/[0-9a-f-]{36}\/edit|scans\/[0-9a-f-]{36})$/.test(next)) {
      return { ok: true, redirectTo: `${next}?prev=${encodeURIComponent(ws.number)}&prev_done=${done}` };
    }
    return { ok: true, redirectTo: `/workslips/${ws.id}?done=${done}` };
  });
}

// The panel holding these buttons disappears once the status changes, so the confirmation is
// shown at the top of the workslip page instead (see DONE_MESSAGE there).
const STATUS_DONE: Record<string, string> = {
  submit: "submitted",
  request_correction: "correction",
  reject: "rejected",
  reopen: "reopened",
};

export async function changeStatusAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    await changeWorkslipStatus(
      ctx,
      idOf(fd),
      { action: input.action, reason: input.reason, revision: input.revision },
      { requestKey: requestKeyOf(fd) },
    );
    const done = STATUS_DONE[String(input.action)] ?? "saved";
    return { ok: true, redirectTo: `/workslips/${idOf(fd)}?done=${done}` };
  });
}

export async function approveAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await approveWorkslip(ctx, idOf(fd), { revision: fd.get("revision") }, { requestKey: requestKeyOf(fd) });
    const next = String(fd.get("next") ?? "");
    if (next.startsWith("/workslips")) return { ok: true, redirectTo: next };
    return { ok: true, redirectTo: `/workslips/${idOf(fd)}?done=approved` };
  });
}

export async function duplicateDecisionAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    const r = await decideDuplicate(
      ctx,
      idOf(fd),
      {
        other_workslip_id: input.other_workslip_id,
        decision: input.decision,
        reason: input.reason,
        also_attach: input.also_attach,
        revision: input.revision,
      },
      { requestKey: requestKeyOf(fd) },
    );
    return {
      ok: true,
      message:
        r.decision === "duplicate"
          ? "Marked as a duplicate and rejected."
          : "Kept as a separate ticket. The reason is recorded.",
    };
  });
}

export async function attachAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await attachEvidence(ctx, idOf(fd), fileOf(fd));
    return {
      ok: true,
      message: r.sameFileOn.length
        ? `File attached. The same file is already on ${r.sameFileOn.join(", ")} — check for a duplicate.`
        : "File attached.",
    };
  });
}

export async function removeAttachmentAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await removeAttachment(ctx, idOf(fd), {
      attachment_id: fd.get("attachment_id"),
      reason: fd.get("reason"),
    });
    return { ok: true, message: "Attachment removed from the ticket. It stays in the history." };
  });
}

export async function sameSheetAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await createFromSameSheet(ctx, idOf(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/workslips/${r.id}/edit?from_sheet=1` };
  });
}

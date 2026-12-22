"use server";

import {
  applyReceipt,
  classifyUnapplied,
  decideReversedAdvance,
  moveAllocation,
  openTickets,
  postReceipt,
  previewReceipt,
  reverseAllocation,
  reverseReceipt,
  savePaymentMethod,
  updateReceiptSettings,
  type OpenTicket,
  type ReceiptPreview,
} from "@/domain/receipts";
import { act, failure, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { requireCtx } from "@/server/session";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

/** UI03: the open tickets of the chosen customer. Reads only; the page is not refreshed. */
export async function loadOpenTicketsAction(
  customerId: string,
): Promise<{ ok: true; tickets: OpenTicket[] } | { ok: false; message: string }> {
  try {
    const ctx = await requireCtx();
    return { ok: true, tickets: await openTickets(ctx, customerId) };
  } catch (err) {
    const f = failure(err);
    return { ok: false, message: f.ok ? "" : f.message };
  }
}

/** UI03 review step: what posting would do. Saves nothing and does not refresh the page. */
export async function previewReceiptAction(
  fd: FormData,
): Promise<{ ok: true; preview: ReceiptPreview } | Extract<ActionResult, { ok: false }>> {
  try {
    const ctx = await requireCtx();
    return { ok: true, preview: await previewReceipt(ctx, formObject(fd)) };
  } catch (err) {
    return failure(err) as Extract<ActionResult, { ok: false }>;
  }
}

export async function postReceiptAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await postReceipt(ctx, formObject(fd), fileOf(fd, "remittance"), {
      requestKey: requestKeyOf(fd),
    });
    return { ok: true, redirectTo: `/receipts/${r.id}?done=posted` };
  });
}

export async function applyReceiptAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await applyReceipt(ctx, idOf(fd), formObject(fd), { requestKey: requestKeyOf(fd) });
    return { ok: true, redirectTo: `/receipts/${idOf(fd)}?done=applied&amount=${r.applied}` };
  });
}

export async function reverseAllocationAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await reverseAllocation(ctx, String(fd.get("allocation_id") ?? ""), formObject(fd), {
      requestKey: requestKeyOf(fd),
    });
    // A full reversal removes the ticket's correction panel, so the page itself shows the result.
    return { ok: true, redirectTo: `/receipts/${r.receiptId}?done=unapplied&amount=${r.amount}` };
  });
}

export async function moveAllocationAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await moveAllocation(ctx, String(fd.get("allocation_id") ?? ""), formObject(fd), {
      requestKey: requestKeyOf(fd),
    });
    return { ok: true, redirectTo: `/receipts/${r.receiptId}?done=moved&amount=${r.amount}` };
  });
}

export async function reverseReceiptAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await reverseReceipt(ctx, idOf(fd), formObject(fd), { requestKey: requestKeyOf(fd) });
    return { ok: true, redirectTo: `/receipts/${idOf(fd)}?done=reversed` };
  });
}

export async function classifyUnappliedAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await classifyUnapplied(ctx, idOf(fd), formObject(fd));
    return {
      ok: true,
      message:
        r.treatment === "advance"
          ? "Recorded as an advance. Its GST/HST is now in the sales tax register."
          : "Decision recorded. No GST/HST is recorded for this money until it pays an invoice.",
    };
  });
}

export async function decideAdvanceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await decideReversedAdvance(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Decision recorded." };
  });
}

export async function updateReceiptSettingsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateReceiptSettings(ctx, formObject(fd));
    return { ok: true, message: "Receipt settings saved." };
  });
}

export async function savePaymentMethodAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await savePaymentMethod(ctx, formObject(fd));
    return { ok: true, message: "Payment methods saved." };
  });
}

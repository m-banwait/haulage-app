"use server";

import { updateBillingSettings, updateCustomerTaxRule, updateCustomerTerms } from "@/domain/billingSettings";
import {
  addTicketsToDraft,
  clearLinePrice,
  createInvoiceDraft,
  createReplacementDraft,
  creditInvoice,
  discardDraft,
  issueInvoice,
  recordDelivery,
  removeDraftLine,
  setLinePrice,
  updateDraftDetails,
} from "@/domain/invoices";
import { act, formObject, requestKeyOf, type ActionResult } from "@/server/action";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

export async function createInvoiceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { id } = await createInvoiceDraft(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/invoices/${id}` };
  });
}

export async function addTicketsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const ids = fd.getAll("workslip_ids").map(String);
    const r = await addTicketsToDraft(ctx, idOf(fd), { workslip_ids: ids, revision: fd.get("revision") });
    const added = r.added.length;
    return {
      ok: true,
      message:
        added === 0
          ? "Those tickets were already on this invoice."
          : `${added === 1 ? "1 ticket" : `${added} tickets`} added and reserved for this invoice.`,
    };
  });
}

export async function removeLineAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await removeDraftLine(ctx, idOf(fd), String(fd.get("line_id") ?? ""), {
      revision: fd.get("revision"),
    });
    return { ok: true, message: `${r.number} removed. It is free to invoice again.` };
  });
}

export async function linePriceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const lineId = String(fd.get("line_id") ?? "");
    if (fd.get("intent") === "clear") {
      await clearLinePrice(ctx, idOf(fd), lineId, { revision: fd.get("revision") });
      return { ok: true, message: "The agreed customer rate is used again." };
    }
    await setLinePrice(ctx, idOf(fd), lineId, {
      unit_price: fd.get("unit_price"),
      reason: fd.get("reason"),
      revision: fd.get("revision"),
    });
    return { ok: true, message: "Price set for this line. The reason is kept in the invoice history." };
  });
}

export async function draftDetailsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateDraftDetails(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Invoice details saved." };
  });
}

export async function discardDraftAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await discardDraft(ctx, idOf(fd), { reason: fd.get("reason"), revision: fd.get("revision") });
    return { ok: true, redirectTo: "/invoices?done=discarded" };
  });
}

export async function issueInvoiceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await issueInvoice(
      ctx,
      idOf(fd),
      { revision: fd.get("revision") },
      { requestKey: requestKeyOf(fd) },
    );
    return { ok: true, redirectTo: `/invoices/${r.id}?done=issued` };
  });
}

export async function creditInvoiceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await creditInvoice(
      ctx,
      idOf(fd),
      {
        reason: fd.get("reason"),
        replace: fd.get("replace"),
        return_money: fd.get("return_money"),
        revision: fd.get("revision"),
      },
      { requestKey: requestKeyOf(fd) },
    );
    return {
      ok: true,
      redirectTo: r.replacementId
        ? `/invoices/${r.replacementId}?done=replacement`
        : `/invoices/${idOf(fd)}?done=credited`,
    };
  });
}

export async function replaceInvoiceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await createReplacementDraft(ctx, idOf(fd));
    return { ok: true, redirectTo: `/invoices/${r.id}?done=replacement` };
  });
}

export async function recordDeliveryAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    await recordDelivery(ctx, {
      ...input,
      invoice_id: input.invoice_id || null,
      credit_note_id: input.credit_note_id || null,
    });
    return { ok: true, message: "Delivery recorded." };
  });
}

// ------------------------------------------------------------------ Settings and customers

export async function billingSettingsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateBillingSettings(ctx, formObject(fd));
    return { ok: true, message: "Invoice settings saved." };
  });
}

export async function customerTermsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateCustomerTerms(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Payment terms saved. They apply to new invoices." };
  });
}

export async function customerTaxRuleAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateCustomerTaxRule(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Sales tax rule saved. It applies to invoices issued from now on." };
  });
}

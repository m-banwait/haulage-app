"use server";

import {
  approveBill,
  cancelBill,
  correctEarlySettlement,
  correctSettlement,
  holdBillLine,
  recheckHolds,
  recordEarlySettlement,
  recordSettlement,
  releaseBillHold,
  releaseHold,
  resolveException,
  setObligationAmount,
  setPurchaseTaxRule,
  updateBillSettings,
  type PayeeKind,
} from "@/domain/payables";
import {
  decideItc,
  invoicesForNotes,
  payeeTicketsForDocument,
  recordSupplierDocument,
  updateSupplierEvidence,
  withdrawSupplierDocument,
} from "@/domain/supplierDocs";
import { act, failure, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { requireCtx } from "@/server/session";

const idOf = (fd: FormData, name = "id") => String(fd.get(name) ?? "");
const kindOf = (v: unknown): PayeeKind => (v === "broker" ? "broker" : "driver");

function movedMessage(r: { drafted: string[]; held: string[] }, none = "Checked. Nothing changed."): string {
  const parts: string[] = [];
  if (r.drafted.length)
    parts.push(`${r.drafted.length} ticket${r.drafted.length === 1 ? "" : "s"} added to a draft bill`);
  if (r.held.length) parts.push(`${r.held.length} still held`);
  return parts.length ? `${parts.join("; ")}.` : none;
}

export async function approveBillAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await approveBill(ctx, idOf(fd), formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/bills/${r.id}?done=approved` };
  });
}

export async function releaseBillHoldAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await releaseBillHold(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Hold released. The bill can be paid." };
  });
}

export async function cancelBillAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await cancelBill(ctx, idOf(fd), formObject(fd));
    return { ok: true, redirectTo: `/bills/${idOf(fd)}?done=cancelled` };
  });
}

export async function recordSettlementAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await recordSettlement(ctx, idOf(fd), formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/bills/${idOf(fd)}?done=settled` };
  });
}

export async function correctSettlementAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await correctSettlement(ctx, idOf(fd), formObject(fd));
    return { ok: true, redirectTo: `/bills/${idOf(fd)}?done=corrected` };
  });
}

export async function holdBillLineAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await holdBillLine(ctx, idOf(fd, "line_id"), formObject(fd), requestKeyOf(fd));
    return {
      ok: true,
      message: r.closed
        ? `${r.workslip} is held. The draft is now empty and closed.`
        : `${r.workslip} is held and taken off the draft.`,
    };
  });
}

export async function releaseHoldAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await releaseHold(ctx, idOf(fd, "hold_id"), formObject(fd));
    return { ok: true, message: movedMessage(r, "Hold released.") };
  });
}

export async function recheckHoldsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await recheckHolds(ctx, formObject(fd));
    return { ok: true, message: movedMessage(r) };
  });
}

export async function setObligationAmountAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await setObligationAmount(ctx, idOf(fd, "obligation_id"), formObject(fd));
    return { ok: true, message: movedMessage(r, "Amount saved.") };
  });
}

export async function resolveExceptionAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await resolveException(ctx, idOf(fd, "exception_id"), formObject(fd));
    return { ok: true, message: "Marked as resolved." };
  });
}

export async function setPurchaseTaxRuleAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await setPurchaseTaxRule(ctx, kindOf(fd.get("payee_type")), idOf(fd), formObject(fd));
    return { ok: true, message: movedMessage(r, "Purchase GST/HST rule saved.") };
  });
}

export async function recordEarlySettlementAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await recordEarlySettlement(
      ctx,
      idOf(fd, "workslip_id"),
      formObject(fd),
      fileOf(fd, "evidence"),
      requestKeyOf(fd),
    );
    return { ok: true, message: "Payment recorded. This ticket will not be proposed for payment again." };
  });
}

export async function correctEarlySettlementAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await correctEarlySettlement(ctx, idOf(fd, "settlement_id"), formObject(fd));
    return { ok: true, message: movedMessage(r, "Payment record corrected.") };
  });
}

export async function updateBillSettingsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateBillSettings(ctx, formObject(fd));
    return { ok: true, message: "Bill settings saved." };
  });
}

// ---------------------------------------------------------------------------------- Supplier documents

type Ticket = Awaited<ReturnType<typeof payeeTicketsForDocument>>[number];

/** The approved tickets of one payee, for the supplier invoice form. Reads only. */
export async function loadPayeeTicketsAction(
  type: string,
  payeeId: string,
): Promise<
  | { ok: true; tickets: Ticket[]; invoices: Array<{ id: string; number: string; document_date: string }> }
  | { ok: false; message: string }
> {
  try {
    const ctx = await requireCtx();
    const kind = kindOf(type);
    const [tickets, invoices] = await Promise.all([
      payeeTicketsForDocument(ctx, kind, payeeId),
      invoicesForNotes(ctx, kind, payeeId),
    ]);
    return { ok: true, tickets, invoices };
  } catch (err) {
    const f = failure(err);
    return { ok: false, message: f.ok ? "" : f.message };
  }
}

export async function recordSupplierDocumentAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await recordSupplierDocument(ctx, formObject(fd), fileOf(fd, "file"), requestKeyOf(fd));
    return { ok: true, redirectTo: `/bills/supplier-invoices/${r.id}?done=recorded` };
  });
}

export async function updateSupplierEvidenceAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateSupplierEvidence(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Evidence saved and checked again." };
  });
}

export async function decideItcAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const id = idOf(fd);
    const r = await decideItc(ctx, id, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/bills/supplier-invoices/${id}?done=${r.status}` };
  });
}

export async function withdrawSupplierDocumentAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await withdrawSupplierDocument(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Document withdrawn. It is kept in the history." };
  });
}

"use server";

import {
  addTaxRegistration,
  createCustomer,
  createPayee,
  setDirectoryStatus,
  updateCustomer,
  updatePayee,
  type PayeeType,
} from "@/domain/directory";
import { act, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { validation } from "@/server/errors";

function payeeType(fd: FormData): PayeeType {
  const t = fd.get("type");
  if (t === "driver" || t === "broker") return t;
  throw validation("Unknown directory type.");
}

const PATH: Record<PayeeType, string> = { driver: "/drivers", broker: "/brokers" };

export async function createCustomerAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await createCustomer(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/customers/${r.id}?done=created` };
  });
}

export async function updateCustomerAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateCustomer(ctx, String(fd.get("id") ?? ""), formObject(fd));
    return { ok: true, message: "Customer details saved." };
  });
}

export async function createPayeeAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const type = payeeType(fd);
    const r = await createPayee(ctx, type, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `${PATH[type]}/${r.id}?done=created` };
  });
}

export async function updatePayeeAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updatePayee(ctx, payeeType(fd), String(fd.get("id") ?? ""), formObject(fd));
    return { ok: true, message: "Details saved." };
  });
}

export async function setDirectoryStatusAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const table = String(fd.get("table") ?? "");
    if (table !== "customer" && table !== "driver" && table !== "broker")
      throw validation("Unknown record type.");
    const status = fd.get("status");
    await setDirectoryStatus(ctx, table, String(fd.get("id") ?? ""), {
      status,
      revision: fd.get("revision"),
    });
    return {
      ok: true,
      message: status === "archived" ? "Archived. Past work keeps its history." : "Reactivated.",
    };
  });
}

export async function addTaxRegistrationAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addTaxRegistration(
      ctx,
      payeeType(fd),
      String(fd.get("payee_id") ?? ""),
      formObject(fd),
      requestKeyOf(fd),
    );
    return { ok: true, message: "GST/HST registration record added. Earlier records are kept." };
  });
}

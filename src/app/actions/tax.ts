"use server";

import {
  addFrequency,
  addTaxRateVersion,
  generatePeriods,
  updatePeriodDueDates,
  updateReturnMode,
  updateTaxProfile,
} from "@/domain/tax";
import { act, formObject, requestKeyOf, type ActionResult } from "@/server/action";

export async function updateTaxProfileAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateTaxProfile(ctx, formObject(fd));
    return { ok: true, message: "GST/HST settings saved." };
  });
}

export async function updateReturnModeAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await updateReturnMode(ctx, formObject(fd));
    return {
      ok: true,
      message: !r.changed
        ? "Nothing changed."
        : r.mode === "app"
          ? "Return preparation is on. GST/HST returns now has the worksheet, approval and filing records."
          : "Return preparation is off. GST/HST now shows sales tax and input tax credits by period, for checking the return you prepare in other software.",
    };
  });
}

export async function addFrequencyAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addFrequency(ctx, formObject(fd), requestKeyOf(fd));
    return {
      ok: true,
      message: "Filing frequency added. An open earlier frequency now ends on the new start date.",
    };
  });
}

export async function generatePeriodsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await generatePeriods(ctx, formObject(fd), requestKeyOf(fd));
    return {
      ok: true,
      message: `${r.count} reporting period${r.count === 1 ? "" : "s"} created with CRA filing and payment deadlines.`,
    };
  });
}

export async function updatePeriodDueDatesAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updatePeriodDueDates(ctx, String(fd.get("id") ?? ""), formObject(fd));
    return { ok: true, message: "Deadlines updated." };
  });
}

export async function addTaxRateAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addTaxRateVersion(ctx, formObject(fd), requestKeyOf(fd));
    return {
      ok: true,
      message:
        "Tax rate version added. The earlier open version of the same code now ends on the new start date.",
    };
  });
}

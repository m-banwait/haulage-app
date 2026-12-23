"use server";

import { removeApiKey, saveApiKey } from "@/domain/apiKeys";
import {
  attachScanToWorkslip,
  closeScan,
  deleteScan,
  readScanAgain,
  reopenScan,
  splitScanByHand,
  updateScanSettings,
} from "@/domain/scans";
import { act, formObject, requestKeyOf, type ActionResult } from "@/server/action";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

export async function saveScanSettingsAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateScanSettings(ctx, formObject(fd));
    return { ok: true, message: "Scanning settings saved." };
  });
}

export async function saveApiKeyAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    // Only the key field is passed on: nothing else from the form is needed.
    const res = await saveApiKey(ctx, { api_key: fd.get("api_key") });
    const checked =
      res.check.status === "accepted"
        ? `Anthropic accepted it.${res.check.note ? ` ${res.check.note}` : ""}`
        : res.check.note;
    return { ok: true, message: `API key saved (ending ${res.last4}). ${checked}` };
  });
}

export async function removeApiKeyAction(): Promise<ActionResult> {
  return act(async (ctx) => {
    const res = await removeApiKey(ctx);
    return {
      ok: true,
      message: "API key removed.",
      redirectTo: `/settings/scanning?key=removed${res.aiTurnedOff ? "&ai=off" : ""}`,
    };
  });
}

export async function splitScanAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const res = await splitScanByHand(ctx, idOf(fd), formObject(fd), { requestKey: requestKeyOf(fd) });
    const first = res.created[0];
    return {
      ok: true,
      message: `${res.created.length} draft${res.created.length === 1 ? "" : "s"} created: ${res.created.map((c) => c.number).join(", ")}.`,
      ...(first ? { redirectTo: `/workslips/${first.workslipId}/edit` } : {}),
    };
  });
}

export async function readScanAgainAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await readScanAgain(ctx, idOf(fd), { revision: fd.get("revision") });
    return {
      ok: true,
      message: "Queued to be read. Drafts already made from this scan are kept as they are.",
    };
  });
}

export async function closeScanAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await closeScan(ctx, idOf(fd), { reason: fd.get("reason"), revision: fd.get("revision") });
    return { ok: true, message: "Scan closed." };
  });
}

export async function deleteScanAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const res = await deleteScan(ctx, idOf(fd), { revision: fd.get("revision") });
    return {
      ok: true,
      message: `${res.number} deleted.`,
      redirectTo: `/scans?view=all&deleted=${encodeURIComponent(res.number)}`,
    };
  });
}

export async function reopenScanAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await reopenScan(ctx, idOf(fd), { revision: fd.get("revision") });
    return { ok: true, message: "Scan reopened." };
  });
}

export async function attachScanAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const res = await attachScanToWorkslip(ctx, {
      scan_ticket_id: fd.get("scan_ticket_id"),
      workslip_id: fd.get("workslip_id"),
    });
    return {
      ok: true,
      message: res.already
        ? `These pages were already attached to ${res.number}.`
        : `Scanned pages attached to ${res.number}. Now mark this draft as a duplicate below.`,
    };
  });
}

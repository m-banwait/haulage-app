"use server";

import {
  addAssignment,
  archiveTruck,
  createTruck,
  endAssignment,
  reactivateTruck,
  removeDayDriver,
  renumberTruck,
  setDayDrivers,
  updateTruck,
} from "@/domain/fleet";
import { commitTruckImport, previewTruckImport } from "@/domain/fleetImport";
import { db } from "@/lib/db";
import { act, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { validation } from "@/server/errors";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

export async function createTruckAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await createTruck(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, redirectTo: `/fleet/${r.id}?done=created` };
  });
}

export async function updateTruckAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateTruck(ctx, idOf(fd), formObject(fd));
    return { ok: true, message: "Truck details saved." };
  });
}

export async function renumberTruckAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    await renumberTruck(ctx, idOf(fd), input);
    return {
      ok: true,
      message: `New unit number ${String(input.unit_number ?? "")} from ${String(input.effective_from ?? "")}. Earlier tickets keep the number recorded on them.`,
    };
  });
}

export async function archiveTruckAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await archiveTruck(ctx, idOf(fd), formObject(fd));
    return { ok: true, redirectTo: `/fleet/${idOf(fd)}?done=archived` };
  });
}

export async function reactivateTruckAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await reactivateTruck(ctx, idOf(fd), formObject(fd));
    return { ok: true, redirectTo: `/fleet/${idOf(fd)}?done=reactivated` };
  });
}

export async function addAssignmentAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addAssignment(ctx, idOf(fd), formObject(fd), requestKeyOf(fd));
    return { ok: true, message: "Assignment added. Past approved tickets keep the payee recorded on them." };
  });
}

export async function endAssignmentAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await endAssignment(ctx, String(fd.get("assignment_id") ?? ""), formObject(fd));
    return { ok: true, redirectTo: `/fleet/${idOf(fd)}?tab=assignments&done=assignment_ended` };
  });
}

export async function setDayDriversAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await setDayDrivers(ctx, idOf(fd), formObject(fd), requestKeyOf(fd));
    const what = r.days === 1 ? "that day" : `those ${r.days} days`;
    return {
      ok: true,
      message:
        r.added === 0
          ? `${r.driverName} was already set for ${what}. Nothing changed.`
          : `${r.driverName} is the driver for ${what}${r.replaced ? ` (replaced ${r.replaced} earlier choice${r.replaced === 1 ? "" : "s"})` : ""}. New tickets suggest them; each ticket can still name someone else.`,
    };
  });
}

export async function removeDayDriverAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await removeDayDriver(ctx, String(fd.get("day_driver_id") ?? ""), formObject(fd));
    const q = new URLSearchParams({ tab: "assignments", done: "day_driver_removed", day: r.workDate });
    return { ok: true, redirectTo: `/fleet/${r.truckId}?${q.toString()}` };
  });
}

async function importText(fd: FormData): Promise<{ fileName: string; text: string }> {
  const file = fileOf(fd);
  if (file) {
    if (file.size > 2 * 1024 * 1024)
      throw validation("Use a CSV file under 2 MB.", { file: "Use a CSV file under 2 MB." });
    return { fileName: file.name, text: await file.text() };
  }
  const text = String(fd.get("text") ?? "");
  if (!text.trim())
    throw validation("Choose a CSV file or paste the rows.", {
      file: "Choose a CSV file or paste the rows.",
    });
  if (text.length > 2 * 1024 * 1024) throw validation("Paste less than 2 MB of text.");
  return { fileName: String(fd.get("file_name") ?? "") || "pasted.csv", text };
}

/** Checks the file without saving anything. Returns the preview rows. */
export async function previewImportAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await importText(fd);
    const preview = await previewTruckImport(db(), ctx, fileName, text);
    return { ok: true, data: { preview, text, fileName } };
  });
}

export async function commitImportAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const { fileName, text } = await importText(fd);
    const r = await commitTruckImport(ctx, fileName, text, requestKeyOf(fd));
    return {
      ok: true,
      message:
        r.created > 0
          ? `${r.created} truck${r.created === 1 ? "" : "s"} added.${r.alreadyImported ? ` ${r.alreadyImported} row(s) were already imported.` : ""}${r.errors ? ` ${r.errors} row(s) with errors were skipped.` : ""}`
          : `Nothing new to add.${r.alreadyImported ? ` ${r.alreadyImported} row(s) were already imported from this file.` : ""}${r.errors ? ` ${r.errors} row(s) with errors were skipped.` : ""}`,
      data: { link: "/fleet?view=all", linkLabel: "Open the fleet", created: r.created },
    };
  });
}

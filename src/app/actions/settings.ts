"use server";

import { removeCompanyLogo, setCompanyLogo, updateCompany } from "@/domain/companies";
import {
  createJob,
  createMaterial,
  createSite,
  createUnit,
  setListItemStatus,
  updateJob,
  updateSite,
} from "@/domain/operations";
import { addCustomerRate, addPayeeRate } from "@/domain/rates";
import { addMember, resetMemberPassword, setMemberStatus, updateMemberRoles } from "@/domain/users";
import { act, fileOf, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { validation } from "@/server/errors";

function idOf(fd: FormData): string {
  return String(fd.get("id") ?? "");
}

/** Repeated checkbox values (roles) arrive as a string or an array. */
function rolesOf(fd: FormData): string[] {
  return fd.getAll("roles").map(String);
}

// ----------------------------------------------------------------- Company and people
export async function updateCompanyAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateCompany(ctx, { ...formObject(fd), revision: fd.get("revision") });
    return { ok: true, message: "Company details saved." };
  });
}

/** One form per logo: its Upload button sets the logo, its Remove button stops using it. */
export async function companyLogoAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const which = fd.get("variant") === "dark" ? "Dark-theme logo" : "Logo";
    if (fd.get("intent") === "remove") {
      const r = await removeCompanyLogo(ctx, fd.get("variant"));
      return {
        ok: true,
        message: r.removed ? `${which} removed.` : `There was no ${which.toLowerCase()} to remove.`,
      };
    }
    const r = await setCompanyLogo(ctx, fd.get("variant"), fileOf(fd));
    return {
      ok: true,
      message:
        r.variant === "dark"
          ? "Dark-theme logo saved. The menu shows it when the Dark theme is on."
          : "Logo saved. It now shows at the top of the menu for everyone in this company.",
    };
  });
}

export async function addMemberAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    const r = await addMember(
      ctx,
      { email: input.email, name: input.name, password: input.password, roles: rolesOf(fd) },
      requestKeyOf(fd),
    );
    return {
      ok: true,
      message: r.createdLogin
        ? "Person added. Give them their email and starting password privately; they can change it from the user menu."
        : "That email already had a sign-in (from another company). They can now switch to this company with their existing password.",
    };
  });
}

export async function updateRolesAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateMemberRoles(ctx, {
      membership_id: fd.get("membership_id"),
      roles: rolesOf(fd),
      revision: fd.get("revision"),
    });
    return { ok: true, message: "Access updated." };
  });
}

export async function memberStatusAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const status = String(fd.get("status") ?? "");
    await setMemberStatus(ctx, {
      membership_id: fd.get("membership_id"),
      status,
      revision: fd.get("revision"),
    });
    return {
      ok: true,
      message: status === "inactive" ? "Access removed. Their history is kept." : "Access restored.",
    };
  });
}

export async function resetPasswordAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const r = await resetMemberPassword(ctx, {
      membership_id: fd.get("membership_id"),
      password: fd.get("password"),
    });
    return {
      ok: true,
      message: `New starting password set for ${r.name}. They have been signed out everywhere; give them the password privately.`,
    };
  });
}

// ----------------------------------------------------------------- Lists
export async function createSiteAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await createSite(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, message: `Site “${String(fd.get("name") ?? "").trim()}” added.` };
  });
}

export async function updateSiteAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateSite(ctx, idOf(fd), formObject(fd));
    const status = fd.get("status");
    return {
      ok: true,
      message: fd.get("_archive")
        ? status === "archived"
          ? "Site archived."
          : "Site reactivated."
        : "Site saved.",
    };
  });
}

export async function createJobAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await createJob(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, message: `Job “${String(fd.get("name") ?? "").trim()}” added.` };
  });
}

export async function updateJobAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await updateJob(ctx, idOf(fd), formObject(fd));
    const status = fd.get("status");
    return {
      ok: true,
      message: fd.get("_archive")
        ? status === "archived"
          ? "Job archived."
          : "Job reactivated."
        : "Job saved.",
    };
  });
}

export async function createMaterialAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await createMaterial(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, message: `Material “${String(fd.get("name") ?? "").trim()}” added.` };
  });
}

export async function createUnitAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await createUnit(ctx, formObject(fd), requestKeyOf(fd));
    return { ok: true, message: `Unit “${String(fd.get("code") ?? "").trim()}” added.` };
  });
}

export async function listItemStatusAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const table = fd.get("table");
    const status = fd.get("status");
    if (
      (table !== "material" && table !== "unit_of_measure") ||
      (status !== "active" && status !== "archived")
    ) {
      throw validation("That change is not available.");
    }
    await setListItemStatus(ctx, table, idOf(fd), status);
    return {
      ok: true,
      message: status === "archived" ? "Archived. Past workslips keep it." : "Reactivated.",
    };
  });
}

// ----------------------------------------------------------------- Rates
export async function addCustomerRateAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    await addCustomerRate(ctx, formObject(fd), requestKeyOf(fd));
    return {
      ok: true,
      message:
        "Rate version added. Any open version for the same customer, job, material and unit now ends the day before.",
    };
  });
}

export async function addPayeeRateAction(fd: FormData): Promise<ActionResult> {
  return act(async (ctx) => {
    const input = formObject(fd);
    // The form offers one combined picker: "driver:<id>" or "broker:<id>".
    const payee = String(input.payee ?? "");
    const [payeeType, payeeId] = payee.includes(":") ? payee.split(":") : ["", ""];
    try {
      await addPayeeRate(ctx, { ...input, payee_type: payeeType, payee_id: payeeId }, requestKeyOf(fd));
    } catch (err) {
      // Show "choose the payee" errors on the combined picker.
      const e = err as { fieldErrors?: Record<string, string> };
      if (e.fieldErrors && (e.fieldErrors.payee_id || e.fieldErrors.payee_type)) {
        e.fieldErrors.payee = e.fieldErrors.payee_id ?? e.fieldErrors.payee_type!;
      }
      throw err;
    }
    return {
      ok: true,
      message:
        "Pay rate version added. Any open version for the same payee and unit now ends the day before.",
    };
  });
}

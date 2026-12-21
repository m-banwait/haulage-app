"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth";
import { createCompany } from "@/domain/companies";
import { setLastCompany } from "@/domain/users";
import { failure, formObject, requestKeyOf, type ActionResult } from "@/server/action";
import { validation } from "@/server/errors";
import { COMPANY_COOKIE, requireViewer } from "@/server/session";

const COOKIE_OPTS = { path: "/", sameSite: "lax" as const, httpOnly: true, maxAge: 60 * 60 * 24 * 365 };

export async function signInAction(fd: FormData): Promise<ActionResult> {
  const email = String(fd.get("email") ?? "")
    .trim()
    .toLowerCase();
  const password = String(fd.get("password") ?? "");
  const fieldErrors: Record<string, string> = {};
  if (!email) fieldErrors.email = "Enter your email address.";
  if (!password) fieldErrors.password = "Enter your password.";
  if (Object.keys(fieldErrors).length)
    return { ok: false, message: "Enter your email and password.", fieldErrors };
  try {
    await getAuth().api.signInEmail({ body: { email, password }, headers: await headers() });
  } catch {
    return {
      ok: false,
      message: "That email and password do not match an active account.",
      fieldErrors: { password: "Check your password." },
    };
  }
  const next = String(fd.get("next") ?? "");
  return { ok: true, redirectTo: next.startsWith("/") && !next.startsWith("//") ? next : "/" };
}

export async function signOutAction(): Promise<void> {
  try {
    await getAuth().api.signOut({ headers: await headers() });
  } catch {
    // Already signed out.
  }
  (await cookies()).delete(COMPANY_COOKIE);
  redirect("/sign-in");
}

/** Explicit company switch. Only companies the person belongs to can be chosen. */
export async function switchCompanyAction(fd: FormData): Promise<ActionResult> {
  try {
    const viewer = await requireViewer();
    const companyId = String(fd.get("companyId") ?? "");
    const target = viewer.memberships.find((m) => m.companyId === companyId);
    if (!target) return { ok: false, message: "You are not a member of that company." };
    (await cookies()).set(COMPANY_COOKIE, companyId, COOKIE_OPTS);
    await setLastCompany(viewer.userId, companyId);
    return { ok: true, redirectTo: "/" };
  } catch (err) {
    return failure(err);
  }
}

export async function createCompanyAction(fd: FormData): Promise<ActionResult> {
  try {
    const viewer = await requireViewer();
    const { companyId } = await createCompany({ userId: viewer.userId }, formObject(fd), requestKeyOf(fd));
    (await cookies()).set(COMPANY_COOKIE, companyId, COOKIE_OPTS);
    await setLastCompany(viewer.userId, companyId);
    return { ok: true, redirectTo: "/?created=1" };
  } catch (err) {
    return failure(err);
  }
}

export async function changePasswordAction(fd: FormData): Promise<ActionResult> {
  try {
    await requireViewer();
    const current = String(fd.get("current_password") ?? "");
    const next = String(fd.get("new_password") ?? "");
    const confirm = String(fd.get("confirm_password") ?? "");
    const fieldErrors: Record<string, string> = {};
    if (!current) fieldErrors.current_password = "Enter your current password.";
    if (next.length < 8) fieldErrors.new_password = "Use at least 8 characters.";
    if (next.length > 128) fieldErrors.new_password = "Use at most 128 characters.";
    if (next !== confirm) fieldErrors.confirm_password = "The two new passwords do not match.";
    if (Object.keys(fieldErrors).length) throw validation("Check the highlighted fields.", fieldErrors);
    try {
      await getAuth().api.changePassword({
        body: { currentPassword: current, newPassword: next, revokeOtherSessions: true },
        headers: await headers(),
      });
    } catch {
      throw validation("Your current password is not correct.", {
        current_password: "Your current password is not correct.",
      });
    }
    return { ok: true, message: "Password changed. Your other devices have been signed out." };
  } catch (err) {
    return failure(err);
  }
}

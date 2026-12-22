import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getAuth } from "@/lib/auth";
import { db, sql } from "@/lib/db";
import type { Ctx } from "./context";
import { isRoleKey, permissionsFor, type RoleKey } from "./permissions";

export const COMPANY_COOKIE = "haulage_company";
export const THEME_COOKIE = "haulage_theme";

export type ThemeChoice = "light" | "dark" | "system";

export interface MembershipSummary {
  companyId: string;
  companyName: string;
  legalName: string;
  isDemo: boolean;
  timezone: string;
  roles: RoleKey[];
  /** The company logo for the menu, and its optional Dark-theme version. */
  logoFileId: string | null;
  logoDarkFileId: string | null;
}

export interface Viewer {
  userId: string;
  name: string;
  email: string;
  canCreateCompanies: boolean;
  theme: ThemeChoice;
  memberships: MembershipSummary[];
  active: MembershipSummary | null;
}

export const getSession = cache(async () => {
  try {
    return await getAuth().api.getSession({ headers: await headers() });
  } catch {
    return null;
  }
});

export function isThemeChoice(v: unknown): v is ThemeChoice {
  return v === "light" || v === "dark" || v === "system";
}

/** The signed-in person, their active company memberships and the company in use. */
export const getViewer = cache(async (): Promise<Viewer | null> => {
  const session = await getSession();
  if (!session) return null;
  const userId = session.user.id;
  const d = db();
  const [memberRows, pref, platform] = await Promise.all([
    d.many<{
      company_id: string;
      legal_name: string;
      trade_name: string | null;
      is_demo: boolean;
      timezone: string;
      logo_file_id: string | null;
      logo_dark_file_id: string | null;
      roles: string[];
    }>(sql`
      SELECT c.id AS company_id, c.legal_name, c.trade_name, c.is_demo, c.timezone,
             c.logo_file_id, c.logo_dark_file_id,
             coalesce(array_agg(r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
      FROM membership m
      JOIN company c ON c.id = m.company_id AND c.status = 'active'
      LEFT JOIN membership_role r ON r.membership_id = m.id
      WHERE m.user_id = ${userId} AND m.status = 'active'
      GROUP BY c.id ORDER BY c.is_demo, c.legal_name`),
    d.maybeOne<{ theme: ThemeChoice; last_company_id: string | null }>(sql`
      SELECT theme, last_company_id FROM user_preference WHERE user_id = ${userId}`),
    d.maybeOne<{ can_create_companies: boolean }>(sql`
      SELECT can_create_companies FROM platform_role WHERE user_id = ${userId}`),
  ]);
  const memberships: MembershipSummary[] = memberRows.map((r) => ({
    companyId: r.company_id,
    companyName: r.trade_name || r.legal_name,
    legalName: r.legal_name,
    isDemo: r.is_demo,
    timezone: r.timezone,
    roles: r.roles.filter(isRoleKey),
    logoFileId: r.logo_file_id,
    logoDarkFileId: r.logo_dark_file_id,
  }));
  const cookieCompany = (await cookies()).get(COMPANY_COOKIE)?.value;
  const active =
    memberships.find((m) => m.companyId === cookieCompany) ??
    memberships.find((m) => m.companyId === pref?.last_company_id) ??
    memberships[0] ??
    null;
  return {
    userId,
    name: session.user.name,
    email: session.user.email,
    canCreateCompanies: platform?.can_create_companies === true,
    theme: pref?.theme ?? "light",
    memberships,
    active,
  };
});

export async function requireViewer(): Promise<Viewer> {
  const viewer = await getViewer();
  if (!viewer) redirect("/sign-in");
  return viewer;
}

export function ctxFromViewer(viewer: Viewer): Ctx | null {
  if (!viewer.active) return null;
  return {
    userId: viewer.userId,
    userName: viewer.name,
    companyId: viewer.active.companyId,
    companyName: viewer.active.companyName,
    timezone: viewer.active.timezone,
    roles: viewer.active.roles,
    permissions: permissionsFor(viewer.active.roles),
  };
}

/** For pages and actions: the signed-in person acting in their active company. */
export async function requireCtx(): Promise<Ctx> {
  const viewer = await requireViewer();
  const ctx = ctxFromViewer(viewer);
  if (!ctx) redirect("/welcome");
  return ctx;
}

/** Theme for the first paint: saved user preference, else the browser cookie, else Light. */
export async function getThemeChoice(): Promise<ThemeChoice> {
  const viewer = await getViewer();
  if (viewer) return viewer.theme;
  const c = (await cookies()).get(THEME_COOKIE)?.value;
  return isThemeChoice(c) ? c : "light";
}

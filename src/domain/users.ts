import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { conflict, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { isRoleKey, ROLE_KEYS, type RoleKey } from "@/server/permissions";
import { optText, parseInput, reqText, revisionField } from "@/server/validation";

export interface MemberRow {
  membership_id: string;
  user_id: string;
  name: string;
  email: string;
  status: "active" | "inactive";
  roles: RoleKey[];
  revision: number;
  created_at: string;
}

export async function listMembers(ctx: Ctx, tx: Db = db()): Promise<MemberRow[]> {
  requirePermission(ctx, "company.configure");
  return tx.many<MemberRow>(sql`
    SELECT m.id AS membership_id, u.id AS user_id, u.name, u.email, m.status, m.revision, m.created_at,
           coalesce(array_agg(r.role ORDER BY r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
    FROM membership m JOIN auth_user u ON u.id = m.user_id
    LEFT JOIN membership_role r ON r.membership_id = m.id
    WHERE m.company_id = ${ctx.companyId}
    GROUP BY m.id, u.id ORDER BY m.status, u.name`);
}

/** People in this company, for pickers such as the GST/HST reviewer. */
export async function listActiveMemberNames(ctx: Ctx, tx: Db = db()) {
  return tx.many<{ user_id: string; name: string; roles: RoleKey[] }>(sql`
    SELECT u.id AS user_id, u.name,
           coalesce(array_agg(r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
    FROM membership m JOIN auth_user u ON u.id = m.user_id
    LEFT JOIN membership_role r ON r.membership_id = m.id
    WHERE m.company_id = ${ctx.companyId} AND m.status = 'active'
    GROUP BY u.id ORDER BY u.name`);
}

function parseRoles(raw: unknown): RoleKey[] {
  const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String).filter(isRoleKey);
  return Array.from(new Set(list));
}

/** Creates a local sign-in (email + password). Used by Settings → Users and the demo data. */
export async function createLocalUser(
  tx: Db,
  input: { email: string; name: string; password: string },
): Promise<string> {
  const id = randomUUID();
  await tx.exec(sql`
    INSERT INTO auth_user (id, name, email, email_verified) VALUES (${id}, ${input.name}, ${input.email.toLowerCase()}, true)`);
  await tx.exec(sql`
    INSERT INTO auth_account (id, account_id, provider_id, user_id, password)
    VALUES (${randomUUID()}, ${id}, 'credential', ${id}, ${await hashPassword(input.password)})`);
  return id;
}

export async function setLocalPassword(tx: Db, userId: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  const n = await tx.exec(sql`
    UPDATE auth_account SET password = ${hash}, updated_at = now()
    WHERE user_id = ${userId} AND provider_id = 'credential'`);
  if (n === 0) {
    await tx.exec(sql`
      INSERT INTO auth_account (id, account_id, provider_id, user_id, password)
      VALUES (${randomUUID()}, ${userId}, 'credential', ${userId}, ${hash})`);
  }
}

/**
 * An administrator sets a new starting password for someone in their company. Refused when the
 * person also belongs to a company where this administrator is not an administrator, so one
 * company can never take over a sign-in that another company relies on.
 */
export async function resetMemberPassword(ctx: Ctx, input: { membership_id: unknown; password: unknown }) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      membership_id: z.uuid(),
      password: z.string().min(8, "Use at least 8 characters.").max(128, "Use at most 128 characters."),
    }),
    input,
  );
  return withTx(async (tx) => {
    const m = await tx.maybeOne<{ user_id: string; name: string }>(sql`
      SELECT m.user_id, u.name FROM membership m JOIN auth_user u ON u.id = m.user_id
      WHERE m.id = ${data.membership_id} AND m.company_id = ${ctx.companyId}`);
    if (!m) throw notFound("Person");
    if (m.user_id === ctx.userId)
      throw validation("Change your own password from the user menu → Change password.");
    const outside = await tx.one<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM membership other
      WHERE other.user_id = ${m.user_id} AND other.company_id <> ${ctx.companyId}
        AND NOT EXISTS (
          SELECT 1 FROM membership mine JOIN membership_role r ON r.membership_id = mine.id
          WHERE mine.user_id = ${ctx.userId} AND mine.company_id = other.company_id
            AND mine.status = 'active' AND r.role = 'administrator')`);
    if (outside.n > 0) {
      throw validation(
        `${m.name} also uses this sign-in for another company, so only they can change the password.`,
      );
    }
    await setLocalPassword(tx, m.user_id, data.password);
    await tx.exec(sql`DELETE FROM auth_session WHERE user_id = ${m.user_id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "member.password_reset",
      entityType: "membership",
      entityId: data.membership_id as string,
      details: { name: m.name },
    });
    return { name: m.name };
  });
}

const addUserSchema = z.object({
  email: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
    z.email({ error: "Enter a valid email address." }),
  ),
  name: reqText("Enter the person's name.", 120),
  password: optText(128),
  roles: z.array(z.enum(ROLE_KEYS)).min(1, "Choose at least one role."),
});

/**
 * Adds a person to the current company. A new email gets a sign-in with the starting password;
 * an existing user (e.g. already in another company) just gains a membership.
 */
export async function addMember(
  ctx: Ctx,
  input: { email: unknown; name: unknown; password: unknown; roles: unknown },
  requestKey?: string | null,
): Promise<{ membershipId: string; createdLogin: boolean }> {
  requirePermission(ctx, "company.configure");
  const data = parseInput(addUserSchema, { ...input, roles: parseRoles(input.roles) });
  return withTx((tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "member.add",
        requestKey,
        body: { ...data, password: !!data.password },
        actor: ctx.userId,
      },
      async () => {
        const existing = await tx.maybeOne<{ id: string }>(
          sql`SELECT id FROM auth_user WHERE lower(email) = ${data.email}`,
        );
        let userId: string;
        let createdLogin = false;
        if (existing) {
          userId = existing.id;
        } else {
          if (!data.password || data.password.length < 8) {
            throw validation("Set a starting password of at least 8 characters.", {
              password: "Set a starting password of at least 8 characters.",
            });
          }
          userId = await createLocalUser(tx, { email: data.email, name: data.name, password: data.password });
          createdLogin = true;
        }
        const membership = await tx.one<{ id: string }>(sql`
          INSERT INTO membership (company_id, user_id, created_by) VALUES (${ctx.companyId}, ${userId}, ${ctx.userId})
          RETURNING id`);
        for (const role of data.roles) {
          await tx.exec(
            sql`INSERT INTO membership_role (membership_id, role) VALUES (${membership.id}, ${role})`,
          );
        }
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "member.add",
          entityType: "membership",
          entityId: membership.id,
          revision: 1,
          details: { email: data.email, roles: data.roles, created_login: createdLogin },
        });
        return { membershipId: membership.id, createdLogin };
      },
    ),
  );
}

async function assertAnotherAdmin(tx: Db, companyId: string, exceptMembershipId: string) {
  const row = await tx.one<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM membership m JOIN membership_role r ON r.membership_id = m.id
    WHERE m.company_id = ${companyId} AND m.status = 'active' AND r.role = 'administrator' AND m.id <> ${exceptMembershipId}`);
  if (row.n === 0) {
    throw validation("A company must keep at least one active Administrator.", {
      roles: "A company must keep at least one active Administrator.",
    });
  }
}

export async function updateMemberRoles(
  ctx: Ctx,
  input: { membership_id: unknown; roles: unknown; revision: unknown },
) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      membership_id: z.uuid(),
      roles: z.array(z.enum(ROLE_KEYS)).min(1, "Choose at least one role."),
      revision: revisionField,
    }),
    { ...input, roles: parseRoles(input.roles) },
  );
  return withTx(async (tx) => {
    const locked = await tx.maybeOne<{ id: string; revision: number }>(sql`
      SELECT id, revision FROM membership
      WHERE id = ${data.membership_id} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!locked) throw notFound("Person");
    const roleRows = await tx.many<{ role: RoleKey }>(
      sql`SELECT role FROM membership_role WHERE membership_id = ${locked.id}`,
    );
    const m = { ...locked, roles: roleRows.map((r) => r.role) };
    if (m.revision !== data.revision)
      throw conflict("Someone else changed this person's access. Reload and try again.");
    if (m.roles.includes("administrator") && !data.roles.includes("administrator")) {
      await assertAnotherAdmin(tx, ctx.companyId, m.id);
    }
    await tx.exec(sql`DELETE FROM membership_role WHERE membership_id = ${m.id}`);
    for (const role of data.roles) {
      await tx.exec(sql`INSERT INTO membership_role (membership_id, role) VALUES (${m.id}, ${role})`);
    }
    await tx.exec(sql`UPDATE membership SET revision = revision + 1, updated_at = now() WHERE id = ${m.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "member.roles",
      entityType: "membership",
      entityId: m.id,
      revision: m.revision + 1,
      details: { from: m.roles, to: data.roles },
    });
  });
}

export async function setMemberStatus(
  ctx: Ctx,
  input: { membership_id: unknown; status: unknown; revision: unknown },
) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({ membership_id: z.uuid(), status: z.enum(["active", "inactive"]), revision: revisionField }),
    input,
  );
  return withTx(async (tx) => {
    const m = await tx.maybeOne<{ id: string; revision: number; user_id: string }>(sql`
      SELECT id, revision, user_id FROM membership WHERE id = ${data.membership_id} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!m) throw notFound("Person");
    if (m.revision !== data.revision)
      throw conflict("Someone else changed this person's access. Reload and try again.");
    if (data.status === "inactive") {
      if (m.user_id === ctx.userId) throw validation("You cannot remove your own access.");
      await assertAnotherAdmin(tx, ctx.companyId, m.id);
    }
    await tx.exec(sql`
      UPDATE membership SET status = ${data.status}, revision = revision + 1, updated_at = now() WHERE id = ${m.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: data.status === "inactive" ? "member.deactivate" : "member.reactivate",
      entityType: "membership",
      entityId: m.id,
      revision: m.revision + 1,
    });
  });
}

export async function setThemePreference(userId: string, theme: "light" | "dark" | "system") {
  await db().exec(sql`
    INSERT INTO user_preference (user_id, theme, updated_at) VALUES (${userId}, ${theme}, now())
    ON CONFLICT (user_id) DO UPDATE SET theme = EXCLUDED.theme, updated_at = now()`);
}

export async function setLastCompany(userId: string, companyId: string) {
  await db().exec(sql`
    INSERT INTO user_preference (user_id, last_company_id, updated_at) VALUES (${userId}, ${companyId}, now())
    ON CONFLICT (user_id) DO UPDATE SET last_company_id = EXCLUDED.last_company_id, updated_at = now()`);
}

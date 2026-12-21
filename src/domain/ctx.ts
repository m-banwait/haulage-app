import { sql, type Db } from "@/lib/db";
import type { Ctx } from "@/server/context";
import { forbidden } from "@/server/errors";
import { isRoleKey, permissionsFor } from "@/server/permissions";

/** Builds the acting context from an active membership (used by scripts and tests). */
export async function ctxFor(tx: Db, userId: string, companyId: string): Promise<Ctx> {
  const row = await tx.maybeOne<{
    name: string;
    legal_name: string;
    trade_name: string | null;
    timezone: string;
    roles: string[];
  }>(sql`
    SELECT u.name, c.legal_name, c.trade_name, c.timezone,
           coalesce(array_agg(r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
    FROM membership m JOIN auth_user u ON u.id = m.user_id JOIN company c ON c.id = m.company_id
    LEFT JOIN membership_role r ON r.membership_id = m.id
    WHERE m.user_id = ${userId} AND m.company_id = ${companyId} AND m.status = 'active'
    GROUP BY u.name, c.legal_name, c.trade_name, c.timezone`);
  if (!row) throw forbidden("No active membership in that company.");
  const roles = row.roles.filter(isRoleKey);
  return {
    userId,
    userName: row.name,
    companyId,
    companyName: row.trade_name || row.legal_name,
    timezone: row.timezone,
    roles,
    permissions: permissionsFor(roles),
  };
}

import { forbidden } from "./errors";
import type { Permission, RoleKey } from "./permissions";

/**
 * Who is acting and in which company. Always derived from the authenticated session and an
 * active membership — never from request parameters.
 */
export interface Ctx {
  userId: string;
  userName: string;
  companyId: string;
  companyName: string;
  timezone: string;
  roles: RoleKey[];
  permissions: Set<Permission>;
}

export function can(ctx: Ctx, permission: Permission): boolean {
  return ctx.permissions.has(permission);
}

export function requirePermission(ctx: Ctx, permission: Permission): void {
  if (!ctx.permissions.has(permission)) throw forbidden();
}

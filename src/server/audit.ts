import { sql, type Db } from "@/lib/db";

export interface AuditInput {
  companyId: string | null;
  actorUserId: string | null;
  operation: string;
  entityType: string;
  entityId?: string | null;
  revision?: number | null;
  reason?: string | null;
  details?: Record<string, unknown>;
}

/** Appends one change-history row. Call inside the same transaction as the change. */
export async function audit(tx: Db, input: AuditInput): Promise<void> {
  await tx.exec(sql`
    INSERT INTO audit_event (company_id, actor_user_id, operation, entity_type, entity_id, revision, reason, details)
    VALUES (${input.companyId}, ${input.actorUserId}, ${input.operation}, ${input.entityType},
            ${input.entityId ?? null}, ${input.revision ?? null}, ${input.reason ?? null},
            ${JSON.stringify(input.details ?? {})}::jsonb)`);
}

/** Returns only the fields whose values changed, for compact change details. */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(after)) {
    const a = before[key] ?? null;
    const b = after[key] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) out[key] = { from: a, to: b };
  }
  return out;
}

import { z } from "zod";
import { sql, withTx, type Db } from "@/lib/db";
import { audit, diff } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { conflict, forbidden, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareUpload, writeStoredFile, type UploadRule } from "@/server/storage";
import { optText, parseInput, reqText, revisionField } from "@/server/validation";

export const TIMEZONES = [
  { value: "America/Toronto", label: "Eastern (Toronto)" },
  { value: "America/Winnipeg", label: "Central (northwestern Ontario)" },
] as const;

export const ONTARIO_HST = {
  code: "HST-ON",
  label: "Ontario HST 13%",
  rate: "0.13000",
  effectiveFrom: "2010-07-01",
  ruleVersion: "ON-HST-2010-07",
  sourceUrl:
    "https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html",
};

export const DEFAULT_UNITS = [
  { code: "h", label: "Hours", kind: "time", toBase: "1" },
  { code: "t", label: "Tonnes (metric)", kind: "weight", toBase: "1" },
  { code: "ton", label: "Short tons (2,000 lb)", kind: "weight", toBase: "0.90718474" },
  { code: "kg", label: "Kilograms", kind: "weight", toBase: "0.001" },
  { code: "lb", label: "Pounds", kind: "weight", toBase: "0.00045359237" },
  { code: "load", label: "Loads", kind: "count", toBase: "1" },
] as const;

const companySchema = z.object({
  legal_name: reqText("Enter the company's legal name."),
  trade_name: optText(),
  address_line1: optText(),
  address_line2: optText(),
  city: optText(100),
  postal_code: optText(12),
  phone: optText(40),
  email: optText(200),
  timezone: z.enum(["America/Toronto", "America/Winnipeg"], { error: "Choose a time zone." }),
});

export type CompanyInput = Partial<z.input<typeof companySchema>>;

export async function canCreateCompanies(userId: string, tx: Db): Promise<boolean> {
  const row = await tx.maybeOne<{ ok: boolean }>(
    sql`SELECT can_create_companies AS ok FROM platform_role WHERE user_id = ${userId}`,
  );
  return row?.ok === true;
}

/** Creates the per-company defaults every new company needs. */
export async function seedCompanyDefaults(
  tx: Db,
  companyId: string,
  userId: string,
  legalName: string,
  tradeName: string | null,
) {
  await tx.exec(sql`
    INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
    VALUES (${companyId}, 'workslip', 'WS-', 1001, 4), (${companyId}, 'invoice', 'INV-', 1001, 4),
           (${companyId}, 'credit_note', 'CN-', 1001, 4), (${companyId}, 'receipt', 'RC-', 1001, 4),
           (${companyId}, 'driver_bill', 'DB-', 1001, 4), (${companyId}, 'broker_bill', 'BB-', 1001, 4),
           (${companyId}, 'scan', 'SC-', 1001, 4)`);
  await tx.exec(sql`INSERT INTO billing_settings (company_id, updated_by) VALUES (${companyId}, ${userId})`);
  await tx.exec(sql`
    INSERT INTO payment_method (company_id, name, sort_order)
    VALUES (${companyId}, 'EFT', 1), (${companyId}, 'Cheque', 2), (${companyId}, 'Interac e-Transfer', 3),
           (${companyId}, 'Wire transfer', 4), (${companyId}, 'Cash', 5), (${companyId}, 'Credit card', 6)`);
  for (const u of DEFAULT_UNITS) {
    await tx.exec(sql`
      INSERT INTO unit_of_measure (company_id, code, label, kind, to_base)
      VALUES (${companyId}, ${u.code}, ${u.label}, ${u.kind}, ${u.toBase})`);
  }
  await tx.exec(sql`
    INSERT INTO tax_rate (company_id, code, label, province, rate, effective_from, rule_version, source_url, created_by)
    VALUES (${companyId}, ${ONTARIO_HST.code}, ${ONTARIO_HST.label}, 'ON', ${ONTARIO_HST.rate},
            ${ONTARIO_HST.effectiveFrom}, ${ONTARIO_HST.ruleVersion}, ${ONTARIO_HST.sourceUrl}, ${userId})`);
  await tx.exec(sql`
    INSERT INTO company_tax_profile (company_id, legal_name, business_name, province, updated_by)
    VALUES (${companyId}, ${legalName}, ${tradeName}, 'ON', ${userId})`);
}

/** F01 · Creates a company and makes the creator its Administrator. */
export async function createCompany(
  user: { userId: string },
  input: CompanyInput,
  requestKey?: string | null,
  opts: { isDemo?: boolean; tx?: Db } = {},
): Promise<{ companyId: string }> {
  const data = parseInput(companySchema, input);
  const run = async (tx: Db) => {
    if (!opts.isDemo && !(await canCreateCompanies(user.userId, tx))) {
      throw forbidden("Your account is not allowed to create companies.");
    }
    return onceForRequest(
      tx,
      {
        scope: `user:${user.userId}`,
        operation: "company.create",
        requestKey,
        body: data,
        actor: user.userId,
      },
      async () => {
        const company = await tx.one<{ id: string }>(sql`
          INSERT INTO company (legal_name, trade_name, is_demo, address_line1, address_line2, city, postal_code,
                               phone, email, timezone, created_by, updated_by)
          VALUES (${data.legal_name}, ${data.trade_name}, ${opts.isDemo ?? false}, ${data.address_line1},
                  ${data.address_line2}, ${data.city}, ${data.postal_code}, ${data.phone}, ${data.email},
                  ${data.timezone}, ${user.userId}, ${user.userId})
          RETURNING id`);
        const membership = await tx.one<{ id: string }>(sql`
          INSERT INTO membership (company_id, user_id, created_by) VALUES (${company.id}, ${user.userId}, ${user.userId})
          RETURNING id`);
        await tx.exec(
          sql`INSERT INTO membership_role (membership_id, role) VALUES (${membership.id}, 'administrator')`,
        );
        await seedCompanyDefaults(tx, company.id, user.userId, data.legal_name, data.trade_name);
        await audit(tx, {
          companyId: company.id,
          actorUserId: user.userId,
          operation: "company.create",
          entityType: "company",
          entityId: company.id,
          revision: 1,
          details: { legal_name: data.legal_name, trade_name: data.trade_name },
        });
        return { companyId: company.id };
      },
    );
  };
  return opts.tx ? run(opts.tx) : withTx(run);
}

export interface CompanyDetails {
  id: string;
  legal_name: string;
  trade_name: string | null;
  is_demo: boolean;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  province: string;
  postal_code: string | null;
  phone: string | null;
  email: string | null;
  currency: string;
  timezone: string;
  revision: number;
  logo_file_id: string | null;
  logo_dark_file_id: string | null;
}

export async function getCompany(tx: Db, ctx: Ctx): Promise<CompanyDetails> {
  const row = await tx.maybeOne<CompanyDetails>(sql`
    SELECT id, legal_name, trade_name, is_demo, address_line1, address_line2, city, province, postal_code,
           phone, email, currency, timezone, revision, logo_file_id, logo_dark_file_id
    FROM company WHERE id = ${ctx.companyId}`);
  if (!row) throw notFound("Company");
  return row;
}

export async function updateCompany(ctx: Ctx, input: CompanyInput & { revision: unknown }) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(companySchema.extend({ revision: revisionField }), input);
  return withTx(async (tx) => {
    const before = await tx.maybeOne<CompanyDetails>(sql`
      SELECT * FROM company WHERE id = ${ctx.companyId} FOR UPDATE`);
    if (!before) throw notFound("Company");
    if (before.revision !== data.revision) {
      throw conflict("Someone else changed the company details. Reload to see their changes.");
    }
    const { revision: _r, ...fields } = data;
    await tx.exec(sql`
      UPDATE company SET legal_name = ${fields.legal_name}, trade_name = ${fields.trade_name},
        address_line1 = ${fields.address_line1}, address_line2 = ${fields.address_line2}, city = ${fields.city},
        postal_code = ${fields.postal_code}, phone = ${fields.phone}, email = ${fields.email},
        timezone = ${fields.timezone}, revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "company.update",
      entityType: "company",
      entityId: ctx.companyId,
      revision: before.revision + 1,
      details: diff(before as unknown as Record<string, unknown>, fields),
    });
  });
}

// ----------------------------------------------------------------- Logo

export type LogoVariant = "light" | "dark";

/** PNG or JPEG: every browser shows them, and invoice PDFs can embed them later. */
export const LOGO_RULE: UploadRule = {
  types: ["image/png", "image/jpeg"],
  typesLabel: "PNG or JPEG",
  maxBytes: 2 * 1024 * 1024,
  maxLabel: "2 MB",
};

const LOGO_COLUMN: Record<LogoVariant, string> = { light: "logo_file_id", dark: "logo_dark_file_id" };

function logoVariant(v: unknown): LogoVariant {
  if (v === "light" || v === "dark") return v;
  throw validation("Choose which logo to change.");
}

/**
 * Sets the company's main logo ("light") or its Dark-theme version ("dark").
 * Only Administrators. The replaced file is kept for the change history. Company details keep
 * their revision, so a logo change never blocks someone saving the address at the same time.
 */
export async function setCompanyLogo(
  ctx: Ctx,
  variantInput: unknown,
  file: File | null,
): Promise<{ fileId: string; variant: LogoVariant }> {
  requirePermission(ctx, "company.configure");
  const variant = logoVariant(variantInput);
  if (!file) {
    throw validation("Choose a logo file first.", { file: `Choose a ${LOGO_RULE.typesLabel} file.` });
  }
  const prepared = await prepareUpload(ctx.companyId, file, LOGO_RULE);
  const column = sql.raw(LOGO_COLUMN[variant]);
  return withTx(async (tx) => {
    const before = await tx.maybeOne<{ old: string | null }>(sql`
      SELECT ${column} AS old FROM company WHERE id = ${ctx.companyId} FOR UPDATE`);
    if (!before) throw notFound("Company");
    await tx.exec(sql`
      INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
      VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName},
              ${prepared.contentType}, ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
    await tx.exec(sql`
      UPDATE company SET ${column} = ${prepared.fileId}, updated_at = now(), updated_by = ${ctx.userId}
      WHERE id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "company.logo_set",
      entityType: "company",
      entityId: ctx.companyId,
      details: {
        variant,
        file: prepared.originalName,
        file_id: prepared.fileId,
        replaced_file_id: before.old,
      },
    });
    await writeStoredFile(prepared.storageKey, prepared.bytes);
    return { fileId: prepared.fileId, variant };
  });
}

/** Stops using a logo. The file itself stays for the change history. */
export async function removeCompanyLogo(ctx: Ctx, variantInput: unknown): Promise<{ removed: boolean }> {
  requirePermission(ctx, "company.configure");
  const variant = logoVariant(variantInput);
  const column = sql.raw(LOGO_COLUMN[variant]);
  return withTx(async (tx) => {
    const before = await tx.maybeOne<{ old: string | null }>(sql`
      SELECT ${column} AS old FROM company WHERE id = ${ctx.companyId} FOR UPDATE`);
    if (!before) throw notFound("Company");
    if (!before.old) return { removed: false };
    await tx.exec(sql`
      UPDATE company SET ${column} = NULL, updated_at = now(), updated_by = ${ctx.userId}
      WHERE id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "company.logo_removed",
      entityType: "company",
      entityId: ctx.companyId,
      details: { variant, file_id: before.old },
    });
    return { removed: true };
  });
}

/** A logo file of the company in use, but only while it is that company's current logo. */
export async function getCompanyLogoFile(
  tx: Db,
  ctx: Ctx,
  fileId: string,
): Promise<{ storage_key: string; content_type: string } | null> {
  return tx.maybeOne<{ storage_key: string; content_type: string }>(sql`
    SELECT f.storage_key, f.content_type
    FROM company c
    JOIN stored_file f ON f.company_id = c.id AND f.id IN (c.logo_file_id, c.logo_dark_file_id)
    WHERE c.id = ${ctx.companyId} AND f.id = ${fileId}`);
}

import { createHash } from "node:crypto";
import Papa from "papaparse";
import { isIsoDate } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { toAppError, validation } from "@/server/errors";
import { withTx } from "@/lib/db";
import { createCustomer, createPayee, setDirectoryStatus } from "./directory";
import { createJob, createSite, updateJob, updateSite } from "./operations";
import { addCustomerRate, addPayeeRate } from "./rates";

/**
 * L01 · Directory imports with a preview. Each row is created through the same function as the
 * matching form, so every rule the form checks still applies. Each row's request key comes from
 * the file's fingerprint and the row number: importing the same file again creates nothing twice.
 * Names already in the app are shown and skipped, never overwritten.
 */

export const DIRECTORY_KINDS = [
  "customers",
  "drivers",
  "brokers",
  "sites",
  "jobs",
  "customer_rates",
  "pay_rates",
] as const;
export type DirectoryKind = (typeof DIRECTORY_KINDS)[number];

interface KindDef {
  label: string;
  columns: string[];
  required: string[];
  sample: string;
  operation: string;
  permission: "directory.manage" | "rates.manage";
}

const ADDRESS = ["email", "phone", "address_line1", "address_line2", "city", "province", "postal_code"];

export const DIRECTORY_IMPORTS: Record<DirectoryKind, KindDef> = {
  customers: {
    label: "Customers",
    columns: ["name", "legal_name", "contact_name", ...ADDRESS, "notes", "status"],
    required: ["name"],
    operation: "customer.create",
    permission: "directory.manage",
    sample: `name,legal_name,contact_name,email,phone,address_line1,address_line2,city,province,postal_code,notes,status
Example Aggregates,Example Aggregates Ltd.,Pat Lee,ap@example.com,905-555-0100,1 Quarry Rd,,Milton,ON,L9T 1A1,,active
Old Paving Co.,,,,,,,,,,,archived
`,
  },
  drivers: {
    label: "Drivers (contractors)",
    columns: ["legal_name", "display_name", "business_name", ...ADDRESS, "payment_terms", "notes", "status"],
    required: ["legal_name"],
    operation: "driver.create",
    permission: "directory.manage",
    sample: `legal_name,display_name,business_name,email,phone,address_line1,address_line2,city,province,postal_code,payment_terms,notes,status
Sam Example,Sam E.,Sam Example Trucking,,,,,,ON,,Net 14,,active
`,
  },
  brokers: {
    label: "Brokers",
    columns: ["legal_name", "display_name", "contact_name", ...ADDRESS, "payment_terms", "notes", "status"],
    required: ["legal_name"],
    operation: "broker.create",
    permission: "directory.manage",
    sample: `legal_name,display_name,contact_name,email,phone,address_line1,address_line2,city,province,postal_code,payment_terms,notes,status
Example Haul Brokers Inc.,Example Brokers,Jo Smith,,,,,,ON,,Net 30,,active
`,
  },
  sites: {
    label: "Sites",
    columns: ["name", "address", "province", "notes", "status"],
    required: ["name"],
    operation: "site.create",
    permission: "directory.manage",
    sample: `name,address,province,notes,status
North Pit,100 Pit Rd,ON,,active
`,
  },
  jobs: {
    label: "Jobs",
    columns: [
      "customer",
      "code",
      "name",
      "description",
      "pickup_site",
      "dropoff_site",
      "start_date",
      "end_date",
      "status",
    ],
    required: ["customer", "name"],
    operation: "job.create",
    permission: "directory.manage",
    sample: `customer,code,name,description,pickup_site,dropoff_site,start_date,end_date,status
Example Aggregates,J-100,Highway 7 widening,,North Pit,,2026-12-01,,active
`,
  },
  customer_rates: {
    label: "Customer rates",
    columns: ["customer", "job", "material", "unit", "rate", "tax_inclusive", "effective_from", "reason"],
    required: ["customer", "unit", "rate", "effective_from"],
    operation: "customer_rate.add",
    permission: "rates.manage",
    sample: `customer,job,material,unit,rate,tax_inclusive,effective_from,reason
Example Aggregates,,,h,125.00,no,2026-12-01,Rate sheet 2026
`,
  },
  pay_rates: {
    label: "Driver and broker pay rates",
    columns: ["payee_type", "payee", "basis", "unit", "rate", "effective_from", "reason"],
    required: ["payee_type", "payee", "basis", "rate", "effective_from"],
    operation: "payee_rate.add",
    permission: "rates.manage",
    sample: `payee_type,payee,basis,unit,rate,effective_from,reason
driver,Sam E.,per_unit,h,70.00,2026-12-01,Contract 2026
broker,Example Brokers,per_unit,h,105.00,2026-12-01,
`,
  },
};

export function isDirectoryKind(v: unknown): v is DirectoryKind {
  return typeof v === "string" && (DIRECTORY_KINDS as readonly string[]).includes(v);
}

export type DirRowStatus = "new" | "exists" | "already_imported" | "error";

export interface DirPreviewRow {
  rowNumber: number;
  status: DirRowStatus;
  errors: string[];
  cells: string[];
  input: Record<string, unknown>;
  archived: boolean;
}

export interface DirPreview {
  kind: DirectoryKind;
  fileName: string;
  fileSha256: string;
  headers: string[];
  rows: DirPreviewRow[];
  counts: Record<DirRowStatus, number>;
  headerErrors: string[];
}

/** A stable request key per file and row, so a replayed import is recognised. */
export function rowRequestKey(fileSha: string, kind: DirectoryKind, row: number): string {
  const h = createHash("sha256").update(`${fileSha}:${kind}:${row}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const lower = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export async function previewDirectoryImport(
  ctx: Ctx,
  kind: DirectoryKind,
  fileName: string,
  text: string,
  tx: Db = db(),
): Promise<DirPreview> {
  const def = DIRECTORY_IMPORTS[kind];
  requirePermission(ctx, def.permission);
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fileSha256 = createHash("sha256").update(normalized).digest("hex");
  const parsed = Papa.parse<Record<string, string>>(normalized, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_"),
  });
  const headers = parsed.meta.fields ?? [];
  const headerErrors: string[] = [];
  for (const r of def.required) if (!headers.includes(r)) headerErrors.push(`The file needs a ${r} column.`);
  const unknown = headers.filter((h) => !def.columns.includes(h));
  if (unknown.length) headerErrors.push(`Unknown columns will be ignored: ${unknown.join(", ")}.`);
  if (parsed.data.length === 0) headerErrors.push("The file has no rows.");
  if (parsed.data.length > 2000) headerErrors.push("Import up to 2,000 rows per file.");

  const c = ctx.companyId;
  const [customers, drivers, brokers, sites, jobs, units, materials, done] = await Promise.all([
    tx.many<{ id: string; name: string; legal_name: string | null }>(sql`
      SELECT id, name, legal_name FROM customer WHERE company_id = ${c}`),
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM driver WHERE company_id = ${c}`),
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM broker WHERE company_id = ${c}`),
    tx.many<{ id: string; name: string }>(sql`SELECT id, name FROM site WHERE company_id = ${c}`),
    tx.many<{ id: string; name: string; code: string | null; customer_id: string }>(sql`
      SELECT id, name, code, customer_id FROM job WHERE company_id = ${c}`),
    tx.many<{ id: string; code: string; label: string }>(sql`
      SELECT id, code, label FROM unit_of_measure WHERE company_id = ${c}`),
    tx.many<{ id: string; name: string; code: string | null }>(
      sql`SELECT id, name, code FROM material WHERE company_id = ${c}`,
    ),
    tx.many<{ request_key: string }>(sql`
      SELECT request_key FROM request_log WHERE scope = ${c} AND operation = ${def.operation}`),
  ]);
  const doneKeys = new Set(done.map((d) => d.request_key));
  const one = <T extends { id: string }>(list: T[], name: string, names: (x: T) => Array<string | null>) =>
    list.filter((x) => names(x).some((n) => n !== null && lower(n) === lower(name)));

  const rows: DirPreviewRow[] = [];
  const seen = new Map<string, number>();
  const fatal = headerErrors.some((e) => !e.startsWith("Unknown"));
  for (let i = 0; i < parsed.data.length && !fatal; i++) {
    const raw = parsed.data[i]!;
    const get = (k: string) => (raw[k] ?? "").trim();
    const errors: string[] = [];
    const rowNumber = i + 2;
    let status: DirRowStatus = "new";
    const input: Record<string, unknown> = {};
    for (const col of def.columns) if (get(col) && col !== "status") input[col] = get(col);
    const statusText = lower(get("status"));
    const archived = statusText === "archived" || statusText === "inactive";
    if (statusText && !["active", "archived", "inactive"].includes(statusText)) {
      errors.push("Status must be active or archived.");
    }
    for (const r of def.required) if (!get(r)) errors.push(`${r} is missing.`);
    let uniqueKey = "";
    const refer = <T extends { id: string }>(
      label: string,
      list: T[],
      name: string,
      names: (x: T) => Array<string | null>,
    ): string | null => {
      if (!name) return null;
      const f = one(list, name, names);
      if (f.length === 0) errors.push(`No ${label} named "${name}". Import or add it first.`);
      else if (f.length > 1) errors.push(`More than one ${label} is named "${name}".`);
      return f.length === 1 ? f[0]!.id : null;
    };

    switch (kind) {
      case "customers": {
        uniqueKey = lower(get("name"));
        if (uniqueKey && one(customers, get("name"), (x) => [x.name]).length) status = "exists";
        break;
      }
      case "drivers":
      case "brokers": {
        const list = kind === "drivers" ? drivers : brokers;
        const display = get("display_name") || get("legal_name");
        uniqueKey = lower(display);
        if (uniqueKey && one(list, display, (x) => [x.display_name, x.legal_name]).length) status = "exists";
        break;
      }
      case "sites": {
        uniqueKey = lower(get("name"));
        if (uniqueKey && one(sites, get("name"), (x) => [x.name]).length) status = "exists";
        break;
      }
      case "jobs": {
        const customerId = refer("customer", customers, get("customer"), (x) => [x.name, x.legal_name]);
        input.customer_id = customerId;
        delete input.customer;
        input.pickup_site_id = refer("site", sites, get("pickup_site"), (x) => [x.name]);
        input.dropoff_site_id = refer("site", sites, get("dropoff_site"), (x) => [x.name]);
        delete input.pickup_site;
        delete input.dropoff_site;
        for (const d of ["start_date", "end_date"]) {
          if (get(d) && !isIsoDate(get(d))) errors.push(`${d} must be YYYY-MM-DD.`);
        }
        uniqueKey = `${customerId}:${lower(get("name"))}`;
        if (
          customerId &&
          jobs.some((j) => j.customer_id === customerId && lower(j.name) === lower(get("name")))
        ) {
          status = "exists";
        }
        break;
      }
      case "customer_rates": {
        input.customer_id = refer("customer", customers, get("customer"), (x) => [x.name, x.legal_name]);
        input.job_id = get("job")
          ? refer(
              "job",
              jobs.filter((j) => j.customer_id === input.customer_id),
              get("job"),
              (x) => [x.name, x.code],
            )
          : null;
        input.material_id = refer("material", materials, get("material"), (x) => [x.name, x.code]);
        input.unit_id = refer("unit", units, get("unit"), (x) => [x.code, x.label]);
        const ti = lower(get("tax_inclusive"));
        input.tax_inclusive = ["yes", "y", "true", "1"].includes(ti) ? "on" : "";
        if (ti && !["yes", "y", "true", "1", "no", "n", "false", "0"].includes(ti)) {
          errors.push("tax_inclusive must be yes or no.");
        }
        for (const k of ["customer", "job", "material", "unit"]) delete input[k];
        if (get("effective_from") && !isIsoDate(get("effective_from")))
          errors.push("effective_from must be YYYY-MM-DD.");
        uniqueKey = `${input.customer_id}:${input.job_id}:${input.material_id}:${input.unit_id}:${get("effective_from")}`;
        if (input.customer_id && input.unit_id && isIsoDate(get("effective_from"))) {
          const scope = `${input.customer_id}:${input.job_id ?? "*"}:${input.material_id ?? "*"}:${input.unit_id}`;
          const hit = await tx.maybeOne<{ id: string }>(sql`
            SELECT id FROM customer_rate WHERE company_id = ${c} AND scope_key = ${scope}
              AND effective_from = ${get("effective_from")}::date`);
          if (hit) status = "exists";
        }
        break;
      }
      case "pay_rates": {
        const type = lower(get("payee_type"));
        if (type !== "driver" && type !== "broker") errors.push("payee_type must be driver or broker.");
        input.payee_type = type;
        input.payee_id =
          type === "driver"
            ? refer("driver", drivers, get("payee"), (x) => [x.display_name, x.legal_name])
            : type === "broker"
              ? refer("broker", brokers, get("payee"), (x) => [x.display_name, x.legal_name])
              : null;
        const basis = lower(get("basis")).replace(/[\s-]+/g, "_");
        if (basis !== "per_unit" && basis !== "flat_ticket")
          errors.push("basis must be per_unit or flat_ticket.");
        input.basis = basis;
        input.unit_id = get("unit") ? refer("unit", units, get("unit"), (x) => [x.code, x.label]) : null;
        if (basis === "per_unit" && !get("unit")) errors.push("A per_unit rate needs a unit.");
        delete input.payee;
        delete input.unit;
        if (get("effective_from") && !isIsoDate(get("effective_from")))
          errors.push("effective_from must be YYYY-MM-DD.");
        uniqueKey = `${input.payee_id}:${input.unit_id}:${get("effective_from")}`;
        if (input.payee_id && isIsoDate(get("effective_from"))) {
          const scope = `${input.payee_id}:${basis === "flat_ticket" ? "flat" : (input.unit_id ?? "flat")}`;
          const hit = await tx.maybeOne<{ id: string }>(sql`
            SELECT id FROM payee_rate WHERE company_id = ${c} AND scope_key = ${scope}
              AND effective_from = ${get("effective_from")}::date`);
          if (hit) status = "exists";
        }
        break;
      }
    }
    if (uniqueKey) {
      if (seen.has(uniqueKey)) errors.push(`Repeats row ${seen.get(uniqueKey)}.`);
      else seen.set(uniqueKey, rowNumber);
    }
    if (doneKeys.has(rowRequestKey(fileSha256, kind, rowNumber))) status = "already_imported";
    if (errors.length) status = "error";
    rows.push({
      rowNumber,
      status,
      errors,
      cells: def.columns.map((col) => get(col)),
      input,
      archived,
    });
  }
  const counts: Record<DirRowStatus, number> = { new: 0, exists: 0, already_imported: 0, error: 0 };
  for (const r of rows) counts[r.status] += 1;
  return { kind, fileName, fileSha256, headers: def.columns, rows, counts, headerErrors };
}

export interface DirImportResult {
  created: number;
  skipped: number;
  failed: Array<{ row: number; message: string }>;
}

/** Creates every new row through the form's own function. Rows that fail are reported, not retried. */
export async function commitDirectoryImport(
  ctx: Ctx,
  kind: DirectoryKind,
  fileName: string,
  text: string,
): Promise<DirImportResult> {
  const preview = await previewDirectoryImport(ctx, kind, fileName, text);
  const blocking = preview.headerErrors.filter((e) => !e.startsWith("Unknown"));
  if (blocking.length) throw validation(blocking.join(" "));
  let created = 0;
  const failed: DirImportResult["failed"] = [];
  const ids: string[] = [];
  for (const row of preview.rows) {
    if (row.status !== "new") continue;
    const key = rowRequestKey(preview.fileSha256, kind, row.rowNumber);
    try {
      let id: string;
      switch (kind) {
        case "customers":
          id = (await createCustomer(ctx, row.input, key)).id;
          if (row.archived)
            await setDirectoryStatus(ctx, "customer", id, { status: "archived", revision: 1 });
          break;
        case "drivers":
        case "brokers": {
          const t = kind === "drivers" ? "driver" : "broker";
          id = (await createPayee(ctx, t, row.input, key)).id;
          if (row.archived) await setDirectoryStatus(ctx, t, id, { status: "archived", revision: 1 });
          break;
        }
        case "sites":
          id = (await createSite(ctx, row.input, key)).id;
          if (row.archived) await updateSite(ctx, id, { ...row.input, status: "archived", revision: 1 });
          break;
        case "jobs":
          id = (await createJob(ctx, row.input, key)).id;
          if (row.archived) await updateJob(ctx, id, { ...row.input, status: "archived", revision: 1 });
          break;
        case "customer_rates":
          id = (await addCustomerRate(ctx, row.input, key)).id;
          break;
        case "pay_rates":
          id = (await addPayeeRate(ctx, row.input, key)).id;
          break;
      }
      ids.push(id);
      created += 1;
    } catch (err) {
      failed.push({ row: row.rowNumber, message: toAppError(err).message });
    }
  }
  if (created > 0) {
    await withTx(async (tx) => {
      await audit(tx, {
        companyId: ctx.companyId,
        actorUserId: ctx.userId,
        operation: `import.${kind}`,
        entityType: "import_batch",
        entityId: ctx.companyId,
        details: {
          file_name: fileName,
          file_sha256: preview.fileSha256,
          created,
          failed: failed.length,
          skipped: preview.rows.length - created - failed.length,
        },
      });
    });
  }
  return { created, skipped: preview.rows.length - created - failed.length, failed };
}

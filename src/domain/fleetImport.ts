import { createHash } from "node:crypto";
import Papa from "papaparse";
import { isIsoDate, todayIn } from "@/lib/dates";
import { sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { createTruckInTx } from "./fleet";

/**
 * FL01 · Fleet CSV import with a preview. Each row has a unique import key (file hash + row
 * number), so importing the same file again creates nothing new. Rows that clash with existing
 * unit numbers in the same fleet, or with each other, are shown as errors and skipped.
 */

export const IMPORT_COLUMNS = [
  "unit_number",
  "ownership",
  "broker",
  "driver",
  "in_service_from",
  "plate",
  "vin",
  "make",
  "model",
  "year",
  "notes",
] as const;

export const SAMPLE_CSV = `unit_number,ownership,broker,driver,in_service_from,plate,vin,make,model,year,notes
21,own,,,2026-12-01,ABCD 123,,Kenworth,T880,2022,
B-30,brokered,North Broker Ltd.,,2026-12-01,,,,,,
`;

export type RowStatus = "new" | "already_imported" | "error";

export interface PreviewRow {
  rowNumber: number;
  status: RowStatus;
  errors: string[];
  unitNumber: string;
  fleetLabel: string;
  driverName: string | null;
  inServiceFrom: string;
  vehicle: string;
  input: Record<string, string | number | null>;
}

export interface ImportPreview {
  fileName: string;
  fileSha256: string;
  rows: PreviewRow[];
  counts: { new: number; already_imported: number; error: number };
  previousImport: { created_at: string; created_rows: number } | null;
  headerErrors: string[];
}

const OWN_WORDS = ["own", "my truck", "my trucks", "company", "owned", "drivered"];
const BROKER_WORDS = ["brokered", "broker", "outside", "hired"];

export async function previewTruckImport(
  tx: Db,
  ctx: Ctx,
  fileName: string,
  text: string,
): Promise<ImportPreview> {
  requirePermission(ctx, "fleet.manage");
  const normalizedText = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fileSha256 = createHash("sha256").update(normalizedText).digest("hex");
  const parsed = Papa.parse<Record<string, string>>(normalizedText, {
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
  if (!headers.includes("unit_number")) headerErrors.push("The file needs a unit_number column.");
  if (!headers.includes("ownership"))
    headerErrors.push("The file needs an ownership column (own or brokered).");
  const unknown = headers.filter((h) => !(IMPORT_COLUMNS as readonly string[]).includes(h));
  if (unknown.length) headerErrors.push(`Unknown columns will be ignored: ${unknown.join(", ")}.`);
  if (parsed.data.length > 1000) headerErrors.push("Import up to 1,000 trucks per file.");

  const [brokers, drivers, imported, previous] = await Promise.all([
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM broker WHERE company_id = ${ctx.companyId} AND status = 'active'`),
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM driver WHERE company_id = ${ctx.companyId} AND status = 'active'`),
    tx.many<{ import_key: string }>(sql`
      SELECT import_key FROM import_row WHERE company_id = ${ctx.companyId} AND import_key LIKE ${`${fileSha256}:%`}`),
    tx.maybeOne<{ created_at: string; created_rows: number }>(sql`
      SELECT created_at, created_rows FROM import_batch WHERE company_id = ${ctx.companyId} AND file_sha256 = ${fileSha256}
      ORDER BY created_at LIMIT 1`),
  ]);
  const importedKeys = new Set(imported.map((r) => r.import_key));
  const findByName = <T extends { display_name: string; legal_name: string }>(list: T[], name: string) => {
    const n = name.trim().toLowerCase();
    return list.filter((x) => x.display_name.toLowerCase() === n || x.legal_name.toLowerCase() === n);
  };
  const today = todayIn(ctx.timezone);
  const seen = new Map<string, number>();
  const rows: PreviewRow[] = [];

  for (
    let i = 0;
    i < parsed.data.length && headerErrors.filter((e) => !e.startsWith("Unknown")).length === 0;
    i++
  ) {
    const raw = parsed.data[i]!;
    const rowNumber = i + 2; // header is line 1
    const get = (k: string) => (raw[k] ?? "").trim();
    const errors: string[] = [];
    const unitNumber = get("unit_number");
    if (!unitNumber) errors.push("Unit number is missing.");
    else if (unitNumber.length > 20) errors.push("Unit number is longer than 20 characters.");
    const ownershipWord = get("ownership").toLowerCase();
    const ownership = OWN_WORDS.includes(ownershipWord)
      ? "own"
      : BROKER_WORDS.includes(ownershipWord)
        ? "brokered"
        : null;
    if (!ownership) errors.push(`Ownership must be "own" or "brokered" (found "${get("ownership")}").`);
    let brokerId: string | null = null;
    let fleetLabel = ownership === "own" ? "My trucks" : "Brokered";
    if (ownership === "brokered") {
      const name = get("broker");
      if (!name) errors.push("Brokered trucks need the broker's name.");
      else {
        const m = findByName(brokers, name);
        if (m.length === 0) errors.push(`Broker "${name}" is not in your directory. Add the broker first.`);
        else if (m.length > 1) errors.push(`More than one broker matches "${name}".`);
        else {
          brokerId = m[0]!.id;
          fleetLabel = m[0]!.display_name;
        }
      }
    }
    let driverId: string | null = null;
    let driverName: string | null = null;
    const driverText = get("driver");
    if (driverText) {
      if (ownership === "brokered")
        errors.push("A brokered truck's work belongs to its broker — leave the driver empty.");
      else {
        const m = findByName(drivers, driverText);
        if (m.length !== 1)
          errors.push(
            m.length === 0
              ? `Driver "${driverText}" is not in your directory.`
              : `More than one driver matches "${driverText}".`,
          );
        else {
          driverId = m[0]!.id;
          driverName = m[0]!.display_name;
        }
      }
    }
    const inServiceFrom = get("in_service_from") || today;
    if (!isIsoDate(inServiceFrom))
      errors.push(`in_service_from must be a date like 2026-12-01 (found "${inServiceFrom}").`);
    const yearText = get("year");
    const year = yearText ? Number(yearText) : null;
    if (yearText && (!Number.isInteger(year) || year! < 1950 || year! > 2100))
      errors.push(`Year "${yearText}" is not valid.`);

    // Duplicate inside the file (same fleet + number)
    if (unitNumber && ownership && (ownership === "own" || brokerId)) {
      const k = `${ownership === "own" ? "own" : brokerId}|${unitNumber
        .toUpperCase()
        .replace(/[\s_/.-]+/g, "")
        .replace(/^0+(?=\d)/, "")}`;
      if (seen.has(k)) errors.push(`Same unit number and fleet as row ${seen.get(k)}.`);
      else seen.set(k, rowNumber);
    }

    const importKey = `${fileSha256}:${rowNumber}`;
    let status: RowStatus = errors.length ? "error" : "new";
    if (importedKeys.has(importKey)) {
      status = "already_imported";
      errors.length = 0;
    } else if (status === "new" && unitNumber && ownership && isIsoDate(inServiceFrom)) {
      const scope = ownership === "own" ? "own" : brokerId!;
      const clash = await tx.maybeOne<{ unit_number: string }>(sql`
        SELECT unit_number FROM truck_unit_number
        WHERE company_id = ${ctx.companyId} AND fleet_scope = ${scope} AND unit_key = normalize_unit_key(${unitNumber})
          AND daterange(valid_from, valid_to) && daterange(${inServiceFrom}::date, NULL)`);
      if (clash) {
        status = "error";
        errors.push(
          `${fleetLabel} already has a truck numbered ${clash.unit_number} for these dates. It looks like a duplicate.`,
        );
      }
    }
    rows.push({
      rowNumber,
      status,
      errors,
      unitNumber,
      fleetLabel,
      driverName,
      inServiceFrom,
      vehicle: [yearText, get("make"), get("model")].filter(Boolean).join(" "),
      input: {
        ownership,
        broker_id: brokerId,
        unit_number: unitNumber,
        in_service_from: inServiceFrom,
        driver_id: driverId,
        plate: get("plate") || null,
        vin: get("vin") || null,
        make: get("make") || null,
        model: get("model") || null,
        year: year,
        notes: get("notes") || null,
      },
    });
  }
  return {
    fileName,
    fileSha256,
    rows,
    counts: {
      new: rows.filter((r) => r.status === "new").length,
      already_imported: rows.filter((r) => r.status === "already_imported").length,
      error: rows.filter((r) => r.status === "error").length,
    },
    previousImport: previous,
    headerErrors,
  };
}

/** Imports the rows marked "new". Re-runs the preview inside the transaction so it cannot go stale. */
export async function commitTruckImport(
  ctx: Ctx,
  fileName: string,
  text: string,
  requestKey?: string | null,
) {
  requirePermission(ctx, "fleet.manage");
  return withTx(async (tx) => {
    const preview = await previewTruckImport(tx, ctx, fileName, text);
    if (preview.headerErrors.some((e) => !e.startsWith("Unknown")))
      throw validation(preview.headerErrors.join(" "));
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "truck.import",
        requestKey,
        body: { sha: preview.fileSha256 },
        actor: ctx.userId,
      },
      async () => {
        const batch = await tx.one<{ id: string }>(sql`
          INSERT INTO import_batch (company_id, kind, file_name, file_sha256, row_count, created_by)
          VALUES (${ctx.companyId}, 'trucks', ${fileName}, ${preview.fileSha256}, ${preview.rows.length}, ${ctx.userId})
          RETURNING id`);
        let created = 0;
        for (const row of preview.rows.filter((r) => r.status === "new")) {
          const truckId = await createTruckInTx(tx, ctx, row.input);
          await tx.exec(sql`
            INSERT INTO import_row (company_id, import_key, batch_id, row_number, entity_type, entity_id)
            VALUES (${ctx.companyId}, ${`${preview.fileSha256}:${row.rowNumber}`}, ${batch.id}, ${row.rowNumber}, 'truck', ${truckId})`);
          created++;
        }
        const skipped = preview.rows.length - created;
        await tx.exec(
          sql`UPDATE import_batch SET created_rows = ${created}, skipped_rows = ${skipped} WHERE id = ${batch.id}`,
        );
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "truck.import",
          entityType: "import_batch",
          entityId: batch.id,
          details: {
            file: fileName,
            created,
            skipped,
            already_imported: preview.counts.already_imported,
            errors: preview.counts.error,
          },
        });
        return {
          created,
          skipped,
          alreadyImported: preview.counts.already_imported,
          errors: preview.counts.error,
        };
      },
    );
  });
}

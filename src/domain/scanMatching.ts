import { addMonths, isIsoDate } from "@/lib/dates";
import { sql, type Db } from "@/lib/db";
import type { Ctx } from "@/server/context";
import type { CombinedTicket, FieldSuggestion } from "./scanCompare";
import { FIELD_LABEL, type FieldKey } from "./scanReading";
import { listTruckOptions, suggestDriver } from "./truckLookup";
import type { EntryInput } from "./workslips";

/**
 * S02–S03 · Turns a compared reading into a draft workslip entry using only records that already
 * exist in the company (trucks on the service date, customers, jobs, sites, materials, units and
 * drivers). Nothing is created from text and no rate is ever looked at. Anything that does not
 * match exactly one record is left empty and flagged for the person checking the ticket.
 */

export interface ScanFlag {
  /** A reading field, or "ticket" for the ticket as a whole. */
  field: FieldKey | "ticket";
  level: "info" | "warn" | "err";
  message: string;
}

export interface Directory {
  customers: Array<{ id: string; name: string }>;
  jobs: Array<{
    id: string;
    customer_id: string;
    code: string | null;
    name: string;
    pickup_site_id: string | null;
    dropoff_site_id: string | null;
  }>;
  sites: Array<{ id: string; name: string }>;
  materials: Array<{ id: string; name: string; code: string | null }>;
  units: Array<{ id: string; code: string; kind: "time" | "weight" | "count" }>;
  drivers: Array<{ id: string; display_name: string; legal_name: string }>;
  brokers: Array<{ id: string; display_name: string; legal_name: string }>;
}

/** Active directory records of the company, read once per scan. */
export async function loadDirectory(tx: Db, ctx: Ctx): Promise<Directory> {
  const c = ctx.companyId;
  const [customers, jobs, sites, materials, units, drivers, brokers] = await Promise.all([
    tx.many<Directory["customers"][number]>(
      sql`SELECT id, name FROM customer WHERE company_id = ${c} AND status = 'active'`,
    ),
    tx.many<Directory["jobs"][number]>(sql`
      SELECT id, customer_id, code, name, pickup_site_id, dropoff_site_id FROM job
      WHERE company_id = ${c} AND status = 'active'`),
    tx.many<Directory["sites"][number]>(
      sql`SELECT id, name FROM site WHERE company_id = ${c} AND status = 'active'`,
    ),
    tx.many<Directory["materials"][number]>(
      sql`SELECT id, name, code FROM material WHERE company_id = ${c} AND status = 'active'`,
    ),
    tx.many<Directory["units"][number]>(
      sql`SELECT id, code, kind FROM unit_of_measure WHERE company_id = ${c} AND status = 'active'`,
    ),
    tx.many<Directory["drivers"][number]>(
      sql`SELECT id, display_name, legal_name FROM driver WHERE company_id = ${c} AND status = 'active'`,
    ),
    tx.many<Directory["brokers"][number]>(
      sql`SELECT id, display_name, legal_name FROM broker WHERE company_id = ${c} AND status = 'active'`,
    ),
  ]);
  return { customers, jobs, sites, materials, units, drivers, brokers };
}

const SUFFIXES = /\b(ltd|limited|inc|incorporated|corp|corporation|co|company|llc|ulc|the)\b/g;

/** Name comparison form: lower case, letters and digits only, common company suffixes removed. */
export function nameKey(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Same rule as the database's unit-number key, after dropping words like "Truck" and "#". */
export function unitKey(s: string | null | undefined): string {
  return (s ?? "")
    .toUpperCase()
    .replace(/^\s*(TRUCK|UNIT|TRK|NO\.?|#)\s*/g, "")
    .replace(/#/g, "")
    .trim()
    .replace(/[\s_/.-]+/g, "")
    .replace(/^0+(?=[0-9])/, "");
}

/**
 * The unit written on the ticket, only when it is explicit. "T", "t", "ton" and "tons" are never
 * turned into tonnes or short tons: the person checking chooses.
 */
export function unitCodeFor(written: string | null | undefined): { code: string | null; ambiguous: boolean } {
  const w = (written ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!w) return { code: null, ambiguous: false };
  if (/^(h|hr|hrs|hour|hours)$/.test(w)) return { code: "h", ambiguous: false };
  if (/^(load|loads|ld|lds)$/.test(w)) return { code: "load", ambiguous: false };
  if (/^(tonne|tonnes|metric tonnes?|metric tons?|mt)$/.test(w)) return { code: "t", ambiguous: false };
  if (/^(short tons?|us tons?|net tons?)$/.test(w)) return { code: "ton", ambiguous: false };
  if (/^(kg|kgs|kilo|kilos|kilograms?)$/.test(w)) return { code: "kg", ambiguous: false };
  if (/^(lb|lbs|pounds?)$/.test(w)) return { code: "lb", ambiguous: false };
  return { code: null, ambiguous: /^(t|tn|tns|ton|tons)$/.test(w) };
}

function shown(f: FieldSuggestion): string {
  return f.text ?? f.value ?? "";
}

function readingOf(r: FieldSuggestion["a"]): string {
  return r?.text ?? r?.value ?? "blank";
}

/** Flags that follow from the comparison itself. */
function comparisonFlags(t: CombinedTicket): ScanFlag[] {
  const flags: ScanFlag[] = [];
  if (t.agreement !== "both") {
    flags.push({
      field: "ticket",
      level: "warn",
      message:
        "Only one reader found this ticket. Check that it is a separate ticket and that every value matches the image.",
    });
  }
  for (const [key, f] of Object.entries(t.fields) as Array<[FieldKey, FieldSuggestion]>) {
    if (f.status === "conflict") {
      flags.push({
        field: key,
        level: "err",
        message: `The readers disagree: "${readingOf(f.a)}" and "${readingOf(f.b)}". Read it from the image.`,
      });
    } else if (f.status === "unclear") {
      flags.push({
        field: key,
        level: "warn",
        message: `Hard to read: "${shown(f)}". Check it on the image.`,
      });
    } else if (f.status === "one_reader" && t.agreement === "both") {
      flags.push({
        field: key,
        level: "warn",
        message: `Only one reader saw "${shown(f)}". Check it on the image.`,
      });
    }
  }
  for (const key of ["ticket_number", "service_date", "truck_number", "quantity"] as FieldKey[]) {
    if (t.fields[key].status === "blank")
      flags.push({ field: key, level: "warn", message: `${FIELD_LABEL[key]} was not found on the ticket.` });
  }
  return flags;
}

/** Suggestable value of a field: not when the readers disagree. */
function val(t: CombinedTicket, key: FieldKey): string | null {
  const f = t.fields[key];
  return f.status === "conflict" || f.status === "blank" ? null : (f.value?.trim() ?? null) || null;
}

function uniqueBy<T>(items: T[], key: (t: T) => string, wanted: string): T[] {
  return wanted ? items.filter((i) => key(i) === wanted) : [];
}

function dayMonthAmbiguous(text: string | null): boolean {
  const m = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\s*$/.exec(text ?? "");
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a !== b && a >= 1 && a <= 12 && b >= 1 && b <= 12;
}

export async function matchTicket(
  tx: Db,
  ctx: Ctx,
  dir: Directory,
  t: CombinedTicket,
  today: string,
): Promise<{ entry: EntryInput; flags: ScanFlag[] }> {
  const flags = comparisonFlags(t);
  const entry: EntryInput = { source: "paper_ticket" };
  const notes: string[] = [];

  // Reference and issuer, exactly as written.
  const number = val(t, "ticket_number");
  if (number) entry.ticket_number = number.slice(0, 60);
  const issuer = val(t, "ticket_issuer");
  if (issuer) entry.ticket_issuer = issuer.slice(0, 120);

  // Service date
  let serviceDate: string | null = null;
  const date = val(t, "service_date");
  if (date) {
    if (!isIsoDate(date)) {
      flags.push({
        field: "service_date",
        level: "warn",
        message: `"${shown(t.fields.service_date)}" is not a date the app can use. Enter it from the image.`,
      });
    } else {
      entry.service_date = date;
      serviceDate = date;
      if (date > today)
        flags.push({ field: "service_date", level: "warn", message: "The date is in the future. Check it." });
      else if (date < addMonths(today, -18))
        flags.push({
          field: "service_date",
          level: "warn",
          message: "The date is more than 18 months ago. Check it.",
        });
      if (t.fields.service_date.status !== "unclear" && dayMonthAmbiguous(t.fields.service_date.text)) {
        flags.push({
          field: "service_date",
          level: "warn",
          message: `"${t.fields.service_date.text}" can be read day-first or month-first. Check the date.`,
        });
      }
    }
  }

  // Customer: exactly one name match.
  const customerText = val(t, "customer");
  if (customerText) {
    const key = nameKey(customerText);
    let found = uniqueBy(dir.customers, (c) => nameKey(c.name), key);
    let partial = false;
    if (found.length === 0 && key.length >= 4) {
      found = dir.customers.filter((c) => {
        const k = nameKey(c.name);
        return k.includes(key) || key.includes(k);
      });
      partial = true;
    }
    if (found.length === 1) {
      entry.customer_id = found[0]!.id;
      if (partial)
        flags.push({
          field: "customer",
          level: "warn",
          message: `"${customerText}" was matched to ${found[0]!.name}. Check it.`,
        });
    } else {
      flags.push({
        field: "customer",
        level: "warn",
        message:
          found.length > 1
            ? `"${customerText}" could be ${found.map((c) => c.name).join(", ")}. Choose the customer.`
            : `No customer called "${customerText}" in Customers. Choose one, or add the customer first.`,
      });
    }
  }

  // Job: by code or name, within the customer when known.
  const jobText = val(t, "job");
  let job: Directory["jobs"][number] | null = null;
  if (jobText) {
    const pool = entry.customer_id ? dir.jobs.filter((j) => j.customer_id === entry.customer_id) : dir.jobs;
    const code = jobText.trim().toUpperCase();
    let found = pool.filter((j) => j.code && j.code.trim().toUpperCase() === code);
    if (found.length === 0) found = uniqueBy(pool, (j) => nameKey(j.name), nameKey(jobText));
    if (found.length === 1) {
      job = found[0]!;
      entry.job_id = job.id;
      if (!entry.customer_id) entry.customer_id = job.customer_id;
    } else {
      flags.push({
        field: "job",
        level: "info",
        message:
          found.length > 1
            ? `"${jobText}" matches more than one job. Choose the job.`
            : `No job matches "${jobText}".`,
      });
    }
  }

  // Sites: a known site, otherwise the text as written. The job's sites fill in blanks.
  for (const [field, idKey, textKey, jobKey] of [
    ["pickup", "pickup_site_id", "pickup_location", "pickup_site_id"],
    ["dropoff", "dropoff_site_id", "dropoff_location", "dropoff_site_id"],
  ] as const) {
    const text = val(t, field);
    if (text) {
      const found = uniqueBy(dir.sites, (s) => nameKey(s.name), nameKey(text));
      if (found.length === 1) entry[idKey] = found[0]!.id;
      else entry[textKey] = text.slice(0, 200);
    } else if (job?.[jobKey]) {
      entry[idKey] = job[jobKey];
      flags.push({ field, level: "info", message: `Not written on the ticket; taken from the job.` });
    }
  }

  // Material: by name or code.
  const materialText = val(t, "material");
  if (materialText) {
    let found = uniqueBy(dir.materials, (m) => nameKey(m.name), nameKey(materialText));
    if (found.length === 0)
      found = dir.materials.filter(
        (m) => m.code && m.code.trim().toUpperCase() === materialText.trim().toUpperCase(),
      );
    if (found.length === 1) entry.material_id = found[0]!.id;
    else {
      flags.push({
        field: "material",
        level: "info",
        message: `No material matches "${materialText}". Choose one.`,
      });
      notes.push(`Material on ticket: ${materialText}`);
    }
  }

  // Truck: the unit number on the service date. Two fleets can share a number.
  const truckText = val(t, "truck_number");
  let truck: { truck_id: string; ownership: "own" | "brokered"; broker_name: string | null } | null = null;
  if (truckText) {
    if (!serviceDate) {
      flags.push({
        field: "truck_number",
        level: "warn",
        message: `Truck "${truckText}": enter the date to find the truck.`,
      });
    } else {
      const options = await listTruckOptions(ctx, serviceDate, tx);
      let found = options.filter((o) => unitKey(o.unit_number) === unitKey(truckText));
      if (found.length > 1) {
        // Prefer the broker whose name is printed on the ticket.
        const hints = [issuer, val(t, "notes"), val(t, "driver_name")].map(nameKey).filter(Boolean);
        const byBroker = found.filter(
          (o) =>
            o.broker_name &&
            hints.some((h) => h.includes(nameKey(o.broker_name)) || nameKey(o.broker_name).includes(h)),
        );
        if (byBroker.length === 1) found = byBroker;
      }
      if (found.length === 1) {
        truck = found[0]!;
        entry.truck_id = truck.truck_id;
      } else {
        flags.push({
          field: "truck_number",
          level: "err",
          message:
            found.length > 1
              ? `Several trucks were numbered "${truckText}" on that date (${found
                  .map((o) => (o.ownership === "own" ? "own fleet" : o.broker_name))
                  .join(", ")}). Choose the truck.`
              : `No truck was numbered "${truckText}" on that date. Choose the truck.`,
        });
      }
    }
  }

  // Driver: a company truck's driver comes from the truck for that day; a name on the ticket is
  // compared with it. A brokered ticket keeps the name as written, for reference only.
  const driverText = val(t, "driver_name") ?? val(t, "driver_number");
  if (driverText && truck?.ownership === "brokered") {
    entry.paper_driver_name = driverText.slice(0, 120);
  } else if (driverText && truck?.ownership === "own" && serviceDate) {
    const key = nameKey(driverText);
    let found = dir.drivers.filter((d) => nameKey(d.display_name) === key || nameKey(d.legal_name) === key);
    if (found.length === 0 && key.length >= 3) {
      found = dir.drivers.filter((d) =>
        [d.display_name, d.legal_name].some(
          (n) => nameKey(n).split(" ").includes(key) || nameKey(n).startsWith(key),
        ),
      );
    }
    const suggestion = await suggestDriver(tx, ctx, {
      truckId: truck.truck_id,
      serviceDate,
      startTime: val(t, "start_time"),
      chosenAssignmentId: null,
    });
    const usual = suggestion.suggested;
    if (found.length === 1 && usual && found[0]!.id === usual.driver_id) {
      // The name on the ticket is the truck's driver that day.
    } else if (found.length === 1) {
      flags.push({
        field: "driver_name",
        level: "warn",
        message: usual
          ? `The ticket says "${driverText}" (${found[0]!.display_name}), but the truck's driver that day is ${usual.name}. Choose who drove.`
          : `The ticket says "${driverText}" (${found[0]!.display_name}). Choose who drove.`,
      });
    } else if (found.length > 1) {
      flags.push({
        field: "driver_name",
        level: "warn",
        message: `"${driverText}" could be ${found.map((d) => d.display_name).join(", ")}. Choose who drove.`,
      });
    } else {
      flags.push({
        field: "driver_name",
        level: "warn",
        message: `No driver matches "${driverText}". Choose who drove.`,
      });
    }
  } else if (driverText) {
    flags.push({ field: "driver_name", level: "info", message: `Driver on the ticket: "${driverText}".` });
  }

  // Times
  const start = val(t, "start_time");
  const end = val(t, "end_time");
  const timeOk = (s: string | null) => s !== null && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  if (start && !timeOk(start))
    flags.push({
      field: "start_time",
      level: "warn",
      message: `"${start}" is not a time. Enter it from the image.`,
    });
  if (end && !timeOk(end))
    flags.push({
      field: "end_time",
      level: "warn",
      message: `"${end}" is not a time. Enter it from the image.`,
    });
  if (timeOk(start)) {
    entry.start_time = start;
    if (timeOk(end)) {
      if (end! <= start!) {
        flags.push({
          field: "end_time",
          level: "warn",
          message: `The end (${end}) is before the start. If the shift went past midnight, enter the end date.`,
        });
      } else entry.end_time = end;
    }
  }
  const breaks = val(t, "break_minutes");
  if (breaks && entry.start_time && /^\d{1,3}$/.test(breaks)) entry.break_minutes = Number(breaks);

  // Quantity and unit: only an explicit unit is used.
  const qty = val(t, "quantity");
  const unitText = t.fields.quantity_unit.status === "conflict" ? null : t.fields.quantity_unit.text;
  const unit = unitCodeFor(unitText);
  const unitRow = unit.code ? dir.units.find((u) => u.code === unit.code) : undefined;
  if (qty) entry.quantity = qty;
  if (unitRow) {
    entry.unit_id = unitRow.id;
    entry.billing_basis = unitRow.kind === "time" ? "hour" : unitRow.kind === "weight" ? "weight" : "load";
  } else if (unit.ambiguous) {
    entry.billing_basis = "weight";
    flags.push({
      field: "quantity_unit",
      level: "warn",
      message: `The unit is written "${unitText}". Choose tonnes or tons — it is never guessed.`,
    });
  } else if (qty) {
    flags.push({
      field: "quantity_unit",
      level: "warn",
      message: unitText
        ? `The unit "${unitText}" is not one the app knows. Choose the unit.`
        : "No unit is written. Choose the unit.",
    });
  }
  const gross = val(t, "gross_weight");
  const tare = val(t, "tare_weight");
  if (gross && tare && /^\d+(\.\d+)?$/.test(gross) && /^\d+(\.\d+)?$/.test(tare)) {
    const net = Number(gross) - Number(tare);
    if (
      qty &&
      /^\d+(\.\d+)?$/.test(qty) &&
      Math.abs(net - Number(qty)) > Math.max(0.01, Number(qty) * 0.005)
    ) {
      flags.push({
        field: "quantity",
        level: "warn",
        message: `Gross ${gross} − tare ${tare} is ${Number(net.toFixed(4))}, not ${qty}. Check the weights.`,
      });
    } else if (!qty) {
      flags.push({
        field: "quantity",
        level: "info",
        message: `No net weight written. Gross ${gross} − tare ${tare} is ${Number(net.toFixed(4))}.`,
      });
    }
  }

  const otherText = val(t, "notes");
  if (otherText) notes.push(otherText);
  if (notes.length > 0) entry.notes = `From the scan: ${notes.join(" · ")}`.slice(0, 2000);
  return { entry, flags };
}

/** Plain-language summary of the flags, for the draft's first revision note. */
export function flagSummary(flags: ScanFlag[]): string {
  const n = flags.filter((f) => f.level !== "info").length;
  return n === 0 ? "Nothing flagged" : `${n} item${n === 1 ? "" : "s"} to check`;
}

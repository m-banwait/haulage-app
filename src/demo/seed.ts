/**
 * Demo company: "Ridgeline Haulage (Demo) Ltd." — entirely synthetic data.
 * Built through the same business functions the screens use, with dates relative to today so
 * the demo always looks current. Reset touches ONLY the demo company; real companies and the
 * user accounts that belong to them are never removed.
 */
import { addDays, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { createCompany, updateCompany } from "@/domain/companies";
import { ctxFor } from "@/domain/ctx";
import { createCustomer, createPayee, addTaxRegistration, listTaxRegistrations } from "@/domain/directory";
import { addAssignment, archiveTruck, createTruck, renumberTruck, setDayDrivers } from "@/domain/fleet";
import { createJob, createMaterial, createSite, listUnits } from "@/domain/operations";
import { addCustomerRate, addPayeeRate } from "@/domain/rates";
import {
  addTicketsToDraft,
  createInvoiceDraft,
  issueInvoice,
  recordDelivery,
  updateDraftDetails,
} from "@/domain/invoices";
import { listPaymentMethods, openTickets, postReceipt } from "@/domain/receipts";
import { approveBill, recordSettlement } from "@/domain/payables";
import { getBill, listBills } from "@/domain/payableViews";
import { recordSupplierDocument } from "@/domain/supplierDocs";
import { addFrequency, generatePeriods, getTaxProfile, updateTaxProfile } from "@/domain/tax";
import { centsToInput } from "@/lib/money";
import { addMember, createLocalUser, setLocalPassword } from "@/domain/users";
import {
  approveWorkslip,
  changeWorkslipStatus,
  createWorkslip,
  decideDuplicate,
  findDuplicates,
  getWorkslip,
  listApprovedUnbilled,
  type EntryInput,
} from "@/domain/workslips";
import type { Ctx } from "@/server/context";
import { removeCompanyFiles } from "@/server/storage";

export const DEMO_COMPANY_NAME = "Ridgeline Haulage (Demo) Ltd.";
export const DEMO_PASSWORD = "haulage-demo";
export const DEMO_USERS = [
  { email: "admin@demo.test", name: "Sam Admin", roles: ["administrator"], platform: true },
  { email: "reviewer@demo.test", name: "Riley Reviewer", roles: ["reviewer"], platform: false },
  { email: "clerk@demo.test", name: "Casey Clerk", roles: ["office_clerk"], platform: false },
] as const;

const TZ = "America/Toronto";

export async function demoCompanyId(tx: Db = db()): Promise<string | null> {
  const row = await tx.maybeOne<{ id: string }>(sql`SELECT id FROM company WHERE is_demo`);
  return row?.id ?? null;
}

/** Deletes only the demo company's records (explicit order, one transaction). */
export async function deleteDemoCompany(): Promise<boolean> {
  const id = await demoCompanyId();
  if (!id) return false;
  await withTx(async (tx) => {
    const tables = [
      "company_secret",
      "scan_reading",
      "scan_job",
      "scan_ticket",
      "scan_submission",
      "scan_settings",
      "daily_reconciliation",
      "launch_signoff",
      "launch_owner",
      "company_launch",
      "opening_item",
      "opening_batch",
      "tax_remittance",
      "tax_filing_record",
      "tax_return_version",
      "tax_event_review",
      "tax_external_entry",
      "tax_external_import",
      "purchase_tax_event",
      "supplier_document_line",
      "supplier_document",
      "payable_exception",
      "obligation_settlement",
      "bill_settlement",
      "bill_document",
      "bill_line",
      "payable_hold",
      "bill",
      "payable_obligation",
      "sales_tax_event",
      "allocation_reversal",
      "receipt_allocation",
      "receipt_document",
      "receipt",
      "payment_method",
      "document_delivery",
      "credit_note_line",
      "credit_note",
      "invoice_line",
      "invoice",
      "billing_settings",
      "workslip_attachment",
      "duplicate_decision",
      "workslip_event",
      "workslip_approval",
      "workslip_revision",
      "workslip",
      "import_row",
      "import_batch",
      "payee_tax_registration",
      "customer_rate",
      "payee_rate",
      "truck_day_driver",
      "truck_assignment",
      "truck_unit_number",
      "truck",
      "job",
      "site",
      "material",
      "unit_of_measure",
      "customer",
      "driver",
      "broker",
      "stored_file",
      "tax_reporting_period",
      "tax_filing_frequency",
      "tax_rate",
      "company_tax_profile",
      "document_sequence",
      "audit_event",
      "membership",
    ];
    // Scanned drafts point back at the scan they came from; let go of that link first.
    await tx.exec(sql`UPDATE workslip SET scan_ticket_id = NULL WHERE company_id = ${id}`);
    // The logo points at a stored file, so let go of it before the files are removed.
    await tx.exec(
      sql`UPDATE company SET logo_file_id = NULL, logo_dark_file_id = NULL WHERE id = ${id} AND is_demo`,
    );
    for (const t of tables) await tx.exec(sql`DELETE FROM ${sql.raw(t)} WHERE company_id = ${id}`);
    await tx.exec(sql`DELETE FROM company WHERE id = ${id} AND is_demo`);
  });
  await removeCompanyFiles(id);
  return true;
}

async function ensureDemoUsers(resetPasswords: boolean): Promise<Record<string, string>> {
  return withTx(async (tx) => {
    const ids: Record<string, string> = {};
    for (const u of DEMO_USERS) {
      const existing = await tx.maybeOne<{ id: string }>(
        sql`SELECT id FROM auth_user WHERE lower(email) = ${u.email}`,
      );
      if (existing) {
        ids[u.email] = existing.id;
        if (resetPasswords) await setLocalPassword(tx, existing.id, DEMO_PASSWORD);
      } else {
        ids[u.email] = await createLocalUser(tx, { email: u.email, name: u.name, password: DEMO_PASSWORD });
      }
      if (u.platform) {
        await tx.exec(sql`
          INSERT INTO platform_role (user_id, can_create_companies) VALUES (${ids[u.email]}, true)
          ON CONFLICT (user_id) DO UPDATE SET can_create_companies = true`);
      }
    }
    return ids;
  });
}

/** A tiny one-page PDF so the demo has a viewable "scanned" ticket. */
function demoPdf(lines: string[]): File {
  const text = lines
    .map(
      (l, i) =>
        `${i === 0 ? "BT /F1 15 Tf 28 210 Td" : "0 -24 Td /F1 12 Tf"} (${l.replace(/[()\\]/g, "")}) Tj`,
    )
    .join("\n")
    .concat(" ET");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 260] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new File([body], `${lines[1]?.replace(/[^\w-]+/g, "-") ?? "ticket"}.pdf`, {
    type: "application/pdf",
  });
}

export async function createDemoCompany(): Promise<string> {
  const users = await ensureDemoUsers(false);
  const adminId = users["admin@demo.test"]!;
  const { companyId } = await createCompany(
    { userId: adminId },
    { legal_name: DEMO_COMPANY_NAME, trade_name: "Ridgeline Haulage (Demo)", timezone: TZ },
    null,
    { isDemo: true },
  );
  const admin = await ctxFor(db(), adminId, companyId);
  await addMember(admin, {
    email: "reviewer@demo.test",
    name: "Riley Reviewer",
    password: null,
    roles: ["reviewer"],
  });
  await addMember(admin, {
    email: "clerk@demo.test",
    name: "Casey Clerk",
    password: null,
    roles: ["office_clerk"],
  });
  const reviewer = await ctxFor(db(), users["reviewer@demo.test"]!, companyId);
  const clerk = await ctxFor(db(), users["clerk@demo.test"]!, companyId);

  const today = todayIn(TZ);
  const d = (offset: number) => addDays(today, offset);
  const year = Number(today.slice(0, 4));

  // Company and GST/HST setup (synthetic numbers)
  await updateCompany(admin, {
    legal_name: DEMO_COMPANY_NAME,
    trade_name: "Ridgeline Haulage (Demo)",
    address_line1: "100 Demo Quarry Road",
    city: "Barrie",
    postal_code: "L4N 0A0",
    phone: "705-555-0100",
    email: "office@ridgeline.demo.test",
    timezone: TZ,
    revision: 1,
  });
  const profile = await getTaxProfile(admin);
  await updateTaxProfile(admin, {
    legal_name: DEMO_COMPANY_NAME,
    business_name: "Ridgeline Haulage (Demo)",
    gst_hst_account: "123456789RT0001",
    registration_effective_from: "2020-01-01",
    method: "regular",
    method_confirmed_on: `${year}-01-15`,
    filer_type: "corporation",
    fiscal_year_end_month: 12,
    fiscal_year_end_day: 31,
    reviewer_user_id: adminId,
    revision: profile.revision,
  });
  await addFrequency(admin, {
    frequency: "monthly",
    effective_from: "2020-01-01",
    confirmed: "on",
    note: "Demo setting",
  });
  await generatePeriods(admin, { fiscal_year: year });
  await generatePeriods(admin, { fiscal_year: year + 1 });

  // Operations lists
  const units = Object.fromEntries((await listUnits(admin)).map((u) => [u.code, u.id])) as Record<
    string,
    string
  >;
  const site = async (name: string, address: string) => (await createSite(admin, { name, address })).id;
  const pit4 = await site("Stonebridge Pit 4", "Concession 6, Oro-Medonte");
  const maple = await site("Maple Court subdivision", "Maple Court, Barrie");
  const hwy11 = await site("Hwy 11 at km 112", "Highway 11 northbound");
  const yard = await site("Ridgeline yard", "100 Demo Quarry Road, Barrie");
  const asphaltPlant = await site("Bluewater asphalt plant", "Industrial Park Road, Orillia");
  const mat = async (name: string, code: string) => (await createMaterial(admin, { name, code })).id;
  const gravelA = await mat("Granular A", "GA");
  const granularB = await mat("Granular B", "GB");
  const asphalt = await mat("Hot-mix asphalt", "HMA");
  // On the materials list for choosing, but not on any demo ticket.
  await mat('Clear stone 3/4"', "CS34");
  await mat("Clean fill", "FILL");

  const cust = async (name: string, contact: string, city: string) =>
    (
      await createCustomer(admin, {
        name,
        legal_name: `${name} Inc.`,
        contact_name: contact,
        city,
        province: "ON",
        email: `ap@${name.toLowerCase().replace(/[^a-z]+/g, "")}.demo.test`,
      })
    ).id;
  const copperleaf = await cust("Copperleaf Construction", "Dana Ellis", "Barrie");
  const bluewater = await cust("Bluewater Paving", "Marc Boucher", "Orillia");
  const stonebridge = await cust("Stonebridge Aggregates", "Priya Shah", "Oro-Medonte");
  const job = async (customer_id: string, code: string, name: string, pickup: string, dropoff: string) =>
    (await createJob(admin, { customer_id, code, name, pickup_site_id: pickup, dropoff_site_id: dropoff }))
      .id;
  const jobMaple = await job(copperleaf, "CC-214", "Maple Court subdivision base", pit4, maple);
  const jobHwy = await job(bluewater, "BP-11", "Hwy 11 resurfacing", asphaltPlant, hwy11);
  const jobStock = await job(stonebridge, "SA-P4", "Pit 4 stockpile moves", pit4, yard);

  // Drivers: independent contractors, no sign-in accounts
  const driverNames = [
    "Aiden Brooks",
    "Priya Nair",
    "Marco Silva",
    "Jenna Clarke",
    "Omar Haddad",
    "Sofia Rossi",
    "Ethan Wong",
    "Grace Kim",
    "Noah Tremblay",
    "Hannah Lee",
    "Daniel Osei",
    "Leah Martin",
    "Victor Alvarez",
  ];
  const drivers: string[] = [];
  for (let i = 0; i < driverNames.length; i++) {
    const name = driverNames[i]!;
    const id = (
      await createPayee(
        admin,
        "driver",
        {
          legal_name: name,
          business_name: i % 3 === 0 ? `${name.split(" ")[1]} Trucking` : null,
          phone: `705-555-01${String(10 + i)}`,
          city: "Barrie",
          province: "ON",
          payment_terms: "Paid per pay period after the customer pays the ticket",
        },
        null,
      )
    ).id;
    drivers.push(id);
    if (i === 6) continue; // Ethan Wong: status unknown (shows in missing setup report)
    await addTaxRegistration(
      admin,
      "driver",
      id,
      i === 9
        ? {
            status: "not_registered",
            effective_from: "2024-01-01",
            verified_on: d(-200),
            verification_method: "Small supplier declaration on file",
          }
        : {
            status: "registered",
            gst_hst_number: `${String(700000001 + i * 1111)}RT0001`,
            effective_from: "2022-01-01",
            verified_on: i === 3 ? null : d(-120),
            transaction_date_checked: i === 3 ? null : d(-120),
            verification_method: i === 3 ? null : "CRA GST/HST Registry",
          },
    );
  }
  const spareDriver = drivers[12]!;

  const north = (
    await createPayee(
      admin,
      "broker",
      {
        legal_name: "North Broker Ltd.",
        contact_name: "Ray North",
        phone: "705-555-0190",
        city: "Orillia",
        province: "ON",
        payment_terms: "Net 30 from statement",
      },
      null,
    )
  ).id;
  const westHill = (
    await createPayee(
      admin,
      "broker",
      {
        legal_name: "West Hill Haulage Inc.",
        display_name: "West Hill Haulage",
        contact_name: "Tess Hill",
        phone: "705-555-0191",
        city: "Midland",
        province: "ON",
        payment_terms: "Net 15",
      },
      null,
    )
  ).id;
  for (const [id, n] of [
    [north, "811112222RT0001"],
    [westHill, "822223333RT0001"],
  ] as const) {
    await addTaxRegistration(admin, "broker", id, {
      status: "registered",
      gst_hst_number: n,
      effective_from: "2021-01-01",
      verified_on: d(-90),
      transaction_date_checked: d(-90),
      verification_method: "CRA GST/HST Registry",
    });
  }

  // Fleet: 12 company trucks + 8 brokered trucks (two brokers both have a unit 07, and so do you)
  const yearStart = d(-365);
  const makes = [
    ["Mack", "Granite"],
    ["Kenworth", "T880"],
    ["Western Star", "49X"],
    ["Peterbilt", "567"],
  ] as const;
  const own: Record<string, string> = {};
  for (let i = 1; i <= 12; i++) {
    const unit = String(i).padStart(2, "0");
    const [make, model] = makes[i % 4]!;
    const isOld09 = unit === "09";
    own[unit] = (
      await createTruck(
        admin,
        {
          ownership: "own",
          unit_number: unit === "11" ? "21" : unit,
          in_service_from: yearStart,
          driver_id: drivers[i - 1],
          plate: `DEMO ${100 + i}`,
          make,
          model,
          year: isOld09 ? 2014 : 2019 + (i % 6),
          notes: isOld09 ? "Original unit 09 — retired" : null,
        },
        null,
      )
    ).id;
  }
  const brokered: Record<string, string> = {};
  for (const [broker, unit] of [
    [north, "07"],
    [north, "13"],
    [north, "14"],
    [north, "15"],
    [north, "16"],
    [westHill, "07"],
    [westHill, "17"],
    [westHill, "18"],
  ] as const) {
    brokered[`${broker === north ? "N" : "W"}${unit}`] = (
      await createTruck(
        admin,
        { ownership: "brokered", broker_id: broker, unit_number: unit, in_service_from: yearStart },
        null,
      )
    ).id;
  }

  // Rates (restricted). Customer prices and pay rates are separate, effective-dated agreements.
  const cr = (customer_id: string, unit: string, rate: string, extra: Record<string, unknown> = {}) =>
    addCustomerRate(admin, {
      customer_id,
      unit_id: units[unit],
      rate,
      effective_from: yearStart,
      reason: "Demo agreement",
      ...extra,
    });
  await cr(copperleaf, "h", "125.00");
  await cr(copperleaf, "load", "185.00");
  await cr(bluewater, "h", "128.00");
  await cr(bluewater, "h", "135.00", { job_id: jobHwy, reason: "Highway job premium" });
  await cr(stonebridge, "t", "14.50");
  await cr(stonebridge, "ton", "13.15");
  for (let i = 0; i < 12; i++) {
    await addPayeeRate(admin, {
      payee_type: "driver",
      payee_id: drivers[i],
      basis: "per_unit",
      unit_id: units.h,
      rate: i % 2 ? "38.00" : "40.00",
      effective_from: yearStart,
    });
    await addPayeeRate(admin, {
      payee_type: "driver",
      payee_id: drivers[i],
      basis: "per_unit",
      unit_id: units.t,
      rate: "9.25",
      effective_from: yearStart,
    });
  }
  for (const b of [north, westHill]) {
    await addPayeeRate(admin, {
      payee_type: "broker",
      payee_id: b,
      basis: "per_unit",
      unit_id: units.h,
      rate: b === north ? "105.00" : "102.00",
      effective_from: yearStart,
    });
    await addPayeeRate(admin, {
      payee_type: "broker",
      payee_id: b,
      basis: "per_unit",
      unit_id: units.t,
      rate: "11.50",
      effective_from: yearStart,
    });
  }
  // Victor Alvarez (spare driver) deliberately has no pay rate: shown as unresolved.

  // Truck history scenarios
  const truckRev = async (id: string) =>
    (await db().one<{ revision: number }>(sql`SELECT revision FROM truck WHERE id = ${id}`)).revision;
  // Truck 11 was numbered 21 until it was renumbered 110 days ago.
  await renumberTruck(admin, own["11"]!, {
    unit_number: "11",
    effective_from: d(-110),
    reason: "Fleet renumbering",
    revision: await truckRev(own["11"]!),
  });
  // Original 09 retired 170 days ago; a replacement truck took number 09 the next day.
  const old09Work = d(-175);
  // Truck 02: driver change 11 days ago (Aiden Brooks → Victor Alvarez).
  await addAssignment(admin, own["02"]!, {
    driver_id: spareDriver,
    start_date: d(-11),
    notes: "Aiden moved to the spare truck",
  });
  // Truck 04: mid-day swap 3 days ago (Jenna Clarke until noon, Victor Alvarez after), then Jenna again.
  await addAssignment(admin, own["04"]!, {
    driver_id: spareDriver,
    start_date: d(-3),
    start_time: "12:00",
    end_date: d(-2),
    end_time: "00:00",
    notes: "Afternoon cover",
  });
  await addAssignment(admin, own["04"]!, { driver_id: drivers[3], start_date: d(-2) });
  // Any driver on any company truck for a day: Priya Nair, who has no truck of her own today,
  // covers truck 05 today and tomorrow.
  await setDayDrivers(admin, own["05"]!, {
    driver_id: drivers[1]!,
    from_date: d(0),
    to_date: d(1),
    note: "Covering while the regular driver is off",
  });

  // Workslips
  const entry = (e: Partial<EntryInput> & { truck: string; date: string; customer: string }): EntryInput => ({
    source: "paper_ticket",
    service_date: e.date,
    customer_id: e.customer,
    truck_id: e.truck,
    ...e,
  });
  type Plan = {
    e: EntryInput;
    final: "approved" | "in_review" | "draft" | "needs_correction" | "rejected";
    by?: Ctx;
    reason?: string;
    file?: File;
  };
  const plans: Plan[] = [];
  const hourly = (
    truck: string,
    date: string,
    customer: string,
    jobId: string,
    n: number,
    extra: Partial<EntryInput> = {},
  ) =>
    entry({
      truck,
      date,
      customer,
      job_id: jobId,
      ticket_issuer: "Ridgeline timesheet",
      ticket_number: `R-${4100 + n}`,
      source: "timesheet",
      billing_basis: "hour",
      quantity: extra.quantity ?? "10.0",
      unit_id: units.h,
      start_time: "07:00",
      end_time: "17:30",
      break_minutes: 30,
      material_id: asphalt,
      ...extra,
    });
  const tonnes = (truck: string, date: string, n: number, qty: string, extra: Partial<EntryInput> = {}) =>
    entry({
      truck,
      date,
      customer: stonebridge,
      job_id: jobStock,
      ticket_issuer: "Stonebridge scale house",
      ticket_number: `SB-${48200 + n}`,
      billing_basis: "weight",
      quantity: qty,
      unit_id: units.t,
      material_id: gravelA,
      ...extra,
    });
  const loads = (truck: string, date: string, n: number, qty: string, extra: Partial<EntryInput> = {}) =>
    entry({
      truck,
      date,
      customer: copperleaf,
      job_id: jobMaple,
      ticket_issuer: "Copperleaf site",
      ticket_number: `CL-${900 + n}`,
      billing_basis: "load",
      quantity: qty,
      unit_id: units.load,
      material_id: granularB,
      ...extra,
    });

  // Older history: truck 11 while it was numbered 21; the original truck 09 before retirement.
  plans.push({ e: hourly(own["11"]!, d(-130), bluewater, jobHwy, 1), final: "approved" });
  plans.push({ e: tonnes(own["11"]!, d(-128), 1, "24.10"), final: "approved" });
  plans.push({ e: tonnes(own["09"]!, old09Work, 2, "21.80"), final: "approved" });
  plans.push({ e: loads(own["09"]!, d(-174), 3, "6"), final: "approved" });

  // This month: a spread of approved work across most trucks
  const ownUnits = ["01", "03", "05", "06", "07", "08", "10", "11", "12"];
  let n = 10;
  for (let k = 0; k < ownUnits.length; k++) {
    const t = own[ownUnits[k]!]!;
    plans.push({ e: hourly(t, d(-18 + k), bluewater, jobHwy, n++), final: "approved" });
    plans.push({ e: tonnes(t, d(-16 + k), n++, (20 + k * 0.7).toFixed(2)), final: "approved" });
    if (k % 2 === 0) plans.push({ e: loads(t, d(-9 + k), n++, String(5 + k)), final: "approved" });
  }
  // Truck 02 before and after the driver change
  plans.push({
    e: hourly(own["02"]!, d(-14), copperleaf, jobMaple, n++, { material_id: granularB }),
    final: "approved",
  });
  plans.push({
    e: hourly(own["02"]!, d(-6), copperleaf, jobMaple, n++, { material_id: granularB }),
    final: "approved",
  });
  // Truck 04 on the swap day: morning (Jenna) and afternoon (Victor, no pay rate yet)
  plans.push({
    e: hourly(own["04"]!, d(-3), bluewater, jobHwy, n++, {
      start_time: "06:30",
      end_time: "11:45",
      break_minutes: 15,
      quantity: "5.0",
    }),
    final: "approved",
  });
  plans.push({
    e: hourly(own["04"]!, d(-3), bluewater, jobHwy, n++, {
      start_time: "12:15",
      end_time: "17:15",
      break_minutes: 0,
      quantity: "5.0",
    }),
    final: "approved",
  });
  // Brokered work this month
  const brokeredKeys = ["N07", "N14", "N15", "W07", "W17"];
  for (let k = 0; k < brokeredKeys.length; k++) {
    plans.push({
      e: tonnes(brokered[brokeredKeys[k]!]!, d(-15 + k * 2), n++, (22 + k).toFixed(1)),
      final: "approved",
    });
  }
  plans.push({ e: hourly(brokered.N16!, d(-8), bluewater, jobHwy, n++), final: "approved" });
  // Weight written in short tons (never converted by guesswork)
  plans.push({
    e: tonnes(own["06"]!, d(-5), n++, "26.50", { unit_id: units.ton, notes: "Scale printed short tons" }),
    final: "approved",
  });

  // The duplicate pair: approved scale ticket SB-48311 and a second entry of the same paper.
  plans.push({
    e: tonnes(own["08"]!, d(-4), 111, "23.40"),
    final: "approved",
    file: demoPdf(["DEMO SCALE TICKET", "Ticket SB-48311", "Truck 08 - Granular A", "Net 23.40 t"]),
  });
  plans.push({
    e: tonnes(own["08"]!, d(-4), 111, "23.40", { notes: "Entered from the driver's copy" }),
    final: "in_review",
    by: clerk,
  });

  // Waiting for review — approve these yourself:
  // 1) Drivered: truck 05, timed hourly ticket
  plans.push({
    e: hourly(own["05"]!, d(-1), copperleaf, jobMaple, 501, {
      material_id: granularB,
      start_time: "07:00",
      end_time: "17:00",
      break_minutes: 30,
      quantity: "9.5",
      notes: "Waiting time at the pit 30 min",
    }),
    final: "in_review",
    by: clerk,
    file: demoPdf(["DEMO TIMESHEET", "Ticket R-4601", "Truck 05 - 07:00 to 17:00", "Break 30 min - 9.5 h"]),
  });
  // 2) Brokered: North Broker unit 13, a driver's name is written on the paper (reference only)
  plans.push({
    e: tonnes(brokered.N13!, d(-1), 502, "22.50", { paper_driver_name: "J. Morrison" }),
    final: "in_review",
    by: clerk,
  });
  // Needs a decision: truck 04 on the swap day with no start time (two shifts that day)
  plans.push({
    e: loads(own["04"]!, d(-3), 503, "4", { start_time: null, end_time: null, break_minutes: null }),
    final: "in_review",
    by: clerk,
  });
  // Incomplete: quantity missing
  plans.push({ e: tonnes(brokered.W18!, d(-2), 504, "", { quantity: null }), final: "in_review", by: clerk });
  // Hours mismatch flagged: 9.0 written, 8.5 elapsed after breaks
  plans.push({
    e: hourly(own["10"]!, d(-2), bluewater, jobHwy, 505, {
      start_time: "07:00",
      end_time: "16:00",
      break_minutes: 30,
      quantity: "9.0",
    }),
    final: "in_review",
    by: clerk,
  });
  // Needs correction, drafts and a rejection
  plans.push({
    e: hourly(own["12"]!, d(-4), copperleaf, jobMaple, 506, {
      quantity: "9.5",
      start_time: null,
      end_time: null,
      break_minutes: null,
    }),
    final: "needs_correction",
    reason: "The timesheet shows 8.5 h, not 9.5 h. Please check and resubmit.",
  });
  plans.push({ e: loads(own["03"]!, d(0), 507, "3"), final: "draft", by: clerk });
  plans.push({
    e: entry({
      truck: brokered.W17!,
      date: d(0),
      customer: stonebridge,
      ticket_issuer: "Stonebridge scale house",
    }),
    final: "draft",
    by: clerk,
  });
  plans.push({
    e: hourly(own["07"]!, d(-7), stonebridge, jobStock, 508),
    final: "rejected",
    reason: "Entered under the wrong customer and job; re-entered on the correct ticket.",
  });

  for (const p of plans) {
    const author = p.by ?? (p.final === "approved" ? clerk : clerk);
    const ws = await createWorkslip(
      author,
      { ...p.e, intent: p.final === "draft" ? "save" : "submit" },
      { file: p.file ?? null },
    );
    if (p.final === "approved") {
      let revision = (await getWorkslip(reviewer, ws.id)).revision;
      // Planned same-day work on one truck (e.g. two shifts) is kept as separate tickets, with a reason.
      for (const dup of await findDuplicates(db(), reviewer, ws.id)) {
        if (dup.decision === "distinct") continue;
        await decideDuplicate(reviewer, ws.id, {
          other_workslip_id: dup.id,
          decision: "distinct",
          reason: "Separate shift on the same day (different times on the timesheet).",
          revision,
        });
        revision++;
      }
      await approveWorkslip(reviewer, ws.id, { revision });
    } else if (p.final === "needs_correction") {
      const cur = await getWorkslip(reviewer, ws.id);
      await changeWorkslipStatus(reviewer, ws.id, {
        action: "request_correction",
        reason: p.reason,
        revision: cur.revision,
      });
    } else if (p.final === "rejected") {
      const cur = await getWorkslip(reviewer, ws.id);
      await changeWorkslipStatus(reviewer, ws.id, {
        action: "reject",
        reason: p.reason,
        revision: cur.revision,
      });
    }
  }

  // One duplicate decision already made (for the duplicate decisions report)
  const extra = await createWorkslip(clerk, {
    ...tonnes(own["01"]!, d(-12), 601, "19.90"),
    intent: "submit",
  });
  const twin = await createWorkslip(clerk, { ...tonnes(own["01"]!, d(-12), 602, "21.30"), intent: "submit" });
  const twinWs = await getWorkslip(reviewer, twin.id);
  await decideDuplicate(reviewer, twin.id, {
    other_workslip_id: extra.id,
    decision: "distinct",
    reason: "Two separate scale tickets, same truck and day (second load).",
    revision: twinWs.revision,
  });
  for (const id of [extra.id, twin.id]) {
    const cur = await getWorkslip(reviewer, id);
    if (cur.status === "in_review") {
      try {
        await approveWorkslip(reviewer, id, { revision: cur.revision });
      } catch {
        // the first ticket also needs its own decision; leave it for the reviewer
      }
    }
  }

  // Retire the original truck 09 and bring in the replacement with the same number.
  await archiveTruck(admin, own["09"]!, {
    last_day: d(-171),
    reason: "Sold — replaced by new unit 09",
    revision: await truckRev(own["09"]!),
  });
  await createTruck(
    admin,
    {
      ownership: "own",
      unit_number: "09",
      in_service_from: d(-170),
      driver_id: drivers[8],
      plate: "DEMO 209",
      make: "Western Star",
      model: "49X",
      year: 2024,
      notes: "Replacement for the retired unit 09",
    },
    null,
  );

  // Invoicing: one issued invoice (company trucks and a broker truck together) with a delivery
  // record, and one open draft. The rest of the approved work is left to invoice yourself.
  const recent = async (customer: string, from: string) =>
    (await listApprovedUnbilled(admin, customer))
      .filter((t) => t.service_date >= from)
      .map((t) => t.workslip_id);
  const issued = await createInvoiceDraft(admin, { customer_id: bluewater });
  await addTicketsToDraft(admin, issued.id, { workslip_ids: await recent(bluewater, d(-10)), revision: 1 });
  await updateDraftDetails(admin, issued.id, { customer_reference: "PO 7731-HWY11", revision: 2 });
  const { number } = await issueInvoice(admin, issued.id, { revision: 3 });
  await recordDelivery(admin, {
    invoice_id: issued.id,
    delivered_on: today,
    method: "email",
    recipient: "ap@bluewater.demo.test",
    note: `Sent ${number} as a PDF attachment`,
  });
  // Receipts: Bluewater pays part of it by EFT. Some tickets are paid in full, one is part-paid,
  // and $25.00 is left unapplied, waiting for a decision.
  const lines = (await openTickets(admin, bluewater)).filter((t) => t.invoice_id === issued.id);
  if (lines.length > 0) {
    const full = lines.slice(0, Math.max(1, Math.ceil(lines.length / 2) - 1));
    const part = lines[full.length];
    const allocations = [
      ...full.map((t) => ({ line_id: t.line_id, amount: centsToInput(t.open) })),
      ...(part ? [{ line_id: part.line_id, amount: centsToInput(Math.floor(part.open / 2)) }] : []),
    ];
    const total = full.reduce((sum, t) => sum + t.open, 0) + (part ? Math.floor(part.open / 2) : 0) + 2500;
    const eft = (await listPaymentMethods(admin)).find((m) => m.name === "EFT")!;
    await postReceipt(
      admin,
      {
        customer_id: bluewater,
        received_on: today,
        payment_method_id: eft.id,
        reference: "EFT 0098817",
        amount: centsToInput(total),
        note: `Remittance lists ${number}; the extra $25.00 is not explained.`,
        allocations: JSON.stringify(allocations),
      },
      null,
    );
  }
  // Older work, invoiced and paid in full by cheque: its tickets become fully paid, so they go on
  // draft driver and broker bills (or are held where a rate or GST/HST status is missing).
  const cheque = (await listPaymentMethods(admin)).find((m) => m.name === "Cheque")!;
  for (const [customer, before, ref] of [
    [bluewater, d(-10), "CHQ 004512"],
    [stonebridge, d(-7), "CHQ 118803"],
  ] as const) {
    const older = (await listApprovedUnbilled(admin, customer))
      .filter((t) => t.service_date < before)
      .map((t) => t.workslip_id);
    if (older.length === 0) continue;
    const inv = await createInvoiceDraft(admin, { customer_id: customer });
    await addTicketsToDraft(admin, inv.id, { workslip_ids: older, revision: 1 });
    await issueInvoice(admin, inv.id, { revision: 2 });
    const open = (await openTickets(admin, customer)).filter((t) => t.invoice_id === inv.id);
    await postReceipt(
      admin,
      {
        customer_id: customer,
        received_on: today,
        payment_method_id: cheque.id,
        reference: ref,
        amount: centsToInput(open.reduce((sum, t) => sum + t.open, 0)),
        allocations: JSON.stringify(open.map((t) => ({ line_id: t.line_id, amount: centsToInput(t.open) }))),
      },
      null,
    );
  }
  await demoBills(admin, today);
  const draft = await createInvoiceDraft(admin, { customer_id: stonebridge });
  await addTicketsToDraft(admin, draft.id, { workslip_ids: await recent(stonebridge, d(-7)), revision: 1 });

  return companyId;
}

/**
 * Driver and broker bills: the tickets Bluewater paid in full are already on draft bills. Approve
 * and pay the first driver bill so the whole cycle shows, and record the broker's own invoice for
 * its tickets so the GST/HST input tax credit review has something to decide. The rest stay drafts.
 */
async function demoBills(admin: Ctx, today: string) {
  const drafts = await listBills(admin, { status: ["draft"] });
  const eft = (await listPaymentMethods(admin)).find((m) => m.name === "EFT")!;
  const driverDraft = drafts.find((b) => b.payee_type === "driver" && b.lines > 0);
  if (driverDraft) {
    const bill = await getBill(admin, driverDraft.id);
    await approveBill(admin, bill.id, { revision: bill.revision }, null);
    const approved = await getBill(admin, bill.id);
    await recordSettlement(
      admin,
      bill.id,
      {
        settled_on: today,
        payment_method_id: eft.id,
        reference: "EFT-OUT 5501",
        amount: centsToInput(approved.frozen!.gross),
        note: "Paid by online banking",
      },
      null,
    );
  }
  const brokerDraft = drafts.find((b) => b.payee_type === "broker");
  if (brokerDraft) {
    const bill = await getBill(admin, brokerDraft.id);
    const lines = bill.lines.filter((l) => l.status === "active");
    const [registration] = await listTaxRegistrations(admin, "broker", brokerDraft.payee_id);
    await recordSupplierDocument(
      admin,
      {
        payee_type: "broker",
        payee_id: brokerDraft.payee_id,
        kind: "invoice",
        number: "DEMO-INV-4471",
        document_date: today,
        received_on: today,
        net: centsToInput(bill.totals.net),
        tax: centsToInput(bill.totals.tax),
        total: centsToInput(bill.totals.gross),
        shown_supplier_name: brokerDraft.payee_name,
        shown_registration: registration?.gst_hst_number ?? null,
        shows_tax: "on",
        shows_buyer: "on",
        shows_description: "on",
        shows_terms: "on",
        business_use_pct: "100",
        lines: JSON.stringify(
          lines.map((l) => ({
            workslip_id: l.workslip_id,
            net: centsToInput(l.net),
            tax: centsToInput(l.tax),
          })),
        ),
      },
      demoPdf([`${brokerDraft.payee_name} - synthetic demo invoice`, "DEMO-INV-4471"]),
      null,
    );
  }
}

export async function ensureDemo(): Promise<{ created: boolean; companyId: string }> {
  const existing = await demoCompanyId();
  if (existing) return { created: false, companyId: existing };
  return { created: true, companyId: await createDemoCompany() };
}

export async function resetDemo(): Promise<string> {
  await deleteDemoCompany();
  await ensureDemoUsers(true);
  return createDemoCompany();
}

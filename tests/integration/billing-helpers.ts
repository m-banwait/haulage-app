import { expect } from "vitest";
import { addTicketsToDraft, createInvoiceDraft, issueInvoice, updateDraftDetails } from "@/domain/invoices";
import { addCustomerRate } from "@/domain/rates";
import { addFrequency, generatePeriods, getTaxProfile, updateTaxProfile } from "@/domain/tax";
import { approveWorkslip } from "@/domain/workslips";
import { addDays, todayIn } from "@/lib/dates";
import type { Ctx } from "@/server/context";
import { AppError } from "@/server/errors";
import { db, fleet, newCompany, newUser, sql, submitted, ticket, type Fleet } from "./helpers";

export const today = todayIn("America/Toronto");
export const year = Number(today.slice(0, 4));
export const ago = (days: number) => addDays(today, -days);

/** A company ready to invoice: GST/HST registered (regular method), open periods, $100/t for 10 t tickets. */
export async function billingCompany() {
  const admin = await newUser("Biller");
  const { ctx, companyId } = await newCompany(admin);
  const f = await fleet(ctx, `${year - 1}-01-01`);
  const p = await getTaxProfile(ctx);
  await updateTaxProfile(ctx, {
    gst_hst_account: "123456789RT0001",
    registration_effective_from: `${year - 1}-01-01`,
    method: "regular",
    method_confirmed_on: `${year - 1}-01-15`,
    filer_type: "corporation",
    fiscal_year_end_month: "12",
    fiscal_year_end_day: "31",
    revision: p.revision,
  });
  await addFrequency(ctx, { frequency: "monthly", effective_from: `${year - 1}-01-01`, confirmed: "on" });
  await generatePeriods(ctx, { fiscal_year: String(year - 1) });
  await generatePeriods(ctx, { fiscal_year: String(year) });
  await addCustomerRate(ctx, {
    customer_id: f.customer,
    unit_id: f.tonnes,
    rate: "100",
    effective_from: `${year - 1}-01-01`,
  });
  return { ctx, companyId, admin, f };
}

export async function approved(ctx: Ctx, f: Fleet, truckId: string, date: string, extra = {}) {
  const ws = await submitted(ctx, ticket(f, truckId, date, extra));
  await approveWorkslip(ctx, ws.id, { revision: ws.revision });
  return ws.id;
}

export async function draftWith(ctx: Ctx, customerId: string, workslipIds: string[]) {
  const { id } = await createInvoiceDraft(ctx, { customer_id: customerId });
  await addTicketsToDraft(ctx, id, { workslip_ids: workslipIds, revision: 1 });
  return id;
}

export async function revisionOf(id: string) {
  return (await db().one<{ revision: number }>(sql`SELECT revision FROM invoice WHERE id = ${id}`)).revision;
}

/** Issues an invoice for these tickets (optionally back-dated) and returns its id and line per ticket. */
export async function issued(
  ctx: Ctx,
  customerId: string,
  workslipIds: string[],
  opts: { invoiceDate?: string } = {},
) {
  const id = await draftWith(ctx, customerId, workslipIds);
  if (opts.invoiceDate) {
    await updateDraftDetails(ctx, id, { invoice_date: opts.invoiceDate, revision: await revisionOf(id) });
  }
  const { number } = await issueInvoice(ctx, id, { revision: await revisionOf(id) });
  const lines = await db().many<{ id: string; workslip_id: string }>(sql`
    SELECT id, workslip_id FROM invoice_line WHERE invoice_id = ${id} AND status = 'issued'`);
  const line = (ws: string) => lines.find((l) => l.workslip_id === ws)!.id;
  return { id, number, line };
}

export async function expectFieldError(p: Promise<unknown>, field: string, pattern: RegExp) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).fieldErrors?.[field]).toMatch(pattern);
}

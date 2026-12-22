/**
 * End-to-end fixtures (test database only). The section 9 receipt example: a synthetic customer
 * with two issued invoices whose tickets total $565 (A), $452 brokered (B), $339 (C) and $226 (D),
 * all including 13% HST. Ticket numbers PAGE3-A … PAGE3-D let the browser tests find each row.
 */
import { addDays, todayIn } from "../src/lib/dates";
import { db, sql } from "../src/lib/db";
import { ctxFor } from "../src/domain/ctx";
import { createCustomer } from "../src/domain/directory";
import { addTicketsToDraft, createInvoiceDraft, issueInvoice } from "../src/domain/invoices";
import { addCustomerRate } from "../src/domain/rates";
import { approveWorkslip, createWorkslip, getWorkslip } from "../src/domain/workslips";
import { DEMO_USERS } from "../src/demo/seed";

export const RECEIPT_FIXTURE_CUSTOMER = "Lakeshore Test Aggregates";

export async function loadReceiptFixture(companyId: string) {
  const admin = await db().one<{ id: string }>(
    sql`SELECT id FROM auth_user WHERE email = ${DEMO_USERS[0].email}`,
  );
  const ctx = await ctxFor(db(), admin.id, companyId);
  const today = todayIn(ctx.timezone);
  const tonnes = await db().one<{ id: string }>(sql`
    SELECT id FROM unit_of_measure WHERE company_id = ${companyId} AND code = 't'`);
  // Trucks with work in the last days, so their driver or broker is assigned on these dates.
  const truck = async (type: "drivered" | "brokered") =>
    (
      await db().one<{ truck_id: string }>(sql`
        SELECT truck_id FROM workslip_approval
        WHERE company_id = ${companyId} AND assignment_type = ${type} AND superseded_at IS NULL
          AND service_date >= ${addDays(today, -10)}::date
        ORDER BY service_date DESC LIMIT 1`)
    ).truck_id;
  const own = await truck("drivered");
  const broker = await truck("brokered");
  const customer = (await createCustomer(ctx, { name: RECEIPT_FIXTURE_CUSTOMER })).id;
  await addCustomerRate(ctx, {
    customer_id: customer,
    unit_id: tonnes.id,
    rate: "50",
    effective_from: addDays(today, -60),
  });

  const ticket = async (letter: string, truckId: string, daysAgo: number, tonnesHauled: string) => {
    const ws = await createWorkslip(ctx, {
      source: "paper_ticket",
      ticket_issuer: "Lakeshore Scale",
      ticket_number: `PAGE3-${letter}`,
      service_date: addDays(today, -daysAgo),
      customer_id: customer,
      truck_id: truckId,
      billing_basis: "weight",
      quantity: tonnesHauled,
      unit_id: tonnes.id,
      intent: "submit",
    });
    const w = await getWorkslip(ctx, ws.id);
    await approveWorkslip(ctx, w.id, { revision: w.revision });
    return w.id;
  };
  const a = await ticket("A", own, 4, "10"); // $500 + HST = $565
  const b = await ticket("B", broker, 4, "8"); // $400 + HST = $452
  const c = await ticket("C", own, 3, "6"); // $300 + HST = $339
  const d = await ticket("D", own, 2, "4"); // $200 + HST = $226

  const invoice = async (ids: string[]) => {
    const { id } = await createInvoiceDraft(ctx, { customer_id: customer });
    await addTicketsToDraft(ctx, id, { workslip_ids: ids, revision: 1 });
    const rev = await db().one<{ revision: number }>(sql`SELECT revision FROM invoice WHERE id = ${id}`);
    await issueInvoice(ctx, id, { revision: rev.revision });
  };
  await invoice([a, b]);
  await invoice([c, d]);
}

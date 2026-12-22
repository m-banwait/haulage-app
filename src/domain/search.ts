import { db, sql, type Db } from "@/lib/db";
import { formatCents } from "@/lib/money";
import { can, type Ctx } from "@/server/context";
import { likePattern } from "./common";
import { BILL_STATUS_LABEL, canSeeBills } from "./payables";

/**
 * Search across tickets, trucks (current or previous unit numbers), invoices, receipts, driver and
 * broker bills, supplier invoices, customers and payees in the active company.
 */
export interface SearchResult {
  type:
    | "Workslips"
    | "Trucks"
    | "Invoices"
    | "Receipts"
    | "Bills"
    | "Supplier invoices"
    | "Customers"
    | "Drivers"
    | "Brokers";
  id: string;
  title: string;
  detail: string;
  href: string;
}

export async function search(ctx: Ctx, q: string, tx: Db = db()): Promise<SearchResult[]> {
  const term = q.trim();
  const pattern = likePattern(term);
  if (!pattern || term.length < 1) return [];
  const bills = canSeeBills(ctx);
  const [workslips, trucks, customers, drivers, brokers, invoices, receipts, payBills, supplierDocs] =
    await Promise.all([
      tx.many<{
        id: string;
        number: string;
        ticket_number: string | null;
        service_date: string | null;
        unit_number: string | null;
        customer: string | null;
      }>(sql`
      SELECT w.id, w.number, r.ticket_number, r.service_date, r.unit_number, c.name AS customer
      FROM workslip w JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
      LEFT JOIN customer c ON c.id = r.customer_id
      WHERE w.company_id = ${ctx.companyId} AND (w.number ILIKE ${pattern} OR r.ticket_number ILIKE ${pattern})
      ORDER BY r.service_date DESC NULLS LAST LIMIT 6`),
      tx.many<{ id: string; unit_number: string; matched: string; fleet: string; status: string }>(sql`
      SELECT DISTINCT ON (t.id) t.id,
        (SELECT n2.unit_number FROM truck_unit_number n2 WHERE n2.truck_id = t.id ORDER BY n2.valid_to IS NULL DESC, n2.valid_from DESC LIMIT 1) AS unit_number,
        n.unit_number AS matched, coalesce(b.display_name, 'My trucks') AS fleet, t.status
      FROM truck t JOIN truck_unit_number n ON n.truck_id = t.id LEFT JOIN broker b ON b.id = t.broker_id
      WHERE t.company_id = ${ctx.companyId}
        AND (n.unit_key = normalize_unit_key(${term}) OR n.unit_number ILIKE ${pattern} OR t.plate ILIKE ${pattern})
      ORDER BY t.id, (n.unit_key = normalize_unit_key(${term})) DESC LIMIT 6`),
      tx.many<{ id: string; name: string; city: string | null }>(sql`
      SELECT id, name, city FROM customer WHERE company_id = ${ctx.companyId} AND (name ILIKE ${pattern} OR legal_name ILIKE ${pattern})
      ORDER BY name LIMIT 5`),
      tx.many<{ id: string; name: string; status: string }>(sql`
      SELECT id, display_name AS name, status FROM driver WHERE company_id = ${ctx.companyId}
        AND (display_name ILIKE ${pattern} OR legal_name ILIKE ${pattern}) ORDER BY display_name LIMIT 5`),
      tx.many<{ id: string; name: string; status: string }>(sql`
      SELECT id, display_name AS name, status FROM broker WHERE company_id = ${ctx.companyId}
        AND (display_name ILIKE ${pattern} OR legal_name ILIKE ${pattern}) ORDER BY display_name LIMIT 5`),
      can(ctx, "invoice.manage")
        ? tx.many<{ id: string; number: string; invoice_date: string; customer: string; status: string }>(sql`
          SELECT i.id, i.number, i.invoice_date, c.name AS customer, i.status
          FROM invoice i JOIN customer c ON c.id = i.customer_id
          WHERE i.company_id = ${ctx.companyId} AND i.number IS NOT NULL
            AND (i.number ILIKE ${pattern} OR i.customer_reference ILIKE ${pattern}
                 OR EXISTS (SELECT 1 FROM credit_note cn WHERE cn.invoice_id = i.id AND cn.number ILIKE ${pattern}))
          ORDER BY i.invoice_date DESC, i.number DESC LIMIT 5`)
        : Promise.resolve([]),
      can(ctx, "receipt.post") || can(ctx, "receipt.reverse")
        ? tx.many<{
            id: string;
            number: string;
            received_on: string;
            customer: string;
            amount: string;
            reference: string | null;
            status: string;
          }>(sql`
          SELECT r.id, r.number, r.received_on, c.name AS customer, r.amount_cents::text AS amount, r.reference, r.status
          FROM receipt r JOIN customer c ON c.id = r.customer_id
          WHERE r.company_id = ${ctx.companyId} AND (r.number ILIKE ${pattern} OR r.reference ILIKE ${pattern})
          ORDER BY r.received_on DESC, r.number DESC LIMIT 5`)
        : Promise.resolve([]),
      bills
        ? tx.many<{
            id: string;
            number: string | null;
            payee_type: "driver" | "broker";
            payee_name: string;
            status: keyof typeof BILL_STATUS_LABEL;
            period_start: string;
            gross: string;
          }>(sql`
          SELECT b.id, b.number, b.payee_type, coalesce(d.display_name, k.display_name) AS payee_name, b.status,
                 b.period_start::text AS period_start,
                 coalesce(b.approved_gross_cents, (SELECT sum(l.gross_cents) FROM bill_line l
                   WHERE l.bill_id = b.id AND l.status = 'active'), 0)::text AS gross
          FROM bill b LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
          WHERE b.company_id = ${ctx.companyId} AND b.status <> 'closed' AND b.number ILIKE ${pattern}
          ORDER BY b.created_at DESC LIMIT 5`)
        : Promise.resolve([]),
      bills
        ? tx.many<{
            id: string;
            number: string;
            document_date: string;
            payee_name: string;
            total: string;
            status: string;
          }>(sql`
          SELECT s.id, s.number, s.document_date::text AS document_date,
                 coalesce(d.display_name, k.display_name) AS payee_name, s.total_cents::text AS total, s.status
          FROM supplier_document s LEFT JOIN driver d ON d.id = s.driver_id LEFT JOIN broker k ON k.id = s.broker_id
          WHERE s.company_id = ${ctx.companyId} AND s.number ILIKE ${pattern}
          ORDER BY s.document_date DESC LIMIT 5`)
        : Promise.resolve([]),
    ]);
  return [
    ...workslips.map((w) => ({
      type: "Workslips" as const,
      id: w.id,
      title: w.number,
      detail: [
        w.service_date,
        w.ticket_number ? `Ticket ${w.ticket_number}` : null,
        w.unit_number ? `Truck ${w.unit_number}` : null,
        w.customer,
      ]
        .filter(Boolean)
        .join(" · "),
      href: `/workslips/${w.id}`,
    })),
    ...trucks.map((t) => ({
      type: "Trucks" as const,
      id: t.id,
      title: `Truck ${t.unit_number}`,
      detail: [
        t.fleet,
        t.matched !== t.unit_number ? `previously ${t.matched}` : null,
        t.status === "archived" ? "Archived" : null,
      ]
        .filter(Boolean)
        .join(" · "),
      href: `/fleet/${t.id}`,
    })),
    ...invoices.map((i) => ({
      type: "Invoices" as const,
      id: i.id,
      title: i.number,
      detail: [i.invoice_date, i.customer, i.status === "credited" ? "Credited" : null]
        .filter(Boolean)
        .join(" · "),
      href: `/invoices/${i.id}`,
    })),
    ...receipts.map((r) => ({
      type: "Receipts" as const,
      id: r.id,
      title: r.number,
      detail: [
        r.received_on,
        r.customer,
        formatCents(Number(r.amount)),
        r.reference ? `Ref. ${r.reference}` : null,
        r.status === "reversed" ? "Reversed" : null,
      ]
        .filter(Boolean)
        .join(" · "),
      href: `/receipts/${r.id}`,
    })),
    ...payBills.map((b) => ({
      type: "Bills" as const,
      id: b.id,
      title: b.number ?? "Draft bill",
      detail: [
        b.payee_type === "driver" ? "Driver" : "Broker",
        b.payee_name,
        formatCents(Number(b.gross)),
        BILL_STATUS_LABEL[b.status],
      ].join(" · "),
      href: `/bills/${b.id}`,
    })),
    ...supplierDocs.map((d) => ({
      type: "Supplier invoices" as const,
      id: d.id,
      title: d.number,
      detail: [
        d.document_date,
        d.payee_name,
        formatCents(Number(d.total)),
        d.status === "withdrawn" ? "Withdrawn" : null,
      ]
        .filter(Boolean)
        .join(" · "),
      href: `/bills/supplier-invoices/${d.id}`,
    })),
    ...customers.map((c) => ({
      type: "Customers" as const,
      id: c.id,
      title: c.name,
      detail: c.city ?? "Customer",
      href: `/customers/${c.id}`,
    })),
    ...drivers.map((d) => ({
      type: "Drivers" as const,
      id: d.id,
      title: d.name,
      detail: d.status === "archived" ? "Driver · Archived" : "Driver",
      href: `/drivers/${d.id}`,
    })),
    ...brokers.map((b) => ({
      type: "Brokers" as const,
      id: b.id,
      title: b.name,
      detail: b.status === "archived" ? "Broker · Archived" : "Broker",
      href: `/brokers/${b.id}`,
    })),
  ];
}

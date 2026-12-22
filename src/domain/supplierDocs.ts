import { z } from "zod";
import { compareDates, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { claimDeadline, evaluateItc, evidenceTier, type EvidenceTier } from "@/lib/itcEvidence";
import { centsOf, parseMoneyInput, proportionOf } from "@/lib/money";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { conflict, forbidden, notFound, validation, type FieldErrors } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareUpload, writeStoredFile } from "@/server/storage";
import {
  checkbox,
  enumField,
  optText,
  parseInput,
  reqDate,
  reqText,
  reqUuid,
  revisionField,
} from "@/server/validation";
import { isUuid } from "./common";
import { canSeeBills, expectedPay, registrationOn, type PayeeKind, type PurchaseTaxRule } from "./payables";

/**
 * T04, T05, B05: invoices, credit notes and debit notes from drivers and brokers. Recorded when
 * they arrive, independent of customer payment and of the proposed bill. Each links to the tickets
 * it covers; one ticket is booked on one supplier invoice only. The input tax credit (ITC) is
 * decided by a tax reviewer from the document's own evidence, never from a proposed bill.
 */

export type SupplierDocKind = "invoice" | "credit_note" | "debit_note";
export type ItcState = "none" | "deferred" | "ready" | "claimed" | "rejected";

export const DOC_KIND_LABEL: Record<SupplierDocKind, string> = {
  invoice: "Invoice",
  credit_note: "Credit note",
  debit_note: "Debit note",
};

export const ITC_LABEL: Record<ItcState, string> = {
  none: "No tax charged",
  deferred: "Deferred: evidence missing",
  ready: "Ready to claim",
  claimed: "Claimed",
  rejected: "Not claimable",
};

// ---------------------------------------------------------------------------------- Helpers

interface DocLineInput {
  workslip_id: string;
  net: number;
  tax: number;
}

function parseLines(raw: unknown): { list: DocLineInput[]; errors: FieldErrors } {
  const errors: FieldErrors = {};
  let parsed: unknown = [];
  if (typeof raw === "string" && raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { list: [], errors: { lines: "The ticket list could not be read. Reload the page." } };
    }
  } else if (Array.isArray(raw)) parsed = raw;
  if (!Array.isArray(parsed)) return { list: [], errors: { lines: "The ticket list could not be read." } };
  const list: DocLineInput[] = [];
  for (const item of parsed as Array<Record<string, unknown>>) {
    const id = item?.workslip_id;
    if (!isUuid(id)) {
      errors.lines = "A ticket in the list is not valid. Reload the page.";
      continue;
    }
    const net = parseMoneyInput(item.net);
    const tax = parseMoneyInput(item.tax ?? "0");
    if (net === null && (tax === null || tax === 0)) continue;
    if (net === "invalid" || tax === "invalid" || (net ?? 0) < 0 || (tax ?? 0) < 0) {
      errors[`net:${id}`] = "Enter amounts such as 350.00.";
      continue;
    }
    if (list.some((l) => l.workslip_id === id)) {
      errors.lines = "A ticket appears twice.";
      continue;
    }
    list.push({ workslip_id: id, net: net ?? 0, tax: tax ?? 0 });
  }
  return { list, errors };
}

const money = (label: string, field: string, raw: unknown, allowZero = true): number => {
  const v = parseMoneyInput(raw);
  if (v === "invalid" || v === null || v < 0 || (!allowZero && v === 0)) {
    throw validation(`Enter the ${label}, such as 350.00.`, { [field]: `Enter the ${label}.` });
  }
  return v;
};

async function periodFor(tx: Db, companyId: string, date: string) {
  return tx.maybeOne<{
    id: string;
    status: "open" | "locked";
    filing_due_date: string;
    start_date: string;
    end_date: string;
  }>(sql`
    SELECT id, status, filing_due_date, start_date, end_date FROM tax_reporting_period
    WHERE company_id = ${companyId} AND ${date}::date BETWEEN start_date AND end_date`);
}

async function payeeRule(tx: Db, companyId: string, type: PayeeKind, id: string) {
  const row = await tx.maybeOne<{
    display_name: string;
    legal_name: string;
    purchase_tax_rule: PurchaseTaxRule;
  }>(sql`
    SELECT display_name, legal_name, purchase_tax_rule FROM ${sql.raw(type)} WHERE company_id = ${companyId} AND id = ${id}`);
  if (!row) throw validation("Choose the driver or broker.", { payee_id: "Choose the driver or broker." });
  return row;
}

interface DocRow {
  id: string;
  payee_type: PayeeKind;
  payee_key: string;
  kind: SupplierDocKind;
  original_id: string | null;
  number: string;
  document_date: string;
  received_on: string;
  net_cents: string;
  tax_cents: string;
  total_cents: string;
  shown_supplier_name: string | null;
  shown_registration: string | null;
  shows_tax: boolean;
  shows_buyer: boolean;
  shows_description: boolean;
  shows_terms: boolean;
  business_use_pct: string;
  status: "recorded" | "withdrawn";
  itc_status: ItcState;
  itc_eligible_cents: string;
  itc_missing: string[];
  itc_deadline: string | null;
  itc_period_id: string | null;
  revision: number;
}

async function lockDoc(tx: Db, ctx: Ctx, id: string): Promise<DocRow> {
  if (!isUuid(id)) throw notFound("Supplier document");
  const row = await tx.maybeOne<DocRow>(sql`
    SELECT * FROM supplier_document WHERE id = ${id} AND company_id = ${ctx.companyId} FOR UPDATE`);
  if (!row) throw notFound("Supplier document");
  return row;
}

async function creditedTax(tx: Db, originalId: string): Promise<{ net: number; tax: number }> {
  const r = await tx.one<{ net: string; tax: string }>(sql`
    SELECT coalesce(sum(net_cents), 0)::text AS net, coalesce(sum(tax_cents), 0)::text AS tax FROM supplier_document
    WHERE original_id = ${originalId} AND kind = 'credit_note' AND status = 'recorded'`);
  return { net: centsOf(r.net), tax: centsOf(r.tax) };
}

/** Re-evaluates the evidence of an unclaimed invoice or debit note and stores the result. */
async function reevaluate(tx: Db, ctx: Ctx, d: DocRow) {
  if (d.kind === "credit_note" || d.itc_status === "claimed" || d.itc_status === "rejected") return;
  const payee = await payeeRule(tx, ctx.companyId, d.payee_type, d.payee_key);
  const reg = await registrationOn(tx, ctx.companyId, d.payee_key, d.document_date);
  const credited = d.kind === "invoice" ? (await creditedTax(tx, d.id)).tax : 0;
  const r = evaluateItc({
    totalCents: centsOf(d.total_cents),
    taxCents: centsOf(d.tax_cents),
    creditedTaxCents: credited,
    documentDate: d.document_date,
    shownSupplierName: d.shown_supplier_name,
    shownRegistration: d.shown_registration,
    showsTax: d.shows_tax,
    showsBuyer: d.shows_buyer,
    showsDescription: d.shows_description,
    showsTerms: d.shows_terms,
    businessUsePct: d.business_use_pct,
    payeeStatus: reg?.status ?? null,
    registrationOnFile: reg?.gst_hst_number ?? null,
    rule: payee.purchase_tax_rule,
  });
  await tx.exec(sql`
    UPDATE supplier_document SET itc_status = ${r.status}, itc_eligible_cents = ${r.eligibleCents},
      itc_missing = ${r.missing}::text[]
    WHERE id = ${d.id}`);
}

// ---------------------------------------------------------------------------------- Record

const docSchema = z.object({
  payee_type: enumField(["driver", "broker"] as const, "Choose driver or broker."),
  payee_id: reqUuid("Choose the driver or broker."),
  kind: enumField(["invoice", "credit_note", "debit_note"] as const, "Choose the kind of document."),
  original_id: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.uuid().nullable()),
  number: reqText("Enter the number printed on the document.", 60),
  document_date: reqDate("Enter the date on the document."),
  received_on: reqDate("Enter the date you received it."),
  shown_supplier_name: optText(200),
  shown_registration: optText(30),
  shows_tax: checkbox,
  shows_buyer: checkbox,
  shows_description: checkbox,
  shows_terms: checkbox,
  business_use_pct: z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? 100 : Number(String(v).replace("%", "").trim())),
    z
      .number({ error: "Enter a percentage from 1 to 100." })
      .gt(0, "Enter a percentage from 1 to 100.")
      .max(100, "Enter a percentage from 1 to 100."),
  ),
  note: optText(1000),
});

export async function recordSupplierDocument(
  ctx: Ctx,
  input: Record<string, unknown>,
  file: File | null,
  requestKey?: string | null,
): Promise<{ id: string }> {
  requirePermission(ctx, "bill.manage");
  const data = parseInput(docSchema, input);
  const net = money("amount before tax", "net", input.net);
  const tax = money("GST/HST amount", "tax", input.tax ?? "0");
  const total = money("total", "total", input.total, false);
  if (net + tax !== total) {
    throw validation("The amount before tax plus the GST/HST must equal the total.", {
      total: "Check the total: it must equal the amount plus tax.",
    });
  }
  const today = todayIn(ctx.timezone);
  if (compareDates(data.received_on, today) > 0) {
    throw validation("The received date cannot be in the future.", { received_on: "Use today or earlier." });
  }
  if (compareDates(data.document_date, data.received_on) > 0) {
    throw validation("The document date cannot be after the date you received it.", {
      document_date: "Check the document date.",
    });
  }
  if ((data.kind === "invoice") !== (data.original_id === null)) {
    throw validation(
      data.kind === "invoice"
        ? "An invoice does not refer to an earlier document."
        : "Choose the supplier invoice this note changes.",
      { original_id: "Choose the original invoice." },
    );
  }
  const lines = parseLines(input.lines);
  if (Object.keys(lines.errors).length) throw validation(Object.values(lines.errors)[0]!, lines.errors);
  if (data.kind === "invoice" && lines.list.length === 0) {
    throw validation("Enter the amount for at least one ticket this invoice covers.", {
      lines: "Choose the tickets on this invoice.",
    });
  }
  if (lines.list.length) {
    const sumNet = lines.list.reduce((s, l) => s + l.net, 0);
    const sumTax = lines.list.reduce((s, l) => s + l.tax, 0);
    if (sumNet !== net || sumTax !== tax) {
      throw validation("The ticket amounts must add up to the document's amount and GST/HST.", {
        lines: "The ticket amounts do not add up to the document.",
      });
    }
  }
  const prepared = file ? await prepareUpload(ctx.companyId, file) : null;
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "supplier_document.record",
        requestKey,
        body: { ...data, net, tax, total, lines: lines.list, file: prepared?.sha256 ?? null },
        actor: ctx.userId,
      },
      async () => {
        const payee = await payeeRule(tx, ctx.companyId, data.payee_type, data.payee_id);
        const same = await tx.maybeOne<{ number: string }>(sql`
          SELECT number FROM supplier_document
          WHERE company_id = ${ctx.companyId} AND payee_key = ${data.payee_id} AND kind = ${data.kind}
            AND status = 'recorded' AND lower(btrim(number)) = lower(btrim(${data.number}))`);
        if (same) {
          throw validation(
            `${DOC_KIND_LABEL[data.kind]} ${same.number} from ${payee.display_name} is already recorded. It cannot be booked twice.`,
            { number: "This number is already recorded for this supplier." },
          );
        }
        // Tickets must be approved work of this payee, each booked on one supplier invoice only.
        const ids = lines.list.map((l) => l.workslip_id);
        if (ids.length) {
          const fk = sql.raw(data.payee_type === "driver" ? "driver_id" : "broker_id");
          const ok = await tx.many<{ workslip_id: string }>(sql`
            SELECT workslip_id FROM workslip_approval
            WHERE company_id = ${ctx.companyId} AND superseded_at IS NULL AND ${fk} = ${data.payee_id}
              AND workslip_id = ANY(${ids}::uuid[])`);
          if (ok.length !== ids.length) {
            throw validation(`Only approved tickets of ${payee.display_name} can be on this document.`, {
              lines: "One of the tickets belongs to someone else or is not approved.",
            });
          }
        }
        let original: DocRow | null = null;
        if (data.original_id) {
          original = await lockDoc(tx, ctx, data.original_id);
          if (
            original.kind !== "invoice" ||
            original.status !== "recorded" ||
            original.payee_key !== data.payee_id
          ) {
            throw validation("Choose a recorded invoice from the same supplier.", {
              original_id: "Choose the original invoice.",
            });
          }
          if (ids.length) {
            const onOriginal = await tx.many<{ workslip_id: string }>(sql`
              SELECT workslip_id FROM supplier_document_line WHERE document_id = ${original.id}`);
            const set = new Set(onOriginal.map((l) => l.workslip_id));
            if (!ids.every((id) => set.has(id))) {
              throw validation("A note can only cover tickets on its original invoice.", {
                lines: "Choose tickets from the original invoice.",
              });
            }
          }
          if (data.kind === "credit_note") {
            const done = await creditedTax(tx, original.id);
            if (
              done.net + net > centsOf(original.net_cents) ||
              done.tax + tax > centsOf(original.tax_cents)
            ) {
              throw validation("Credit notes cannot add up to more than the original invoice.", {
                total: "This credit is larger than what is left on the invoice.",
              });
            }
          }
        }
        if (data.kind === "invoice" && ids.length) {
          const booked = await tx.many<{ number: string; workslip_number: string }>(sql`
            SELECT d.number, w.number AS workslip_number FROM supplier_document_line l
            JOIN supplier_document d ON d.id = l.document_id JOIN workslip w ON w.id = l.workslip_id
            WHERE d.company_id = ${ctx.companyId} AND d.kind = 'invoice' AND d.status = 'recorded'
              AND d.payee_key = ${data.payee_id} AND l.workslip_id = ANY(${ids}::uuid[])`);
          if (booked.length) {
            const b = booked[0]!;
            throw validation(
              `${b.workslip_number} is already on supplier invoice ${b.number}. A purchase is booked once; record a credit or debit note to change it.`,
              { lines: `${b.workslip_number} is already booked.` },
            );
          }
        }
        if (prepared) {
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName},
                    ${prepared.contentType}, ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
        }
        const period = await periodFor(tx, ctx.companyId, data.document_date);
        const fk = sql.raw(data.payee_type === "driver" ? "driver_id" : "broker_id");
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO supplier_document (company_id, payee_type, ${fk}, kind, original_id, number, document_date, received_on,
            net_cents, tax_cents, total_cents, shown_supplier_name, shown_registration, shows_tax, shows_buyer,
            shows_description, shows_terms, business_use_pct, file_id, note, itc_status, itc_deadline, recorded_by)
          VALUES (${ctx.companyId}, ${data.payee_type}, ${data.payee_id}, ${data.kind}, ${data.original_id},
            ${data.number}, ${data.document_date}, ${data.received_on}, ${net}, ${tax}, ${total},
            ${data.shown_supplier_name}, ${data.shown_registration}, ${data.shows_tax}, ${data.shows_buyer},
            ${data.shows_description}, ${data.shows_terms}, ${data.business_use_pct}, ${prepared?.fileId ?? null},
            ${data.note}, 'none', ${claimDeadline(data.document_date, period?.filing_due_date ?? null)}, ${ctx.userId})
          RETURNING id`);
        for (const l of lines.list) {
          await tx.exec(sql`
            INSERT INTO supplier_document_line (company_id, document_id, workslip_id, net_cents, tax_cents)
            VALUES (${ctx.companyId}, ${row.id}, ${l.workslip_id}, ${l.net}, ${l.tax})`);
        }
        if (prepared) await writeStoredFile(prepared.storageKey, Buffer.from(await file!.arrayBuffer()));
        const doc = await lockDoc(tx, ctx, row.id);
        await reevaluate(tx, ctx, doc);
        if (original && data.kind === "credit_note") {
          if (original.itc_status === "claimed") {
            await reduceClaimedItc(tx, ctx, original, doc);
          } else {
            await reevaluate(tx, ctx, original);
          }
        }
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "supplier_document.record",
          entityType: "supplier_document",
          entityId: row.id,
          details: {
            kind: data.kind,
            number: data.number,
            payee: payee.display_name,
            net_cents: net,
            tax_cents: tax,
            tickets: lines.list.length,
          },
        });
        return { id: row.id };
      },
    ),
  );
}

/** T05: a supplier credit note on an invoice whose ITC was claimed reduces the ITC in an open period. */
async function reduceClaimedItc(tx: Db, ctx: Ctx, original: DocRow, note: DocRow) {
  const tax = centsOf(note.tax_cents);
  if (tax === 0) return;
  const reduce = proportionOf(tax, Number(original.business_use_pct), 100);
  const today = todayIn(ctx.timezone);
  let period = await periodFor(tx, ctx.companyId, note.document_date);
  let taxDate = note.document_date;
  let prefix = "";
  if (!period || period.status !== "open") {
    period = await periodFor(tx, ctx.companyId, today);
    taxDate = today;
    prefix = "Review: the credit note's own period is not open, so the reduction is reported today. ";
  }
  if (!period || period.status !== "open") {
    throw validation(
      "No open GST/HST reporting period covers the credit note date or today. Open one in Settings → GST/HST first.",
    );
  }
  const fk = sql.raw(original.payee_type === "driver" ? "driver_id" : "broker_id");
  await tx.exec(sql`
    INSERT INTO purchase_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id, supplier_document_id,
      payee_type, ${fk}, base_cents, tax_cents, itc_cents, note, created_by)
    VALUES (${ctx.companyId}, ${`itc_reduction:${note.id}`}, 'itc_reduced', ${taxDate}, ${period.id}, ${note.id},
      ${original.payee_type}, ${original.payee_key}, ${-centsOf(note.net_cents)}, ${-tax}, ${-reduce},
      ${`${prefix}Credit note ${note.number} reduces the input tax credit claimed on ${original.number}.`}, ${ctx.userId})`);
}

// ---------------------------------------------------------------------------------- Evidence and ITC decisions

const evidenceSchema = z.object({
  shown_supplier_name: optText(200),
  shown_registration: optText(30),
  shows_tax: checkbox,
  shows_buyer: checkbox,
  shows_description: checkbox,
  shows_terms: checkbox,
  business_use_pct: docSchema.shape.business_use_pct,
  note: optText(1000),
  revision: revisionField,
});

export async function updateSupplierEvidence(ctx: Ctx, id: string, input: Record<string, unknown>) {
  if (!can(ctx, "bill.manage") && !can(ctx, "tax.review")) throw forbidden();
  const data = parseInput(evidenceSchema, input);
  return withTx(async (tx) => {
    const d = await lockDoc(tx, ctx, id);
    if (d.revision !== data.revision)
      throw conflict("This document changed since you opened it. Reload and try again.");
    if (d.status !== "recorded") throw validation("This document was withdrawn.");
    if (d.itc_status === "claimed")
      throw validation("The input tax credit is already claimed; its evidence is final.");
    await tx.exec(sql`
      UPDATE supplier_document SET shown_supplier_name = ${data.shown_supplier_name},
        shown_registration = ${data.shown_registration}, shows_tax = ${data.shows_tax}, shows_buyer = ${data.shows_buyer},
        shows_description = ${data.shows_description}, shows_terms = ${data.shows_terms},
        business_use_pct = ${data.business_use_pct}, note = ${data.note}, revision = revision + 1,
        itc_status = CASE WHEN itc_status = 'rejected' THEN 'deferred' ELSE itc_status END
      WHERE id = ${d.id}`);
    await reevaluate(tx, ctx, await lockDoc(tx, ctx, d.id));
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "supplier_document.evidence",
      entityType: "supplier_document",
      entityId: d.id,
      revision: d.revision + 1,
      details: { ...data, revision: undefined },
    });
  });
}

const decisionSchema = z.object({
  decision: enumField(["claim", "reject"] as const, "Choose claim or not claimable."),
  period_id: z.preprocess((v) => (v === "" || v === undefined ? null : v), z.uuid().nullable()),
  note: optText(1000),
  confirm_difference: checkbox,
  revision: revisionField,
});

/** A tax reviewer claims the ITC of a document whose evidence is complete, or marks it not claimable. */
export async function decideItc(
  ctx: Ctx,
  id: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "tax.review");
  const data = parseInput(decisionSchema, input);
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "supplier_document.itc",
        requestKey,
        body: { id, ...data },
        actor: ctx.userId,
      },
      async () => {
        const d = await lockDoc(tx, ctx, id);
        if (d.revision !== data.revision)
          throw conflict("This document changed since you opened it. Reload and try again.");
        if (d.status !== "recorded" || d.kind === "credit_note")
          throw validation("There is no input tax credit to decide here.");
        if (d.itc_status === "claimed") throw conflict("This input tax credit has already been claimed.");
        if (data.decision === "reject") {
          if (!data.note) throw validation("Say why it cannot be claimed.", { note: "Write the reason." });
          await tx.exec(sql`
            UPDATE supplier_document SET itc_status = 'rejected', itc_decided_by = ${ctx.userId}, itc_decided_at = now(),
              itc_note = ${data.note}, revision = revision + 1
            WHERE id = ${d.id}`);
          await audit(tx, {
            companyId: ctx.companyId,
            actorUserId: ctx.userId,
            operation: "supplier_document.itc_reject",
            entityType: "supplier_document",
            entityId: d.id,
            reason: data.note,
            details: { number: d.number },
          });
          return { status: "rejected" as const };
        }
        if (d.itc_status !== "ready") {
          throw validation(
            d.itc_status === "none"
              ? "No GST/HST was charged on this document, so there is nothing to claim."
              : `The evidence is not complete: ${d.itc_missing[0] ?? "check the document"}`,
          );
        }
        const diffs = (await documentDifferences(tx, ctx.companyId, d.id)).filter((x) => x.differs);
        if (diffs.length && !data.confirm_difference) {
          throw validation(
            "This document differs from the agreed pay for some tickets. Review the differences and tick the box to confirm.",
            {
              confirm_difference: "Confirm you reviewed the differences.",
            },
          );
        }
        const today = todayIn(ctx.timezone);
        let period = data.period_id
          ? await tx.maybeOne<{ id: string; status: string; start_date: string; end_date: string }>(sql`
              SELECT id, status, start_date, end_date FROM tax_reporting_period WHERE id = ${data.period_id} AND company_id = ${ctx.companyId}`)
          : await periodFor(tx, ctx.companyId, d.document_date);
        let note = "";
        if (!data.period_id && (!period || period.status !== "open")) {
          period = await periodFor(tx, ctx.companyId, today);
          note =
            "Review: the document's own period is not open, so the credit is claimed in the current period. ";
        }
        if (!period || period.status !== "open") {
          throw validation("Choose an open GST/HST reporting period to claim it in.", {
            period_id: "Choose an open period.",
          });
        }
        if (compareDates(period.end_date, d.document_date) < 0) {
          throw validation("An input tax credit cannot be claimed before the period of the document.", {
            period_id: "Choose the document's period or a later one.",
          });
        }
        if (d.itc_deadline && compareDates(period.start_date, d.itc_deadline) > 0) {
          throw validation("The time limit to claim this credit has passed. Ask your accountant.");
        }
        const taxDate =
          compareDates(d.document_date, period.start_date) >= 0 ? d.document_date : period.start_date;
        const fk = sql.raw(d.payee_type === "driver" ? "driver_id" : "broker_id");
        await tx.exec(sql`
          INSERT INTO purchase_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id,
            supplier_document_id, payee_type, ${fk}, base_cents, tax_cents, itc_cents, note, created_by)
          VALUES (${ctx.companyId}, ${`itc:${d.id}`}, 'itc_claimed', ${taxDate}, ${period.id}, ${d.id}, ${d.payee_type},
            ${d.payee_key}, ${centsOf(d.net_cents)}, ${centsOf(d.tax_cents)}, ${centsOf(d.itc_eligible_cents)},
            ${`${note}Input tax credit on ${DOC_KIND_LABEL[d.kind].toLowerCase()} ${d.number}.${data.note ? ` ${data.note}` : ""}${diffs.length ? " Differences from the agreed pay were reviewed." : ""}`},
            ${ctx.userId})`);
        await tx.exec(sql`
          UPDATE supplier_document SET itc_status = 'claimed', itc_period_id = ${period.id}, itc_decided_by = ${ctx.userId},
            itc_decided_at = now(), itc_note = ${data.note}, revision = revision + 1
          WHERE id = ${d.id}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "supplier_document.itc_claim",
          entityType: "supplier_document",
          entityId: d.id,
          reason: data.note,
          details: { number: d.number, itc_cents: centsOf(d.itc_eligible_cents), period: period.id },
        });
        return { status: "claimed" as const };
      },
    ),
  );
}

export async function withdrawSupplierDocument(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "bill.manage");
  const data = parseInput(z.object({ reason: reqText("Say why it is withdrawn.", 500) }), input);
  return withTx(async (tx) => {
    const d = await lockDoc(tx, ctx, id);
    if (d.status !== "recorded") throw validation("This document is already withdrawn.");
    if (d.itc_status === "claimed") {
      throw validation("Its input tax credit is claimed. Record a credit note from the supplier instead.");
    }
    const notes = await tx.maybeOne<{ number: string }>(sql`
      SELECT number FROM supplier_document WHERE original_id = ${d.id} AND status = 'recorded' LIMIT 1`);
    if (notes) throw validation(`Withdraw note ${notes.number} first.`);
    if (d.kind === "credit_note") {
      const ev = await tx.maybeOne<{ id: string }>(sql`
        SELECT id FROM purchase_tax_event WHERE supplier_document_id = ${d.id}`);
      if (ev)
        throw validation("This credit note already reduced a claimed credit. Record a debit note instead.");
    }
    await tx.exec(sql`
      UPDATE supplier_document SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = ${ctx.userId},
        withdrawn_reason = ${data.reason}, itc_status = CASE WHEN itc_status = 'claimed' THEN itc_status ELSE 'none' END,
        revision = revision + 1
      WHERE id = ${d.id}`);
    if (d.original_id) await reevaluate(tx, ctx, await lockDoc(tx, ctx, d.original_id));
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "supplier_document.withdraw",
      entityType: "supplier_document",
      entityId: d.id,
      reason: data.reason,
      details: { number: d.number },
    });
  });
}

// ---------------------------------------------------------------------------------- Views

export interface DocDifference {
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  doc_net: number;
  doc_tax: number;
  expected_net: number | null;
  expected_tax: number | null;
  bill_number: string | null;
  bill_status: string | null;
  differs: boolean;
  note: string;
}

/** B05: each ticket on the document compared with the proposed or approved bill line. */
export async function documentDifferences(
  tx: Db,
  companyId: string,
  docId: string,
): Promise<DocDifference[]> {
  const lines = await tx.many<{
    workslip_id: string;
    workslip_number: string;
    ticket_reference: string | null;
    net_cents: string;
    tax_cents: string;
  }>(sql`
    SELECT l.workslip_id, w.number AS workslip_number, ap.ticket_reference, l.net_cents, l.tax_cents
    FROM supplier_document_line l JOIN workslip w ON w.id = l.workslip_id
    LEFT JOIN workslip_approval ap ON ap.workslip_id = l.workslip_id AND ap.superseded_at IS NULL
    WHERE l.document_id = ${docId} ORDER BY w.number`);
  const doc = await tx.one<{ kind: SupplierDocKind }>(
    sql`SELECT kind FROM supplier_document WHERE id = ${docId}`,
  );
  const expected = await expectedPay(
    tx,
    companyId,
    lines.map((l) => l.workslip_id),
  );
  return lines.map((l) => {
    const e = expected.get(l.workslip_id);
    const docNet = centsOf(l.net_cents);
    const docTax = centsOf(l.tax_cents);
    const known = doc.kind === "invoice" && e && e.net !== null;
    const differs = Boolean(known && (e!.net !== docNet || (e!.tax !== null && e!.tax !== docTax)));
    let note = "";
    if (doc.kind !== "invoice") note = "A note changes the original invoice.";
    else if (!e || e.net === null) note = "No agreed pay to compare with yet.";
    else if (differs) {
      const parts: string[] = [];
      if (e.net !== docNet) parts.push("amount");
      if (e.tax !== null && e.tax !== docTax) parts.push("GST/HST");
      note = `The ${parts.join(" and ")} differ${parts.length === 1 ? "s" : ""} from the agreed pay.`;
    } else note = "Matches the agreed pay.";
    return {
      workslip_id: l.workslip_id,
      workslip_number: l.workslip_number,
      ticket_reference: l.ticket_reference ?? "",
      doc_net: docNet,
      doc_tax: docTax,
      expected_net: e?.net ?? null,
      expected_tax: e?.tax ?? null,
      bill_number: e?.billNumber ?? null,
      bill_status: e?.billStatus ?? null,
      differs,
      note,
    };
  });
}

export interface SupplierDocSummary {
  id: string;
  payee_type: PayeeKind;
  payee_id: string;
  payee_name: string;
  kind: SupplierDocKind;
  number: string;
  original_number: string | null;
  document_date: string;
  received_on: string;
  net: number;
  tax: number;
  total: number;
  status: "recorded" | "withdrawn";
  itc_status: ItcState;
  itc_eligible: number;
  itc_missing: string[];
  itc_deadline: string | null;
  tickets: number;
  differences: number;
  tier: EvidenceTier;
}

export async function listSupplierDocuments(
  ctx: Ctx,
  filters: { payeeType?: PayeeKind; payeeId?: string; workslipId?: string; itc?: ItcState | "open" } = {},
  tx: Db = db(),
): Promise<SupplierDocSummary[]> {
  if (!canSeeBills(ctx) && !can(ctx, "tax.review")) throw forbidden();
  const rows = await tx.many<{
    id: string;
    payee_type: PayeeKind;
    payee_key: string;
    payee_name: string;
    kind: SupplierDocKind;
    number: string;
    original_number: string | null;
    document_date: string;
    received_on: string;
    net_cents: string;
    tax_cents: string;
    total_cents: string;
    status: "recorded" | "withdrawn";
    itc_status: ItcState;
    itc_eligible_cents: string;
    itc_missing: string[];
    itc_deadline: string | null;
    tickets: number;
  }>(sql`
    SELECT d.id, d.payee_type, d.payee_key, coalesce(dr.display_name, b.display_name) AS payee_name, d.kind, d.number,
           o.number AS original_number, d.document_date, d.received_on, d.net_cents, d.tax_cents, d.total_cents, d.status,
           d.itc_status, d.itc_eligible_cents, d.itc_missing, d.itc_deadline,
           (SELECT count(*)::int FROM supplier_document_line l WHERE l.document_id = d.id) AS tickets
    FROM supplier_document d
    LEFT JOIN driver dr ON dr.id = d.driver_id LEFT JOIN broker b ON b.id = d.broker_id
    LEFT JOIN supplier_document o ON o.id = d.original_id
    WHERE d.company_id = ${ctx.companyId}
      ${filters.payeeType ? sql`AND d.payee_type = ${filters.payeeType}` : sql.empty}
      ${filters.payeeId ? sql`AND d.payee_key = ${filters.payeeId}` : sql.empty}
      ${filters.workslipId ? sql`AND EXISTS (SELECT 1 FROM supplier_document_line l WHERE l.document_id = d.id AND l.workslip_id = ${filters.workslipId})` : sql.empty}
      ${filters.itc === "open" ? sql`AND d.status = 'recorded' AND d.itc_status IN ('deferred', 'ready')` : filters.itc ? sql`AND d.itc_status = ${filters.itc}` : sql.empty}
    ORDER BY d.received_on DESC, d.recorded_at DESC
    LIMIT 500`);
  const out: SupplierDocSummary[] = [];
  for (const r of rows) {
    const diffs =
      r.kind === "invoice"
        ? (await documentDifferences(tx, ctx.companyId, r.id)).filter((d) => d.differs).length
        : 0;
    out.push({
      id: r.id,
      payee_type: r.payee_type,
      payee_id: r.payee_key,
      payee_name: r.payee_name,
      kind: r.kind,
      number: r.number,
      original_number: r.original_number,
      document_date: r.document_date,
      received_on: r.received_on,
      net: centsOf(r.net_cents),
      tax: centsOf(r.tax_cents),
      total: centsOf(r.total_cents),
      status: r.status,
      itc_status: r.itc_status,
      itc_eligible: centsOf(r.itc_eligible_cents),
      itc_missing: r.itc_missing,
      itc_deadline: r.itc_deadline,
      tickets: r.tickets,
      differences: diffs,
      tier: evidenceTier(centsOf(r.total_cents)),
    });
  }
  return out;
}

export async function getSupplierDocument(ctx: Ctx, id: string, tx: Db = db()) {
  if (!canSeeBills(ctx) && !can(ctx, "tax.review")) throw forbidden();
  if (!isUuid(id)) throw notFound("Supplier document");
  const d = await tx.maybeOne<
    DocRow & {
      payee_name: string;
      legal_name: string;
      file_id: string | null;
      file_name: string | null;
      note: string | null;
      original_number: string | null;
      recorded_by_name: string | null;
      recorded_at: string;
      itc_decided_by_name: string | null;
      itc_decided_at: string | null;
      itc_note: string | null;
      period_start: string | null;
      period_end: string | null;
      withdrawn_reason: string | null;
    }
  >(sql`
    SELECT d.*, coalesce(dr.display_name, b.display_name) AS payee_name, coalesce(dr.legal_name, b.legal_name) AS legal_name,
           f.original_name AS file_name, o.number AS original_number, u.name AS recorded_by_name,
           r.name AS itc_decided_by_name,
           p.start_date::text AS period_start, p.end_date::text AS period_end
    FROM supplier_document d
    LEFT JOIN driver dr ON dr.id = d.driver_id LEFT JOIN broker b ON b.id = d.broker_id
    LEFT JOIN stored_file f ON f.id = d.file_id
    LEFT JOIN supplier_document o ON o.id = d.original_id
    LEFT JOIN auth_user u ON u.id = d.recorded_by
    LEFT JOIN auth_user r ON r.id = d.itc_decided_by
    LEFT JOIN tax_reporting_period p ON p.id = d.itc_period_id
    WHERE d.id = ${id} AND d.company_id = ${ctx.companyId}`);
  if (!d) throw notFound("Supplier document");
  const reg = await registrationOn(tx, ctx.companyId, d.payee_key, d.document_date);
  const notes = await tx.many<{
    id: string;
    kind: SupplierDocKind;
    number: string;
    total_cents: string;
    status: string;
  }>(sql`
    SELECT id, kind, number, total_cents, status FROM supplier_document WHERE original_id = ${d.id} ORDER BY recorded_at`);
  const events = await tx.many<{ event_type: string; itc_cents: string; tax_date: string; note: string }>(sql`
    SELECT e.event_type, e.itc_cents, e.tax_date, e.note FROM purchase_tax_event e
    WHERE e.supplier_document_id = ${d.id}
       OR e.supplier_document_id IN (SELECT id FROM supplier_document WHERE original_id = ${d.id})
    ORDER BY e.created_at`);
  const periods = await tx.many<{ id: string; start_date: string; end_date: string }>(sql`
    SELECT id, start_date, end_date FROM tax_reporting_period
    WHERE company_id = ${ctx.companyId} AND status = 'open' AND end_date >= ${d.document_date}
    ORDER BY start_date LIMIT 24`);
  const credited = d.kind === "invoice" ? await creditedTax(tx, d.id) : { net: 0, tax: 0 };
  return {
    ...d,
    net: centsOf(d.net_cents),
    tax: centsOf(d.tax_cents),
    total: centsOf(d.total_cents),
    itc_eligible: centsOf(d.itc_eligible_cents),
    tier: evidenceTier(centsOf(d.total_cents)),
    registration: reg,
    credited,
    differences: await documentDifferences(tx, ctx.companyId, d.id),
    notes: notes.map((n) => ({ ...n, total: centsOf(n.total_cents) })),
    events: events.map((e) => ({ ...e, itc: centsOf(e.itc_cents) })),
    openPeriods: periods,
    canEdit: can(ctx, "bill.manage") || can(ctx, "tax.review"),
    canDecide: can(ctx, "tax.review"),
    canWithdraw: can(ctx, "bill.manage"),
  };
}

/** Tickets of one payee that a new supplier document can cover, with the agreed pay to compare. */
export async function payeeTicketsForDocument(ctx: Ctx, type: PayeeKind, payeeId: string, tx: Db = db()) {
  requirePermission(ctx, "bill.manage");
  if (!isUuid(payeeId)) return [];
  const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
  const rows = await tx.many<{
    workslip_id: string;
    workslip_number: string;
    ticket_reference: string;
    service_date: string;
    unit_number: string;
    quantity: string;
    unit_code: string;
    booked_on: string | null;
  }>(sql`
    SELECT ap.workslip_id, w.number AS workslip_number, ap.ticket_reference, ap.service_date, ap.unit_number,
           ap.quantity::text AS quantity, u.code AS unit_code,
           (SELECT d.number FROM supplier_document_line l JOIN supplier_document d ON d.id = l.document_id
             WHERE l.workslip_id = ap.workslip_id AND d.kind = 'invoice' AND d.status = 'recorded' LIMIT 1) AS booked_on
    FROM workslip_approval ap JOIN workslip w ON w.id = ap.workslip_id JOIN unit_of_measure u ON u.id = ap.unit_id
    WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL AND ap.${fk} = ${payeeId}
    ORDER BY ap.service_date DESC, w.number DESC
    LIMIT 300`);
  const expected = await expectedPay(
    tx,
    ctx.companyId,
    rows.map((r) => r.workslip_id),
  );
  const showPay = can(ctx, "rates.view");
  return rows.map((r) => {
    const e = expected.get(r.workslip_id);
    return {
      ...r,
      expected_net: showPay ? (e?.net ?? null) : null,
      expected_tax: showPay ? (e?.tax ?? null) : null,
    };
  });
}

export async function invoicesForNotes(ctx: Ctx, type: PayeeKind, payeeId: string, tx: Db = db()) {
  requirePermission(ctx, "bill.manage");
  if (!isUuid(payeeId)) return [];
  return tx.many<{ id: string; number: string; document_date: string }>(sql`
    SELECT id, number, document_date FROM supplier_document
    WHERE company_id = ${ctx.companyId} AND payee_type = ${type} AND payee_key = ${payeeId}
      AND kind = 'invoice' AND status = 'recorded'
    ORDER BY document_date DESC LIMIT 200`);
}

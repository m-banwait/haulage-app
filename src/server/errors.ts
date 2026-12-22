export type FieldErrors = Record<string, string>;

export type AppErrorCode =
  "not_found" | "forbidden" | "validation" | "conflict" | "unauthenticated" | "internal";

export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    readonly fieldErrors?: FieldErrors,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what = "Record") =>
  new AppError("not_found", `${what} was not found in the current company.`);

export const forbidden = (message = "You do not have permission to do that.") =>
  new AppError("forbidden", message);

export const validation = (message: string, fieldErrors?: FieldErrors) =>
  new AppError("validation", message, fieldErrors);

export const conflict = (message: string, details?: Record<string, unknown>) =>
  new AppError("conflict", message, undefined, details);

/** Friendly messages for database constraints that users can hit. */
const CONSTRAINT_MESSAGES: Record<string, { message: string; field?: string }> = {
  truck_unit_number_unique_in_fleet: {
    message: "That unit number is already used by another truck in the same fleet for those dates.",
    field: "unit_number",
  },
  truck_unit_number_one_at_a_time: {
    message: "This truck already has a unit number for part of those dates.",
    field: "unit_number",
  },
  truck_assignment_no_overlap: {
    message: "This truck already has an assignment for part of that time. End it first.",
    field: "start_date",
  },
  truck_assignment_one_payee: {
    message: "An assignment needs exactly one driver (company truck) or one broker (brokered truck).",
  },
  truck_assignment_matches_truck: {
    message: "Company trucks take a company driver; brokered trucks take only their own broker.",
  },
  truck_assignment_range_shape: { message: "The assignment end must be after its start.", field: "end_date" },
  customer_name_uq: { message: "A customer with that name already exists.", field: "name" },
  broker_name_uq: { message: "A broker with that name already exists.", field: "display_name" },
  site_name_uq: { message: "A site with that name already exists.", field: "name" },
  material_name_uq: { message: "A material with that name already exists.", field: "name" },
  job_code_uq: { message: "A job with that code already exists.", field: "code" },
  unit_code_uq: { message: "A unit with that code already exists.", field: "code" },
  customer_rate_no_overlap: {
    message: "Another rate for the same customer, job, material and unit covers part of those dates.",
    field: "effective_from",
  },
  payee_rate_no_overlap: {
    message: "Another pay rate for this payee and unit covers part of those dates.",
    field: "effective_from",
  },
  payee_tax_registration_no_overlap: {
    message: "Another registration record covers part of those dates. End it first.",
    field: "effective_from",
  },
  payee_tax_registration_number_format: {
    message: "Enter the GST/HST number as 9 digits, RT and 4 digits (for example 123456789RT0001).",
    field: "gst_hst_number",
  },
  tax_profile_account_format: {
    message: "Enter the GST/HST account as 9 digits, RT and 4 digits (for example 123456789RT0001).",
    field: "gst_hst_account",
  },
  tax_filing_frequency_no_overlap: {
    message: "Another filing frequency covers part of those dates.",
    field: "effective_from",
  },
  tax_reporting_period_no_overlap: {
    message: "Reporting periods cannot overlap an existing period.",
    field: "start_date",
  },
  tax_rate_no_overlap: {
    message: "Another rate with this code covers part of those dates.",
    field: "effective_from",
  },
  membership_company_user_uq: { message: "That person already belongs to this company.", field: "email" },
  workslip_revision_never_two_payees: { message: "A workslip can never have both a driver and a broker." },
  workslip_revision_payee_matches_type: {
    message: "Drivered work belongs to a driver only; brokered work belongs to a broker only.",
  },
  workslip_revision_paper_name_brokered_only: {
    message: "A name written on the paper can only be recorded for brokered work.",
    field: "paper_driver_name",
  },
  truck_day_driver_one_uq: {
    message: "This truck already has a driver for that day. Remove it first or choose another day.",
    field: "work_date",
  },
  workslip_approval_brokered_has_assignment: {
    message: "Brokered work needs the broker's truck assignment for the service date.",
  },
  workslip_approval_exactly_one_payee: {
    message:
      "Approval needs exactly one payee: one driver for drivered work, or one broker for brokered work.",
  },
  workslip_revision_internal_reason: {
    message: "Explain why an internal reference is used instead of the ticket number.",
    field: "internal_reference_reason",
  },
  supplier_document_number_uq: {
    message: "A document with this number from this supplier is already recorded. It cannot be booked twice.",
    field: "number",
  },
  bill_line_one_active_uq: {
    message: "This ticket is already on a bill. Reload the page.",
  },
  bill_settlement_active_uq: { message: "A payment is already recorded for this bill. Reload the page." },
  obligation_settlement_active_uq: { message: "A payment is already recorded for this ticket." },
  purchase_tax_event_source_uq: { message: "This input tax credit has already been claimed." },
  tax_external_entry_reference_uq: {
    message:
      "An outside entry of this kind with this reference is already recorded. It cannot be counted twice.",
    field: "reference",
  },
  tax_external_entry_evidence: {
    message: "Attach the evidence or describe where it is kept.",
    field: "evidence_note",
  },
  tax_return_version_current_uq: { message: "This period was already approved and locked. Reload the page." },
  tax_return_version_number_uq: { message: "This period was already approved and locked. Reload the page." },
  tax_filing_record_version_uq: { message: "A filing is already recorded for this return. Reload the page." },
  tax_event_review_sales_uq: { message: "This entry was already reviewed. Reload the page." },
  tax_event_review_purchase_uq: { message: "This entry was already reviewed. Reload the page." },
  tax_profile_retention_minimum: {
    message: "Keep GST/HST records for at least 6 years.",
    field: "retention_years",
  },
  broker_zero_rated_reviewed: {
    message: "Zero-rated freight needs a written reason from a tax reviewer.",
    field: "reason",
  },
};

export function fromDatabaseError(err: unknown): AppError | null {
  const e = err as { code?: string; constraint?: string; message?: string; where?: string };
  if (!e || typeof e.code !== "string") return null;
  // Guard rails raised by our own database triggers carry a message written for people.
  if (
    (e.code === "23514" || e.code === "23001") &&
    !e.constraint &&
    e.where?.includes("PL/pgSQL") &&
    e.message
  ) {
    return new AppError("validation", e.message.endsWith(".") ? e.message : `${e.message}.`);
  }
  if (["23505", "23P01", "23514", "23503"].includes(e.code)) {
    const known = e.constraint ? CONSTRAINT_MESSAGES[e.constraint] : undefined;
    if (known) {
      return new AppError(
        e.code === "23505" || e.code === "23P01" ? "conflict" : "validation",
        known.message,
        known.field ? { [known.field]: known.message } : undefined,
      );
    }
    if (e.code === "23503")
      return new AppError("validation", "A linked record is missing or belongs elsewhere.");
    if (e.code === "23505") return new AppError("conflict", "That record already exists.");
    return new AppError("validation", "Some details are not valid.");
  }
  if (e.code === "40001" || e.code === "40P01") {
    return new AppError("conflict", "Someone else changed this at the same time. Please try again.");
  }
  return null;
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const mapped = fromDatabaseError(err);
  if (mapped) return mapped;
  return new AppError("internal", "Something went wrong and nothing was saved. Please try again.");
}

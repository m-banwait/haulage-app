import { z } from "zod";

/**
 * S02 · What a reader returns for a set of pages: every ticket it found, and for each operational
 * field the text exactly as written, a normalised value where one exists, and how legible it was.
 * Prices, rates and money are never read. The same shape is used by the AI reader and the test
 * reader, and is stored as the raw reading.
 */

export type FieldKind = "text" | "code" | "date" | "time" | "number";

export const SCAN_FIELDS = [
  { key: "ticket_issuer", label: "Ticket issuer", kind: "text" },
  { key: "ticket_number", label: "Ticket number", kind: "code" },
  { key: "service_date", label: "Date", kind: "date" },
  { key: "customer", label: "Customer", kind: "text" },
  { key: "job", label: "Job or project", kind: "text" },
  { key: "pickup", label: "Pickup", kind: "text" },
  { key: "dropoff", label: "Drop-off", kind: "text" },
  { key: "material", label: "Material", kind: "text" },
  { key: "truck_number", label: "Truck", kind: "code" },
  { key: "driver_name", label: "Driver name", kind: "text" },
  { key: "driver_number", label: "Driver number", kind: "code" },
  { key: "start_time", label: "Start", kind: "time" },
  { key: "end_time", label: "End", kind: "time" },
  { key: "break_minutes", label: "Breaks (min)", kind: "number" },
  { key: "quantity", label: "Quantity", kind: "number" },
  { key: "quantity_unit", label: "Unit written", kind: "text" },
  { key: "gross_weight", label: "Gross weight", kind: "number" },
  { key: "tare_weight", label: "Tare weight", kind: "number" },
  { key: "notes", label: "Other writing", kind: "text" },
] as const satisfies ReadonlyArray<{ key: string; label: string; kind: FieldKind }>;

export type FieldKey = (typeof SCAN_FIELDS)[number]["key"];
export const FIELD_KEYS = SCAN_FIELDS.map((f) => f.key) as FieldKey[];
export const FIELD_LABEL = Object.fromEntries(SCAN_FIELDS.map((f) => [f.key, f.label])) as Record<
  FieldKey,
  string
>;
export const FIELD_KIND = Object.fromEntries(SCAN_FIELDS.map((f) => [f.key, f.kind])) as Record<
  FieldKey,
  FieldKind
>;

// The AI reader writes an empty string for "nothing there" (see READING_JSON_SCHEMA); the test
// reader and older readings use null. Both become null here.
const nullableText = z
  .string()
  .nullable()
  .transform((v) => (v === null ? null : v.trim().slice(0, 300) || null));

export const fieldReadingSchema = z.object({
  text: nullableText,
  value: nullableText,
  legibility: z.enum(["clear", "unclear", "blank"]),
});
export type FieldReading = z.output<typeof fieldReadingSchema>;

/**
 * The AI reader lists the fields as entries (`{ field, text, value, legibility }`, see
 * READING_JSON_SCHEMA); the test reader and older readings give one property per field. Both become
 * one property per field here: a field not listed is blank, and the first entry for a field counts.
 * A list with anything else in it is left as it is, so it fails the check below.
 */
function fieldsFromList(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  const known = new Set<string>(FIELD_KEYS);
  const out: Record<string, unknown> = {};
  for (const e of v) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return v;
    const { field, ...reading } = e as Record<string, unknown>;
    if (typeof field !== "string" || !known.has(field)) return v;
    if (!(field in out)) out[field] = reading;
  }
  for (const k of FIELD_KEYS) out[k] ??= { text: null, value: null, legibility: "blank" };
  return out;
}

export const readTicketSchema = z.object({
  pages: z.array(z.number().int().min(1).max(1000)).min(1).max(50),
  region: nullableText,
  fields: z.preprocess(
    fieldsFromList,
    z.object(
      Object.fromEntries(FIELD_KEYS.map((k) => [k, fieldReadingSchema])) as {
        [K in FieldKey]: typeof fieldReadingSchema;
      },
    ),
  ),
});
export type ReadTicket = z.output<typeof readTicketSchema>;

export const readingSchema = z.object({
  pages: z
    .array(
      z.object({
        page: z.number().int().min(1).max(1000),
        content: z.enum(["tickets", "blank", "not_a_ticket"]),
        note: nullableText,
      }),
    )
    .max(1000),
  tickets: z.array(readTicketSchema).max(400),
});
export type Reading = z.output<typeof readingSchema>;

/**
 * The answer format for structured output, kept small enough for Anthropic to compile:
 * - every text is a plain string, and an empty string means "nothing there" (the API allows at most
 *   16 fields that may be either a string or null);
 * - the fields of a ticket are a list of entries that name the field, not one property per field.
 *   Nineteen copies of the same entry made the compiled format too large for the API.
 * parseReading turns the list back into one reading per field.
 */
const plainString = { type: "string" };
const fieldEntryJson = {
  type: "object",
  properties: {
    field: { type: "string", enum: FIELD_KEYS },
    text: { ...plainString, description: 'Exactly as written on the ticket, or "" when blank.' },
    value: {
      ...plainString,
      description:
        'Normalised: dates YYYY-MM-DD, times 24-hour HH:MM, numbers as plain decimals. "" when there is no certain normalised form.',
    },
    legibility: { type: "string", enum: ["clear", "unclear", "blank"] },
  },
  required: ["field", "text", "value", "legibility"],
  additionalProperties: false,
};

export const READING_JSON_SCHEMA = {
  type: "object",
  properties: {
    pages: {
      type: "array",
      items: {
        type: "object",
        properties: {
          page: { type: "integer" },
          content: { type: "string", enum: ["tickets", "blank", "not_a_ticket"] },
          note: { ...plainString, description: 'A short note when useful, otherwise "".' },
        },
        required: ["page", "content", "note"],
        additionalProperties: false,
      },
    },
    tickets: {
      type: "array",
      items: {
        type: "object",
        properties: {
          pages: { type: "array", items: { type: "integer" } },
          region: {
            ...plainString,
            description: 'Where the ticket is on its page, e.g. "whole page", "top half", "bottom left".',
          },
          fields: {
            type: "array",
            description: "One entry for each field, in the order given in the instructions.",
            items: fieldEntryJson,
          },
        },
        required: ["pages", "region", "fields"],
        additionalProperties: false,
      },
    },
  },
  required: ["pages", "tickets"],
  additionalProperties: false,
} as const;

/** Instructions shared by both readers. Kept fixed so they can be cached between calls. */
export const READER_SYSTEM = `You read scanned or photographed haulage work tickets (weigh-scale tickets, dump truck load tickets and hourly truck timesheets) for the office of a Canadian trucking company. A person checks your reading against the image before anything is saved, so report only what is written and never guess.

Rules:
1. A ticket is one separately payable slip. A page can hold several tickets (two slips on one sheet): report each one separately. A ticket can continue onto the next page (front and back): list every page it is on.
2. "fields" lists every one of these fields once, in this order: ${FIELD_KEYS.join(", ")}. For each, give "field" (its name), "text" exactly as written (keep spelling, abbreviations and number format) and "value" normalised: dates as YYYY-MM-DD, times as 24-hour HH:MM, numbers as plain decimals with a dot and no thousands separators or units. Use an empty string ("") for "value" when the field has no normalised form or you are not certain of it.
3. "legibility" is "clear" when you are sure, "unclear" when the writing is faint, smudged, overwritten, cut off or could be read more than one way, and "blank" when nothing is written (then "text" and "value" are empty strings).
4. Never fill a field from other fields, from what is usual, or from another ticket. If the unit of a quantity is not written, leave quantity_unit blank. Copy units exactly as written ("T", "t", "tons", "tonnes", "MT", "hrs", "loads").
5. A date that could be read two ways (for example 03/04/26) is "unclear"; still give your best value.
6. Do not report prices, rates, dollar amounts, money totals or signatures.
7. "quantity" is the amount the work is billed by as written on the ticket: the net weight of a weighed load, the hours of timed work, or the number of loads. Give gross_weight and tare_weight only when they are written.
8. ticket_issuer is the business that issued the ticket (usually printed at the top). customer is who the work was done for, when written. truck_number is the truck or unit number. driver_name and driver_number are as written by or for the driver.
9. In "pages", list every page of the document with what it holds: "tickets", "blank", or "not_a_ticket" (for example a cover sheet), with a short note when useful (otherwise an empty string).
Number pages from 1 within the document you are given.`;

/** The two readers get the same rules and slightly different working orders, and never see each other's answer. */
export const READER_TASK: Record<"a" | "b", string> = {
  a: "Read the document page by page, from the top of each page to the bottom, and return every ticket with all of its fields.",
  b: "First look over each whole page and find every separate slip on it. Then read each slip's fields one at a time, checking every digit and letter, and return every ticket with all of its fields.",
};

/** An empty reading of one field. */
export const BLANK: FieldReading = { text: null, value: null, legibility: "blank" };

/** Parses a reader's answer; throws a ZodError for anything that does not match. */
export function parseReading(raw: unknown): Reading {
  return readingSchema.parse(raw);
}

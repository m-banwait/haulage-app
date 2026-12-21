import { z } from "zod";
import { isIsoDate, isTime } from "@/lib/dates";
import { validation, type FieldErrors } from "./errors";

const emptyToNull = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") ? null : v;

const trimmed = (v: unknown) => (typeof v === "string" ? v.trim() : v);

export const optText = (max = 200) =>
  z.preprocess(emptyToNull, z.string().trim().max(max, `Use ${max} characters or fewer.`).nullable());

export const reqText = (message: string, max = 200) =>
  z.preprocess(
    trimmed,
    z.string({ error: message }).min(1, message).max(max, `Use ${max} characters or fewer.`),
  );

export const optDate = z.preprocess(
  emptyToNull,
  z
    .string()
    .refine((v) => isIsoDate(v), "Enter a valid date (YYYY-MM-DD).")
    .nullable(),
);

export const reqDate = (message: string) =>
  z.preprocess(
    emptyToNull,
    z.string({ error: message }).refine((v) => isIsoDate(v), "Enter a valid date (YYYY-MM-DD)."),
  );

export const optTime = z.preprocess(
  emptyToNull,
  z
    .string()
    .refine((v) => isTime(v), "Enter a time as HH:MM (24-hour).")
    .nullable(),
);

export const optUuid = z.preprocess(emptyToNull, z.uuid({ error: "Choose a valid option." }).nullable());

export const reqUuid = (message: string) => z.preprocess(emptyToNull, z.uuid({ error: message }));

export const optInt = (min = 0, max = 100000) =>
  z.preprocess(
    (v) => {
      const n = emptyToNull(v);
      return n === null ? null : Number(n);
    },
    z
      .number({ error: "Enter a whole number." })
      .int("Enter a whole number.")
      .min(min, `Enter ${min} or more.`)
      .max(max, `Enter ${max} or less.`)
      .nullable(),
  );

export const checkbox = z.preprocess(
  (v) => v === "on" || v === "true" || v === true || v === "1",
  z.boolean(),
);

export const revisionField = z.preprocess(
  (v) => Number(v),
  z.number({ error: "Reload the page and try again." }).int().positive(),
);

export const requestKeyField = z.preprocess(emptyToNull, z.uuid().nullable());

export function enumField<T extends readonly [string, ...string[]]>(values: T, message: string) {
  return z.preprocess(emptyToNull, z.enum(values, { error: message }));
}

/** Parses input, turning validation issues into field errors keyed by the first path segment. */
export function parseInput<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const res = schema.safeParse(data);
  if (res.success) return res.data;
  const fieldErrors: FieldErrors = {};
  for (const issue of res.error.issues) {
    const key = String(issue.path[0] ?? "_form");
    if (!fieldErrors[key]) fieldErrors[key] = issue.message;
  }
  const count = Object.keys(fieldErrors).length;
  throw validation(
    count === 1 ? "One field needs attention." : `${count} fields need attention.`,
    fieldErrors,
  );
}

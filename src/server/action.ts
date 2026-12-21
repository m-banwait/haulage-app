import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import type { Ctx } from "./context";
import { toAppError, type FieldErrors } from "./errors";
import { requireCtx } from "./session";

/** What every form action returns to the browser. Field errors keep the user's typing in place. */
export type ActionResult =
  | { ok: true; message?: string; redirectTo?: string; data?: Record<string, unknown> }
  | { ok: false; message: string; fieldErrors?: FieldErrors; code?: string };

export type FormAction = (formData: FormData) => Promise<ActionResult>;

/** FormData to a plain object. Repeated names become arrays; files stay as File objects. */
export function formObject(fd: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of new Set(fd.keys())) {
    if (key.startsWith("$ACTION")) continue;
    const all = fd.getAll(key);
    out[key] = all.length > 1 || key.endsWith("[]") ? all : all[0];
  }
  return out;
}

export function requestKeyOf(fd: FormData): string | null {
  const v = fd.get("requestKey");
  return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

export function fileOf(fd: FormData, name = "file"): File | null {
  const v = fd.get(name);
  return v instanceof File && v.size > 0 ? v : null;
}

/** Turn any failure into a message the user can act on. Unknown errors are logged, not shown. */
export function failure(err: unknown): ActionResult {
  unstable_rethrow(err);
  const e = toAppError(err);
  if (e.code === "validation" || e.code === "conflict" || e.code === "forbidden" || e.code === "not_found") {
    return { ok: false, message: e.message, fieldErrors: e.fieldErrors, code: e.code };
  }
  console.error(err);
  return {
    ok: false,
    message: "Something went wrong and nothing was saved. Try again, or reload the page.",
    code: "error",
  };
}

/**
 * Run a form action for the signed-in person in their active company. On success the current
 * page's data is re-read (unless the action sends the browser somewhere else).
 */
export async function act(
  fn: (ctx: Ctx) => Promise<Exclude<ActionResult, { ok: false }> | void>,
): Promise<ActionResult> {
  try {
    const ctx = await requireCtx();
    const result = (await fn(ctx)) ?? { ok: true as const };
    if (!result.redirectTo) refresh();
    return result;
  } catch (err) {
    return failure(err);
  }
}

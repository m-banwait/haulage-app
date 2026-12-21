import { notFound } from "next/navigation";
import { AppError } from "./errors";

/** Next.js 16 page search params, flattened to single strings. */
export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function readParams(sp: SearchParams): Promise<Record<string, string | undefined>> {
  const raw = await sp;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = Array.isArray(v) ? v[0] : v;
  return out;
}

/**
 * Load a record for a page. A record from another company (for example a copied link) is
 * reported as not found, so nothing about it is revealed.
 */
export async function loadOr404<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof AppError && err.code === "not_found") notFound();
    throw err;
  }
}

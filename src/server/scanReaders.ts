import Anthropic from "@anthropic-ai/sdk";
import { ZodError } from "zod";
import {
  BLANK,
  FIELD_KEYS,
  FIELD_KIND,
  parseReading,
  READER_SYSTEM,
  READER_TASK,
  READING_JSON_SCHEMA,
  type FieldReading,
  type Reading,
} from "@/domain/scanReading";
import { pdfSubject } from "./scanFiles";

/**
 * S02 · Ticket readers. Each call reads one set of pages and returns a Reading. The worker calls
 * two readers ("a" and "b") on the same pages without showing either the other's answer; code
 * then compares them.
 *
 * - "anthropic": Claude through the Anthropic API, with the API key of the company whose scan it is
 *   (each company brings its own key; see src/domain/apiKeys.ts).
 * - "fake": a test reader that answers from a fixture stored in the PDF itself. It only runs
 *   against the test databases, never against your real data.
 */

export type ReaderErrorKind =
  "timeout" | "refused" | "invalid" | "auth" | "rate" | "unavailable" | "bad_request";

export class ReaderError extends Error {
  /** What the call used and cost, when the service answered but the answer was not usable. */
  answer?: Partial<Omit<ReaderAnswer, "reading">>;
  constructor(
    message: string,
    readonly kind: ReaderErrorKind,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ReaderError";
  }
}

export interface ReaderCall {
  bytes: Buffer;
  mediaType: "application/pdf" | "image/jpeg";
  /** The file's own page numbers covered by this call. */
  firstPage: number;
  lastPage: number;
}

export interface ReaderAnswer {
  /** Pages numbered from 1 within this call. */
  reading: Reading;
  raw: unknown;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costMicroUsd: number | null;
}

export interface TicketReader {
  provider: "anthropic" | "fake";
  model: string | null;
  read(call: ReaderCall, which: "a" | "b"): Promise<ReaderAnswer>;
}

// ---------------------------------------------------------------------------
// Anthropic (Claude)
// ---------------------------------------------------------------------------

/** US dollars per million tokens, for the cost estimate. Unknown models show no cost. */
const PRICES: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  // Models a declined request may fall back to (server-side fallback).
  "claude-opus-5": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "claude-opus-4-7": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};

export function estimateCostMicroUsd(
  model: string | null,
  u: { input: number; output: number; cacheWrite?: number; cacheRead?: number },
): number | null {
  const p = model ? PRICES[model] : undefined;
  if (!p) return null;
  return Math.round(
    u.input * p.input +
      u.output * p.output +
      (u.cacheWrite ?? 0) * p.cacheWrite +
      (u.cacheRead ?? 0) * p.cacheRead,
  );
}

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export function anthropicReader(opts: {
  apiKey: string;
  model?: string;
  effort?: Effort;
  timeoutMs?: number;
}): TicketReader {
  const model = opts.model || "claude-opus-5-5";
  const client = new Anthropic({ apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 180_000, maxRetries: 2 });
  return {
    provider: "anthropic",
    model,
    async read(call, which) {
      const pages =
        call.firstPage === call.lastPage
          ? `This is page ${call.firstPage} of the uploaded file.`
          : `These are pages ${call.firstPage} to ${call.lastPage} of the uploaded file; number them from 1 in your answer.`;
      const media: Anthropic.Beta.BetaContentBlockParam =
        call.mediaType === "application/pdf"
          ? {
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: call.bytes.toString("base64") },
            }
          : {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: call.bytes.toString("base64") },
            };
      let message: Anthropic.Beta.BetaMessage;
      try {
        const stream = client.beta.messages.stream({
          model,
          max_tokens: 32000,
          // If a request is declined, the API retries it on a fallback model in the same call.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: READER_SYSTEM,
          output_config: {
            effort: opts.effort ?? "medium",
            format: {
              type: "json_schema",
              schema: READING_JSON_SCHEMA as unknown as Record<string, unknown>,
            },
          },
          messages: [
            { role: "user", content: [media, { type: "text", text: `${READER_TASK[which]} ${pages}` }] },
          ],
        });
        message = await stream.finalMessage();
      } catch (err) {
        throw toReaderError(err);
      }
      const usage = message.usage;
      const input = usage.input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      const cost = estimateCostMicroUsd(message.model, {
        input,
        output,
        cacheWrite: usage.cache_creation_input_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
      });
      const base = { model: message.model, inputTokens: input, outputTokens: output, costMicroUsd: cost };
      if (message.stop_reason === "refusal") {
        throw Object.assign(new ReaderError("The reader declined to read this file.", "refused", false), {
          answer: base,
        });
      }
      if (message.stop_reason === "max_tokens") {
        throw Object.assign(
          new ReaderError(
            "The reading was cut off: too many tickets in one go. Split the file and try again.",
            "invalid",
            false,
          ),
          { answer: base },
        );
      }
      const text = message.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw Object.assign(
          new ReaderError("The reader's answer was not in the expected form.", "invalid", true),
          {
            answer: base,
          },
        );
      }
      try {
        return { ...base, raw, reading: parseReading(raw) };
      } catch (err) {
        if (err instanceof ZodError)
          throw Object.assign(
            new ReaderError("The reader's answer was not in the expected form.", "invalid", true),
            {
              answer: { ...base, raw },
            },
          );
        throw err;
      }
    },
  };
}

function toReaderError(err: unknown): ReaderError {
  if (err instanceof ReaderError) return err;
  if (err instanceof Anthropic.APIConnectionTimeoutError)
    return new ReaderError("The reader did not answer in time.", "timeout", true);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError)
    return new ReaderError(
      "Anthropic refused the company's API key. An administrator can check it in Settings → Scanning.",
      "auth",
      false,
    );
  if (err instanceof Anthropic.RateLimitError)
    return new ReaderError("The reading service is busy (rate limit). It will try again.", "rate", true);
  if (err instanceof Anthropic.BadRequestError)
    return new ReaderError(
      `Anthropic did not accept the reading request: ${err.message}`,
      "bad_request",
      false,
    );
  if (err instanceof Anthropic.APIConnectionError || err instanceof Anthropic.InternalServerError)
    return new ReaderError(
      "The reading service could not be reached. It will try again.",
      "unavailable",
      true,
    );
  if (err instanceof Anthropic.APIError)
    return new ReaderError(
      `The reading service returned an error (${err.status ?? "unknown"}).`,
      "unavailable",
      true,
    );
  return new ReaderError(`Reading failed: ${(err as Error)?.message ?? String(err)}`, "unavailable", true);
}

// ---------------------------------------------------------------------------
// Test reader
// ---------------------------------------------------------------------------

type ShortField = string | Partial<FieldReading> | null;
interface ShortTicket {
  pages: number[];
  region?: string | null;
  fields?: Partial<Record<string, ShortField>>;
}
interface ShortReading {
  pages?: Reading["pages"];
  tickets: ShortTicket[];
}
/** Stored as JSON in the Subject of a test PDF. Pages are the file's own page numbers. */
export interface FakeFixture {
  a?: ShortReading;
  b?: ShortReading;
  both?: ShortReading;
  /** Make every call fail this way. */
  simulate?: "timeout" | "refusal" | "unavailable";
}

function expandField(key: string, f: ShortField | undefined): FieldReading {
  if (f === undefined || f === null) return BLANK;
  if (typeof f === "string") {
    const kind = FIELD_KIND[key as keyof typeof FIELD_KIND];
    return { text: f, value: kind === "text" || kind === "code" ? null : f, legibility: "clear" };
  }
  return { text: f.text ?? null, value: f.value ?? null, legibility: f.legibility ?? "clear" };
}

/** Expands a fixture reading, keeping only tickets starting in [first, last], renumbered from 1. */
export function fixtureReading(r: ShortReading, first: number, last: number): Reading {
  const shift = (p: number) => p - first + 1;
  const tickets = r.tickets
    .filter((t) => t.pages[0]! >= first && t.pages[0]! <= last)
    .map((t) => ({
      pages: t.pages.filter((p) => p <= last).map(shift),
      region: t.region ?? null,
      fields: Object.fromEntries(
        FIELD_KEYS.map((k) => [k, expandField(k, t.fields?.[k])]),
      ) as Reading["tickets"][number]["fields"],
    }));
  const pages: Reading["pages"] = [];
  for (let p = first; p <= last; p++) {
    const said = r.pages?.find((x) => x.page === p);
    pages.push(
      said
        ? { ...said, page: shift(p) }
        : {
            page: shift(p),
            content: tickets.some((t) => t.pages.includes(shift(p))) ? "tickets" : "blank",
            note: null,
          },
    );
  }
  return { pages, tickets };
}

export function fakeReader(): TicketReader {
  return {
    provider: "fake",
    model: "test-reader",
    async read(call, which) {
      let fixture: FakeFixture | null = null;
      if (call.mediaType === "application/pdf") {
        const subject = await pdfSubject(call.bytes);
        try {
          fixture = subject ? (JSON.parse(subject) as FakeFixture) : null;
        } catch {
          fixture = null;
        }
      }
      if (fixture?.simulate === "timeout")
        throw new ReaderError("The reader did not answer in time.", "timeout", true);
      if (fixture?.simulate === "refusal")
        throw new ReaderError("The reader declined to read this file.", "refused", false);
      if (fixture?.simulate === "unavailable")
        throw new ReaderError(
          "The reading service could not be reached. It will try again.",
          "unavailable",
          true,
        );
      const short = fixture?.[which] ??
        fixture?.both ?? {
          tickets: [{ pages: [call.firstPage], region: "whole page", fields: {} }],
        };
      const reading = fixtureReading(short, call.firstPage, call.lastPage);
      return {
        reading,
        raw: reading,
        model: "test-reader",
        inputTokens: 1000,
        outputTokens: 500,
        costMicroUsd: 14000,
      };
    },
  };
}

/** The test reader refuses to run against anything but the test databases. */
export function isTestDatabase(url: string | undefined): boolean {
  return /\/haulage_(e2e|test)(\?|$)/.test(url ?? "");
}

/** Makes the reader for one company's scans from that company's own API key. */
export interface ReaderSource {
  provider: "anthropic" | "fake";
  model: string;
  make(apiKey: string): TicketReader;
}

/** How the worker reads, from its environment; null (with the reason) when it does not read. */
export function readerSourceFromEnv(env: Record<string, string | undefined> = process.env): {
  source: ReaderSource | null;
  note: string;
} {
  const choice = (env.SCAN_READER ?? "anthropic").toLowerCase();
  if (choice === "fake") {
    if (!isTestDatabase(env.DATABASE_URL))
      return { source: null, note: "The test reader only runs against the test databases." };
    return {
      source: { provider: "fake", model: "test-reader", make: () => fakeReader() },
      note: "Test reader",
    };
  }
  if (choice === "none")
    return { source: null, note: "AI reading is switched off for this worker (SCAN_READER=none)." };
  const effort =
    (["low", "medium", "high", "xhigh", "max"] as const).find((e) => e === env.SCAN_EFFORT) ?? "medium";
  const model = env.SCAN_MODEL?.trim() || "claude-opus-5-5";
  const timeoutMs = Number(env.SCAN_TIMEOUT_SECONDS ?? 180) * 1000;
  return {
    source: {
      provider: "anthropic",
      model,
      make: (apiKey) => anthropicReader({ apiKey, model, effort, timeoutMs }),
    },
    note: "Claude, with each company's own API key",
  };
}

// ---------------------------------------------------------------------------
// Checking a key when an administrator saves it
// ---------------------------------------------------------------------------

export type KeyCheck =
  | { status: "accepted"; note?: string }
  | { status: "refused"; message: string }
  | { status: "not_checked"; note: string };

/** Asks Anthropic whether it accepts a key. It looks up the model only: nothing is read or billed. */
export async function checkAnthropicKey(apiKey: string, model = "claude-opus-5-5"): Promise<KeyCheck> {
  const client = new Anthropic({ apiKey, timeout: 15_000, maxRetries: 1 });
  try {
    await client.models.retrieve(model);
    return { status: "accepted" };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError)
      return {
        status: "refused",
        message:
          "Anthropic did not accept this key. Check that you copied all of it and that it has not been disabled.",
      };
    if (err instanceof Anthropic.PermissionDeniedError)
      return {
        status: "refused",
        message:
          "Anthropic recognised this key but it is not allowed to use the API. Check it in the Anthropic Console.",
      };
    if (err instanceof Anthropic.NotFoundError)
      return {
        status: "accepted",
        note: `Anthropic accepted the key, but the model ${model} is not available to this account, so reading may fail.`,
      };
    return {
      status: "not_checked",
      note: "Anthropic could not be reached to check the key, so it was saved as entered. The first scan read will show whether it works.",
    };
  }
}

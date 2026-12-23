import {
  BLANK,
  FIELD_KEYS,
  FIELD_KIND,
  type FieldKey,
  type FieldReading,
  type ReadTicket,
  type Reading,
} from "./scanReading";

/**
 * S02 · Two blind readings compared by code, field by field. A value is only suggested when both
 * readers agree, or when one reader saw something the other left blank (marked for checking).
 * When they read different things nothing is suggested and both readings are shown.
 */

export type FieldStatus = "agreed" | "unclear" | "one_reader" | "conflict" | "blank";

export interface FieldSuggestion {
  a: FieldReading | null;
  b: FieldReading | null;
  /** The suggested value (normalised where the field has a normal form), or null. */
  value: string | null;
  /** The text as written, for display. */
  text: string | null;
  status: FieldStatus;
}

export interface CombinedTicket {
  pages: number[];
  region: string | null;
  /** "both" when both readers found this ticket; otherwise which reader found it alone. */
  agreement: "both" | "only_a" | "only_b";
  fields: Record<FieldKey, FieldSuggestion>;
}

export interface CombinedPages {
  /** Pages both readers saw no ticket on (blank or something else), with their notes. */
  noTicket: Array<{ page: number; note: string | null }>;
  /** Pages where one reader found a ticket and the other did not. */
  disputed: number[];
}

/** Comparison form of a value: what must be equal for two readings to agree. */
export function canonical(key: FieldKey, r: FieldReading | null): string | null {
  if (!r || r.legibility === "blank") return null;
  const kind = FIELD_KIND[key];
  const raw = (kind === "text" || kind === "code" ? (r.text ?? r.value) : (r.value ?? r.text)) ?? null;
  if (raw === null || raw.trim() === "") return null;
  switch (kind) {
    case "code":
      return raw.toUpperCase().replace(/[^0-9A-Z]+/g, "") || null;
    case "number": {
      const n = raw.replace(/,/g, "").replace(/[^0-9.-]/g, "");
      if (!/^-?\d*\.?\d+$/.test(n)) return raw.trim().toLowerCase();
      return String(Number(n));
    }
    case "time": {
      const m = /^(\d{1,2}):?(\d{2})$/.exec(raw.trim());
      return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : raw.trim().toLowerCase();
    }
    case "date":
      return raw.trim();
    default:
      return (
        raw
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim() || null
      );
  }
}

/** The value to suggest from one reading. */
function suggestedValue(key: FieldKey, r: FieldReading): string | null {
  const kind = FIELD_KIND[key];
  if (kind === "text" || kind === "code") return r.text ?? r.value;
  return r.value; // dates, times and numbers only from a normalised value
}

export function compareField(key: FieldKey, a: FieldReading | null, b: FieldReading | null): FieldSuggestion {
  const ca = canonical(key, a);
  const cb = canonical(key, b);
  if (ca === null && cb === null) return { a, b, value: null, text: null, status: "blank" };
  if (ca === null || cb === null) {
    const seen = (ca === null ? b : a)!;
    return { a, b, value: suggestedValue(key, seen), text: seen.text, status: "one_reader" };
  }
  if (ca !== cb) return { a, b, value: null, text: null, status: "conflict" };
  const unclear = a!.legibility === "unclear" || b!.legibility === "unclear";
  return {
    a,
    b,
    value: suggestedValue(key, a!) ?? suggestedValue(key, b!),
    text: a!.text ?? b!.text,
    status: unclear ? "unclear" : "agreed",
  };
}

function overlap(x: number[], y: number[]): number {
  const s = new Set(x);
  return y.filter((p) => s.has(p)).length;
}

function pairScore(a: ReadTicket, b: ReadTicket, ia: number, ib: number): number {
  const shared = overlap(a.pages, b.pages);
  if (shared === 0) return -1;
  let score = 1;
  if (shared === a.pages.length && shared === b.pages.length) score += 2;
  const ta = canonical("ticket_number", a.fields.ticket_number);
  const tb = canonical("ticket_number", b.fields.ticket_number);
  if (ta && ta === tb) score += 4;
  const ua = canonical("truck_number", a.fields.truck_number);
  const ub = canonical("truck_number", b.fields.truck_number);
  if (ua && ua === ub) score += 1;
  if (a.region && b.region && a.region.trim().toLowerCase() === b.region.trim().toLowerCase()) score += 1;
  if (ia === ib) score += 0.5;
  return score;
}

function emptyFields(): Record<FieldKey, FieldReading> {
  return Object.fromEntries(FIELD_KEYS.map((k) => [k, BLANK])) as Record<FieldKey, FieldReading>;
}

/**
 * Pairs the tickets the two readers found (same pages, then the same ticket number, truck and
 * position), and compares each pair field by field. A ticket only one reader found is kept, with
 * every value marked as seen by one reader. Pass `b` as null when only one reading succeeded.
 */
export function combineReadings(
  a: Reading,
  b: Reading | null,
): { tickets: CombinedTicket[]; pages: CombinedPages } {
  const ticketsA = a.tickets;
  const ticketsB = b?.tickets ?? [];
  const pairs: Array<{ ia: number; ib: number; score: number }> = [];
  // Index of each ticket among those starting on the same page, to break ties by position.
  const posIndex = (list: ReadTicket[]) =>
    list.map((t, i) => list.slice(0, i).filter((u) => u.pages[0] === t.pages[0]).length);
  const pa = posIndex(ticketsA);
  const pb = posIndex(ticketsB);
  ticketsA.forEach((ta, ia) =>
    ticketsB.forEach((tb, ib) => {
      const score = pairScore(ta, tb, pa[ia]!, pb[ib]!);
      if (score > 0) pairs.push({ ia, ib, score });
    }),
  );
  pairs.sort((x, y) => y.score - x.score || x.ia - y.ia || x.ib - y.ib);
  const usedA = new Map<number, number>();
  const usedB = new Set<number>();
  for (const p of pairs) {
    if (usedA.has(p.ia) || usedB.has(p.ib)) continue;
    usedA.set(p.ia, p.ib);
    usedB.add(p.ib);
  }

  const out: Array<CombinedTicket & { order: [number, number] }> = [];
  ticketsA.forEach((ta, ia) => {
    const ib = usedA.get(ia);
    const tb = ib === undefined ? null : ticketsB[ib]!;
    const pages = tb ? [...new Set([...ta.pages, ...tb.pages])].sort((x, y) => x - y) : [...ta.pages];
    const fieldsB = tb?.fields ?? (b ? emptyFields() : null);
    out.push({
      pages,
      region: ta.region ?? tb?.region ?? null,
      agreement: tb ? "both" : "only_a",
      fields: Object.fromEntries(
        FIELD_KEYS.map((k) => {
          const f = tb
            ? compareField(k, ta.fields[k], tb.fields[k])
            : { ...compareField(k, ta.fields[k], null), b: fieldsB?.[k] ?? null };
          return [k, f];
        }),
      ) as Record<FieldKey, FieldSuggestion>,
      order: [pages[0]!, pa[ia]!],
    });
  });
  ticketsB.forEach((tb, ib) => {
    if (usedB.has(ib)) return;
    out.push({
      pages: [...tb.pages].sort((x, y) => x - y),
      region: tb.region,
      agreement: "only_b",
      fields: Object.fromEntries(
        FIELD_KEYS.map((k) => [k, { ...compareField(k, null, tb.fields[k]), a: null }]),
      ) as Record<FieldKey, FieldSuggestion>,
      order: [tb.pages[0]!, pb[ib]!],
    });
  });
  out.sort((x, y) => x.order[0] - y.order[0] || x.order[1] - y.order[1]);

  // Pages: what each reader said each page holds.
  const contentA = new Map(a.pages.map((p) => [p.page, p]));
  const contentB = new Map((b?.pages ?? []).map((p) => [p.page, p]));
  const ticketPagesA = new Set(ticketsA.flatMap((t) => t.pages));
  const ticketPagesB = new Set(ticketsB.flatMap((t) => t.pages));
  const allPages = [
    ...new Set([...contentA.keys(), ...contentB.keys(), ...ticketPagesA, ...ticketPagesB]),
  ].sort((x, y) => x - y);
  const noTicket: CombinedPages["noTicket"] = [];
  const disputed: number[] = [];
  for (const page of allPages) {
    const hasA = ticketPagesA.has(page);
    const hasB = b ? ticketPagesB.has(page) : hasA;
    if (!hasA && !hasB)
      noTicket.push({ page, note: contentA.get(page)?.note ?? contentB.get(page)?.note ?? null });
    else if (hasA !== hasB) disputed.push(page);
  }

  return {
    tickets: out.map(({ order: _order, ...t }) => t),
    pages: { noTicket, disputed },
  };
}

/** Moves a reading of pages 1..n of a chunk to the file's own page numbers. */
export function offsetReading(r: Reading, firstPage: number): Reading {
  const shift = (p: number) => p + firstPage - 1;
  return {
    pages: r.pages.map((p) => ({ ...p, page: shift(p.page) })),
    tickets: r.tickets.map((t) => ({ ...t, pages: t.pages.map(shift) })),
  };
}

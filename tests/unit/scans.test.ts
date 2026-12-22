import { describe, expect, it } from "vitest";
import { canonical, combineReadings, compareField, offsetReading } from "@/domain/scanCompare";
import { nameKey, unitCodeFor, unitKey } from "@/domain/scanMatching";
import {
  BLANK,
  FIELD_KEYS,
  parseReading,
  READER_SYSTEM,
  READING_JSON_SCHEMA,
  type FieldReading,
  type Reading,
} from "@/domain/scanReading";
import { canonicalTicket } from "@/domain/scanWorker";
import { pageGroupId, pagesLabel } from "@/domain/scans";
import { parsePageGroups } from "@/server/scanFiles";
import {
  estimateCostMicroUsd,
  fixtureReading,
  isTestDatabase,
  readerSourceFromEnv,
} from "@/server/scanReaders";

const clear = (text: string, value: string | null = text): FieldReading => ({
  text,
  value,
  legibility: "clear",
});

function ticket(
  pages: number[],
  fields: Partial<Record<(typeof FIELD_KEYS)[number], FieldReading>>,
  region?: string,
) {
  return {
    pages,
    region: region ?? null,
    fields: Object.fromEntries(
      FIELD_KEYS.map((k) => [k, fields[k] ?? BLANK]),
    ) as Reading["tickets"][number]["fields"],
  };
}

describe("comparing two readings field by field (S02)", () => {
  it("treats the same code written differently as agreement", () => {
    expect(canonical("ticket_number", clear("A-1042"))).toBe("A1042");
    const f = compareField("ticket_number", clear("A-1042"), clear("a 1042"));
    expect(f.status).toBe("agreed");
    expect(f.value).toBe("A-1042");
  });

  it("suggests nothing when the readers disagree", () => {
    const f = compareField("quantity", clear("12.5"), clear("17.5"));
    expect(f.status).toBe("conflict");
    expect(f.value).toBeNull();
  });

  it("keeps a value both read but one found hard to read as unclear", () => {
    const f = compareField("quantity", clear("12.50", "12.5"), {
      text: "12.5",
      value: "12.5",
      legibility: "unclear",
    });
    expect(f.status).toBe("unclear");
  });

  it("marks a value only one reader saw", () => {
    const f = compareField("truck_number", clear("08"), BLANK);
    expect(f.status).toBe("one_reader");
    expect(f.value).toBe("08");
  });

  it("never suggests a date or time from text alone", () => {
    const f = compareField("service_date", { text: "03/04/26", value: null, legibility: "clear" }, BLANK);
    expect(f.status).toBe("one_reader");
    expect(f.value).toBeNull();
    expect(canonical("start_time", clear("7:05", "07:05"))).toBe("07:05");
  });
});

describe("pairing tickets between the readers", () => {
  it("pairs two tickets on one sheet by ticket number, whatever order each reader listed them", () => {
    const a: Reading = {
      pages: [{ page: 1, content: "tickets", note: null }],
      tickets: [
        ticket([1], { ticket_number: clear("T-1") }, "top"),
        ticket([1], { ticket_number: clear("T-2") }, "bottom"),
      ],
    };
    const b: Reading = {
      pages: [{ page: 1, content: "tickets", note: null }],
      tickets: [ticket([1], { ticket_number: clear("T-2") }), ticket([1], { ticket_number: clear("T-1") })],
    };
    const c = combineReadings(a, b);
    expect(c.tickets).toHaveLength(2);
    expect(c.tickets.map((t) => t.agreement)).toEqual(["both", "both"]);
    expect(c.tickets.map((t) => t.fields.ticket_number.value)).toEqual(["T-1", "T-2"]);
  });

  it("keeps a ticket only one reader found, and says which pages are disputed", () => {
    const a: Reading = {
      pages: [
        { page: 1, content: "tickets", note: null },
        { page: 2, content: "tickets", note: null },
      ],
      tickets: [ticket([1], { ticket_number: clear("T-1") }), ticket([2], { ticket_number: clear("T-9") })],
    };
    const b: Reading = {
      pages: [
        { page: 1, content: "tickets", note: null },
        { page: 2, content: "blank", note: "Back of a ticket" },
      ],
      tickets: [ticket([1], { ticket_number: clear("T-1") })],
    };
    const c = combineReadings(a, b);
    expect(c.tickets.map((t) => t.agreement)).toEqual(["both", "only_a"]);
    expect(c.pages.disputed).toEqual([2]);
  });

  it("works with a single reading", () => {
    const a: Reading = { pages: [], tickets: [ticket([3], { ticket_number: clear("T-3") })] };
    const c = combineReadings(a, null);
    expect(c.tickets[0]!.agreement).toBe("only_a");
    expect(c.tickets[0]!.fields.ticket_number.status).toBe("one_reader");
  });

  it("moves a chunk's page numbers back to the file's own pages", () => {
    const r = offsetReading(
      { pages: [{ page: 1, content: "tickets", note: null }], tickets: [ticket([1, 2], {})] },
      9,
    );
    expect(r.tickets[0]!.pages).toEqual([9, 10]);
    expect(r.pages[0]!.page).toBe(9);
  });
});

describe("matching what is written to the company's records", () => {
  it("only maps units that are written out; a bare T or tons is left for a person", () => {
    expect(unitCodeFor("tonnes")).toEqual({ code: "t", ambiguous: false });
    expect(unitCodeFor("Hrs.")).toEqual({ code: "h", ambiguous: false });
    expect(unitCodeFor("loads")).toEqual({ code: "load", ambiguous: false });
    expect(unitCodeFor("short tons")).toEqual({ code: "ton", ambiguous: false });
    expect(unitCodeFor("T")).toEqual({ code: null, ambiguous: true });
    expect(unitCodeFor("tons")).toEqual({ code: null, ambiguous: true });
    expect(unitCodeFor("")).toEqual({ code: null, ambiguous: false });
  });

  it("reads truck numbers and company names the way the register does", () => {
    expect(unitKey("Truck #007")).toBe("7");
    expect(unitKey("unit 12-B")).toBe("12B");
    expect(nameKey("Sample Paving Co.")).toBe(nameKey("SAMPLE PAVING"));
  });
});

describe("splitting a PDF into tickets by hand", () => {
  it("reads page lists, with a page listed twice holding two tickets", () => {
    expect(parsePageGroups("1-2, 3, 3", 3)).toEqual([[1, 2], [3], [3]]);
    expect(parsePageGroups("4", 3)).toMatch(/outside pages 1 to 3/);
    expect(parsePageGroups("2-1", 3)).toMatch(/outside/);
    expect(parsePageGroups("one", 3)).toMatch(/not a page/);
    expect(parsePageGroups(" ", 3)).toMatch(/Enter the pages/);
  });

  it("labels pages and groups each page the same way every time", () => {
    expect(pagesLabel([3])).toBe("page 3");
    expect(pagesLabel([4, 5, 6])).toBe("pages 4–6");
    expect(pagesLabel([1, 3])).toBe("pages 1, 3");
    const id = pageGroupId("00000000-0000-4000-8000-000000000001", 2);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(pageGroupId("00000000-0000-4000-8000-000000000001", 2)).toBe(id);
    expect(pageGroupId("00000000-0000-4000-8000-000000000001", 3)).not.toBe(id);
  });

  it("recognises a ticket already drafted when a scan is read again", () => {
    expect(canonicalTicket([2, 1], "a-10")).toEqual({ pages: "1,2", number: "A10" });
    expect(canonicalTicket([1], null)).toEqual({ pages: "1", number: null });
  });
});

describe("the answer format sent to Anthropic", () => {
  type Node = Record<string, unknown>;
  function walk(node: unknown, visit: (n: Node) => void) {
    if (!node || typeof node !== "object") return;
    visit(node as Node);
    for (const v of Object.values(node)) walk(v, visit);
  }

  it("has no field that may be a string or null (the API allows at most 16)", () => {
    let unions = 0;
    walk(READING_JSON_SCHEMA, (n) => {
      if ("anyOf" in n || "oneOf" in n || Array.isArray(n.type) || n.type === "null") unions += 1;
    });
    expect(unions).toBe(0);
  });

  it("requires every property and allows no others", () => {
    walk(READING_JSON_SCHEMA, (n) => {
      if (n.type !== "object") return;
      expect(n.additionalProperties).toBe(false);
      expect([...(n.required as string[])].sort()).toEqual(Object.keys(n.properties as Node).sort());
    });
  });

  it("describes a ticket's fields once, as a list, so the compiled format stays small", () => {
    // Nineteen copies of the same field description made Anthropic refuse the format as too large.
    let objects = 0;
    walk(READING_JSON_SCHEMA, (n) => {
      if (n.type === "object") objects += 1;
    });
    expect(objects).toBe(4); // the answer, a page, a ticket, a field entry
    const ticket = READING_JSON_SCHEMA.properties.tickets.items;
    expect(ticket.properties.fields.type).toBe("array");
    expect([...ticket.properties.fields.items.properties.field.enum]).toEqual(FIELD_KEYS);
    expect(READER_SYSTEM).toContain(FIELD_KEYS.join(", "));
  });

  it("reads an empty string as nothing written, and a field left out as blank", () => {
    const r = parseReading({
      pages: [{ page: 1, content: "tickets", note: "" }],
      tickets: [
        {
          pages: [1],
          region: "",
          fields: [
            { field: "ticket_issuer", text: "", value: "", legibility: "blank" },
            { field: "ticket_number", text: " 1042 ", value: "", legibility: "clear" },
            // A second entry for the same field does not replace the first.
            { field: "ticket_number", text: "9999", value: "9999", legibility: "clear" },
          ],
        },
      ],
    });
    expect(r.pages[0]!.note).toBeNull();
    expect(r.tickets[0]!.region).toBeNull();
    expect(r.tickets[0]!.fields.ticket_issuer).toEqual(BLANK);
    expect(r.tickets[0]!.fields.quantity).toEqual(BLANK);
    expect(r.tickets[0]!.fields.ticket_number).toEqual({ text: "1042", value: null, legibility: "clear" });
    expect(Object.keys(r.tickets[0]!.fields).sort()).toEqual([...FIELD_KEYS].sort());
  });

  it("refuses a field list with a field it does not know, and still reads the older form", () => {
    const ticket = (fields: unknown) => ({ pages: [], tickets: [{ pages: [1], region: "", fields }] });
    expect(() =>
      parseReading(ticket([{ field: "price", text: "$90", value: "90", legibility: "clear" }])),
    ).toThrow();
    expect(() => parseReading(ticket(["ticket_number"]))).toThrow();
    const older: Record<string, FieldReading> = Object.fromEntries(
      FIELD_KEYS.map((k) => [k, { text: null, value: null, legibility: "blank" }]),
    );
    older.truck_number = { text: "08", value: "08", legibility: "clear" };
    expect(parseReading(ticket(older)).tickets[0]!.fields.truck_number.text).toBe("08");
  });
});

describe("the readers", () => {
  it("validates the reader's answer against the expected form", () => {
    expect(() => parseReading({ pages: [], tickets: [{ pages: [1] }] })).toThrow();
  });

  it("estimates cost in millionths of a dollar, and none for an unknown model", () => {
    expect(estimateCostMicroUsd("claude-opus-5-5", { input: 10_000, output: 1_000 })).toBe(60_000);
    expect(estimateCostMicroUsd("some-other-model", { input: 10, output: 10 })).toBeNull();
  });

  it("keeps the test reader away from real data", () => {
    expect(isTestDatabase("postgres://u:p@localhost:54329/haulage_test")).toBe(true);
    expect(isTestDatabase("postgres://u:p@db:5432/haulage")).toBe(false);
    expect(
      readerSourceFromEnv({ SCAN_READER: "fake", DATABASE_URL: "postgres://u:p@db:5432/haulage" }).source,
    ).toBeNull();
    expect(
      readerSourceFromEnv({ SCAN_READER: "fake", DATABASE_URL: "postgres://u:p@db:5432/haulage_test" }).source
        ?.provider,
    ).toBe("fake");
    expect(readerSourceFromEnv({ SCAN_READER: "none" }).source).toBeNull();
  });

  it("reads with Claude by default, with the key of the company whose scan it is", () => {
    const { source, note } = readerSourceFromEnv({});
    expect(source?.provider).toBe("anthropic");
    expect(source?.model).toBe("claude-opus-5-5");
    expect(note).toMatch(/own API key/);
    // No key is needed to start: each company brings its own.
    expect(source?.make("sk-ant-api03-test-not-real").provider).toBe("anthropic");
  });

  it("the test reader keeps only tickets starting in the pages it was given", () => {
    const r = fixtureReading(
      { tickets: [{ pages: [1] }, { pages: [3, 4], fields: { ticket_number: "X-1" } }] },
      3,
      4,
    );
    expect(r.tickets).toHaveLength(1);
    expect(r.tickets[0]!.pages).toEqual([1, 2]);
    expect(r.tickets[0]!.fields.ticket_number.text).toBe("X-1");
  });
});

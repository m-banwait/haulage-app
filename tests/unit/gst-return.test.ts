import { describe, expect, it } from "vitest";
import { computeLines, emptyOutside, isNil, keepUntil, referenceKey, roundToDollars } from "@/lib/gstReturn";
import { unzip, zip } from "@/server/zip";

describe("regular-method worksheet lines (T06)", () => {
  it("March example: $1,000 sale, $130 HST, $78 ITC gives net tax $52 owing", () => {
    const l = computeLines({ salesBase: 100000, salesTax: 13000, itc: 7800, outside: emptyOutside() });
    expect([l["101"], l["101_dollars"], l["103"], l["105"], l["106"], l["108"], l["109"]]).toEqual([
      100000, 1000, 13000, 13000, 7800, 7800, 5200,
    ]);
    expect([l["113A"], l["113C"], l["114"], l["115"]]).toEqual([5200, 5200, 0, 5200]);
  });

  it("$65 of other ITCs turns it into a $13 refund on line 114", () => {
    const outside = emptyOutside();
    outside.other_itc = { base: 50000, tax: 6500, count: 1 };
    const l = computeLines({ salesBase: 100000, salesTax: 13000, itc: 7800, outside });
    expect([l["106"], l["109"], l["113C"], l["114"], l["115"]]).toEqual([14300, -1300, -1300, 1300, 0]);
  });

  it("places every outside kind on its CRA line", () => {
    const outside = emptyOutside();
    outside.other_sales = { base: 40000, tax: 5200, count: 1 };
    outside.addition = { base: 0, tax: 100, count: 1 };
    outside.bad_debt_recovery = { base: 0, tax: 200, count: 1 };
    outside.deduction = { base: 0, tax: 300, count: 1 };
    outside.bad_debt = { base: 0, tax: 400, count: 1 };
    outside.prior_itc = { base: 0, tax: 500, count: 1 };
    outside.instalment = { base: 0, tax: 1000, count: 1 };
    outside.rebate = { base: 0, tax: 50, count: 1 };
    outside.line_205 = { base: 0, tax: 70, count: 1 };
    outside.line_405 = { base: 0, tax: 30, count: 1 };
    const l = computeLines({ salesBase: 100000, salesTax: 13000, itc: 0, outside });
    expect(l["101"]).toBe(140000);
    expect(l["103"]).toBe(18200);
    expect(l["104"]).toBe(300);
    expect(l["105"]).toBe(18500);
    expect([l["106"], l["107"], l["108"]]).toEqual([500, 700, 1200]);
    expect(l["109"]).toBe(17300);
    expect([l["110"], l["111"], l["112"], l["113A"]]).toEqual([1000, 50, 1050, 16250]);
    expect([l["205"], l["405"], l["113B"], l["113C"], l["115"]]).toEqual([70, 30, 100, 16350, 16350]);
  });

  it("shows neither refund nor payment for a nil return", () => {
    const l = computeLines({ salesBase: 0, salesTax: 0, itc: 0, outside: emptyOutside() });
    expect(isNil(l)).toBe(true);
    expect([l["114"], l["115"]]).toEqual([0, 0]);
  });

  it("rounds line 101 to the nearest dollar, half away from zero", () => {
    expect([roundToDollars(100049), roundToDollars(100050), roundToDollars(-150), roundToDollars(0)]).toEqual(
      [1000, 1001, -2, 0],
    );
  });
});

describe("references and retention (T07)", () => {
  it("treats spacing and case as the same reference", () => {
    expect(referenceKey(" je 2041 ")).toBe("JE2041");
  });

  it("keeps records six years after the fiscal year the period falls in", () => {
    expect(keepUntil("2026-03-31", 12, 31, 6)).toBe("2032-12-31");
    expect(keepUntil("2026-07-31", 6, 30, 6)).toBe("2033-06-30");
    expect(keepUntil("2026-02-28", 2, 29, 6)).toBe("2032-02-29");
  });
});

describe("accountant package ZIP", () => {
  it("stores files exactly and reads them back", () => {
    const a = Buffer.from("hello");
    const b = Buffer.from([0, 1, 2, 255]);
    const out = unzip(
      zip([
        { name: "README.txt", data: a },
        { name: "evidence/x.bin", data: b },
        { name: "README.txt", data: a },
      ]),
    );
    expect(out.map((f) => f.name)).toEqual(["README.txt", "evidence/x.bin", "README-2.txt"]);
    expect(out[1]!.data.equals(b)).toBe(true);
  });
});

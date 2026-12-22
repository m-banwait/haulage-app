import { describe, expect, it } from "vitest";
import { formatCents, formatPrice, formatTaxRate, lineAmounts, sumAmounts } from "@/lib/money";

describe("invoice line amounts (T03)", () => {
  it("adds 13% HST to a $1,000 tax-exclusive line", () => {
    expect(lineAmounts("10", "100", "0.13")).toEqual({ net: 100000, tax: 13000, gross: 113000 });
  });

  it("splits a $113 tax-inclusive charge into $100 + $13", () => {
    expect(lineAmounts("1", "113", "0.13", true)).toEqual({ net: 10000, tax: 1300, gross: 11300 });
  });

  it("rounds the net to the cent first, then the tax, half a cent up", () => {
    // 3 × 14.555 = 43.665 → 43.67; 13% of 43.67 = 5.6771 → 5.68
    expect(lineAmounts("3", "14.555", "0.13")).toEqual({ net: 4367, tax: 568, gross: 4935 });
    // 0.5 × 0.01 = 0.005 → 0.01
    expect(lineAmounts("0.5", "0.01", "0")).toEqual({ net: 1, tax: 0, gross: 1 });
  });

  it("uses exact decimals for weights and hours", () => {
    // 23.4 t × $13.15 = 307.71; floating point would give 307.70999…
    expect(lineAmounts("23.4", "13.15", "0.13")).toEqual({ net: 30771, tax: 4000, gross: 34771 });
    expect(lineAmounts("9.5", "125", "0.13")).toEqual({ net: 118750, tax: 15438, gross: 134188 });
  });

  it("keeps a tax-inclusive line adding up to the agreed charge", () => {
    for (const price of ["10", "99.99", "1234.56", "0.07"]) {
      const a = lineAmounts("1", price, "0.13", true);
      expect(a.net + a.tax).toBe(a.gross);
      expect(a.gross).toBe(Math.round(Number(price) * 100));
    }
  });

  it("zero-rated and exempt lines carry no tax", () => {
    expect(lineAmounts("10", "100", "0")).toEqual({ net: 100000, tax: 0, gross: 100000 });
  });

  it("adds lines that already reconcile", () => {
    const total = sumAmounts([lineAmounts("10", "100", "0.13"), lineAmounts("8", "100", "0.13")]);
    expect(total).toEqual({ net: 180000, tax: 23400, gross: 203400 });
  });
});

describe("money display", () => {
  it("formats cents as Canadian dollars", () => {
    expect(formatCents(113000)).toBe("$1,130.00");
    expect(formatCents("-1200")).toBe("−$12.00");
    expect(formatCents(0)).toBe("$0.00");
  });

  it("shows prices with 2 decimals, or up to 4 when needed", () => {
    expect(formatPrice("125.0000")).toBe("$125.00");
    expect(formatPrice("14.5")).toBe("$14.50");
    expect(formatPrice("13.1525")).toBe("$13.1525");
    expect(formatPrice("1250")).toBe("$1,250.00");
    expect(formatPrice(null)).toBe("—");
  });

  it("shows tax rates as percentages", () => {
    expect(formatTaxRate("0.13000")).toBe("13%");
    expect(formatTaxRate("0")).toBe("0%");
  });
});

describe("typed amounts on the receipt screen (R01)", async () => {
  const { centsToInput, includedTax, parseMoneyInput, proportionOf } = await import("@/lib/money");

  it("reads dollars, commas, a $ sign and spaces the same way on screen and server", () => {
    expect(parseMoneyInput("1,000")).toBe(100000);
    expect(parseMoneyInput(" $565.00 ")).toBe(56500);
    expect(parseMoneyInput("96")).toBe(9600);
    expect(parseMoneyInput("0.5")).toBe(50);
    expect(parseMoneyInput("112.99")).toBe(11299);
    expect(parseMoneyInput("1 234.5")).toBe(123450);
    expect(parseMoneyInput("")).toBeNull();
    expect(parseMoneyInput(undefined)).toBeNull();
  });

  it("rejects negatives, extra decimals and words", () => {
    for (const bad of ["-5", "1.005", "abc", "1.2.3", "$-1", "12e3", {}]) {
      expect(parseMoneyInput(bad)).toBe("invalid");
    }
  });

  it("writes cents back for an input box", () => {
    expect(centsToInput(56500)).toBe("565.00");
    expect(centsToInput(7)).toBe("0.07");
    expect(centsToInput(35600)).toBe("356.00");
  });

  it("finds the HST inside a tax-included advance", () => {
    expect(includedTax(11300, "0.13")).toBe(1300);
    expect(includedTax(100, "0.13")).toBe(12);
    expect(includedTax(5000, "0")).toBe(0);
  });

  it("splits proportionally, half a cent up", () => {
    expect(proportionOf(5000, 1300, 11300)).toBe(575);
    expect(proportionOf(1, 1, 2)).toBe(1);
    expect(proportionOf(3, 0, 10)).toBe(0);
    expect(proportionOf(3, 5, 0)).toBe(0);
  });
});

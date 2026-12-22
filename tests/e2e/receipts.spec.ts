import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { field, signIn } from "./helpers";

// The section 9 example, loaded by scripts/e2e-fixtures.ts: two issued invoices for this customer
// with tickets PAGE3-A $565.00, PAGE3-B (brokered) $452.00, PAGE3-C $339.00 and PAGE3-D $226.00.
const CUSTOMER = "Lakeshore Test Aggregates";

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

const ticketRow = (page: Page, ticket: string) =>
  page.getByRole("row").filter({ hasText: `ticket ${ticket}` });
const applyBox = (page: Page, ticket: string) => ticketRow(page, ticket).getByRole("textbox");

test.describe.configure({ mode: "serial" });

test.describe("receipts (R01–R04, UI03)", () => {
  test("record a $1,000 EFT ticket by ticket, then move money between tickets", async ({ page }) => {
    await signIn(page);
    await page
      .getByRole("link", { name: /^Receipts/ })
      .first()
      .click();
    await page.getByRole("link", { name: "Record receipt" }).first().click();
    await expect(page.getByRole("heading", { level: 1, name: "Record receipt" })).toBeVisible();

    await field(page, "Customer").selectOption({ label: CUSTOMER });
    await expect(page.getByRole("heading", { name: `Open tickets · ${CUSTOMER}` })).toBeVisible();
    await expect(ticketRow(page, "PAGE3-D")).toBeVisible();
    const wsB = (await ticketRow(page, "PAGE3-B").getByRole("link").textContent())!.trim();
    const wsD = (await ticketRow(page, "PAGE3-D").getByRole("link").textContent())!.trim();

    await field(page, "Reference").fill("EFT 55120");
    await field(page, "Receipt amount (CAD)").fill("1,000");
    await applyBox(page, "PAGE3-A").fill("565");
    await applyBox(page, "PAGE3-B").fill("96");

    // UI03: switching the theme part-way through keeps every typed amount.
    await setTheme(page, "Dark");
    await expect(applyBox(page, "PAGE3-A")).toHaveValue("565.00");
    await expect(applyBox(page, "PAGE3-B")).toHaveValue("96.00");
    await expect(field(page, "Receipt amount (CAD)")).toHaveValue("1000.00");
    await setTheme(page, "Light");

    // Searching hides rows but keeps their amounts.
    await page.getByLabel("Find an invoice or ticket").fill("PAGE3-C");
    await expect(
      page.getByText("2 tickets with an amount are hidden by the search. The amounts are kept."),
    ).toBeVisible();
    await applyBox(page, "PAGE3-C").fill("339");
    await page.getByLabel("Find an invoice or ticket").fill("");

    const summary = page.getByRole("complementary", { name: "Receipt summary" });
    await expect(summary.locator(".totals-grand dd")).toHaveText("$0.00");
    await expect(summary).toContainText("2 tickets fully paid");
    await expect(summary).toContainText("1 partly paid");
    await expect(summary).toContainText("1 still unpaid");
    await expect(summary).toContainText(`The brokered ticket ${wsB} still has $356.00 outstanding.`);

    await page.getByRole("button", { name: "Review receipt" }).click();
    const review = page.getByRole("region", { name: "Review before posting" });
    await expect(review).toBeVisible();
    await expect(review).toContainText("$1,000.00 CAD");
    await expect(review).toContainText(`The brokered ticket ${wsB} still has $356.00 outstanding.`);
    await expect(review).toContainText("Unapplied after posting: $0.00");
    await review.getByRole("button", { name: "Post receipt" }).click();

    await expect(page.getByRole("heading", { level: 1 })).toContainText(/RC-\d{4}/);
    const number = ((await page.getByRole("heading", { level: 1 }).textContent()) ?? "").match(/RC-\d+/)![0];
    await expect(page.getByText(`${number} posted.`)).toBeVisible();
    await expect(page.getByText("$1,000.00 is applied to tickets.")).toBeVisible();
    const paid = page.getByRole("region", { name: "Tickets paid" });
    await expect(paid.getByRole("row").filter({ hasText: wsB })).toContainText("$96.00");

    // The stored customer receipt downloads as a PDF named after the receipt.
    const res = await page.request.get(page.url().replace(/\/receipts\/([^/?]+).*/, "/api/receipts/$1/pdf"));
    expect(res.status()).toBe(200);
    expect((await res.body()).subarray(0, 5).toString()).toBe("%PDF-");

    // R03: move the $96 from the broker ticket to the unpaid one, in one step.
    await page.locator("summary", { hasText: wsB }).click();
    const move = page.getByRole("form", { name: `Move money applied to ${wsB}` });
    const toD = await move.locator("option", { hasText: `${wsD} · ` }).getAttribute("value");
    await move.getByLabel("Move to").selectOption(toD!);
    await move.getByLabel(/^Reason/).fill("Customer remittance named the wrong ticket");
    await expect(move).toContainText(`${wsD} has $130.00 open`);
    page.once("dialog", (d) => d.accept());
    await move.getByRole("button", { name: "Move money" }).click();
    await expect(page.getByText(/\$96\.00 moved\. Both tickets show their new balances/)).toBeVisible();
    await expect(paid.getByRole("row").filter({ hasText: wsD })).toContainText("$96.00");
    await expect(page.getByRole("region", { name: "History" })).toContainText(/moved/i);

    // R04: the statement shows the payment and the money still open.
    await page.goto("/receipts");
    await expect(page.getByRole("link", { name: number })).toBeVisible();
    await page.getByRole("link", { name: number }).click();
    await page.getByRole("link", { name: CUSTOMER }).first().click();
    await page
      .getByRole("link", { name: /Statement/ })
      .first()
      .click();
    await expect(page.getByRole("heading", { level: 1, name: "Statement" })).toBeVisible();
    await expect(page.getByText(number).first()).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: /PDF/ }).first().click(),
    ]);
    expect(
      readFileSync((await download.path())!)
        .subarray(0, 5)
        .toString(),
    ).toBe("%PDF-");
  });

  test("a clerk has no access to receipts", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await expect(page.getByRole("link", { name: /^Receipts/ })).toHaveCount(0);
    await page.goto("/receipts");
    await expect(page.getByRole("heading", { name: "You do not have access to receipts" })).toBeVisible();
    await page.goto("/receipts/new");
    await expect(
      page.getByRole("heading", { name: "You do not have access to recording receipts" }),
    ).toBeVisible();
    const res = await page.request.get("/api/export/aging");
    expect(res.status()).toBe(403);
  });
});

async function receiptPaths(page: Page) {
  // The demo receipt for Bluewater still has unapplied money, so it can be applied.
  await page.goto("/receipts?view=unapplied");
  const receipt = await page.locator("tbody tr a[href^='/receipts/']").first().getAttribute("href");
  await page.goto(receipt!);
  const customer = await page.locator("main a[href^='/customers/']").first().getAttribute("href");
  await page.goto("/invoices?view=issued");
  const invoice = await page.locator("tbody tr a[href^='/invoices/']").first().getAttribute("href");
  await page.goto("/fleet");
  const truck = await page.locator("tbody a[href^='/fleet/']").first().getAttribute("href");
  return {
    receipt: receipt!,
    apply: `${receipt!}/apply`,
    customer: customer!,
    statement: `${customer!}/statement`,
    invoice: invoice!,
    truck: `${truck!}?tab=collections`,
  };
}

test.describe("receipts accessibility and screenshots", () => {
  for (const theme of ["Light", "Dark"] as const) {
    test(`no serious WCAG 2.2 AA issues on receipt pages (${theme})`, async ({ page }) => {
      await signIn(page);
      await setTheme(page, theme);
      const p = await receiptPaths(page);
      const problems: string[] = [];
      for (const path of [
        "/receipts",
        "/receipts?view=unapplied",
        "/receipts/new",
        p.receipt,
        p.apply,
        p.customer,
        p.statement,
        p.invoice,
        p.truck,
        "/reports?tab=receipts",
        "/settings/receipts",
        "/",
      ]) {
        await page.goto(path);
        if (path === "/receipts/new") {
          await field(page, "Customer").selectOption({ label: CUSTOMER });
          await expect(ticketRow(page, "PAGE3-D")).toBeVisible();
          // Ticket A is paid by the first test; B still has money open.
          await applyBox(page, "PAGE3-B").fill("abc");
        }
        const r = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
          .analyze();
        for (const v of r.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) {
          problems.push(`${path}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target.join(" ")}`);
        }
      }
      await setTheme(page, "Light");
      expect(problems).toEqual([]);
    });
  }

  test("receipt screenshots at 1440, 1024, 768 and 390 px in both themes", async ({ page }) => {
    await signIn(page);
    const p = await receiptPaths(page);
    for (const theme of ["Light", "Dark"] as const) {
      await setTheme(page, theme);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/receipts/new");
        await field(page, "Customer").selectOption({ label: CUSTOMER });
        await expect(ticketRow(page, "PAGE3-D")).toBeVisible();
        await field(page, "Receipt amount (CAD)").fill("1000");
        await applyBox(page, "PAGE3-B").fill("452");
        await page.screenshot({
          path: `test-results/screenshots/receipt-entry-${theme.toLowerCase()}-${width}.png`,
        });
        for (const [name, path] of [
          ["receipts", "/receipts"],
          ["receipt", p.receipt],
          ["statement", p.statement],
          ["aging", "/reports?tab=receipts"],
        ] as const) {
          await page.goto(path);
          await page.screenshot({
            path: `test-results/screenshots/${name}-${theme.toLowerCase()}-${width}.png`,
          });
        }
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, "Light");
  });
});

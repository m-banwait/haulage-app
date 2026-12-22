import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { field, signIn } from "./helpers";

// The demo company (src/demo/seed.ts) has draft driver and broker bills from older work that
// customers paid in full, one driver bill already approved and paid (DB-1001), two held tickets
// for a driver with no GST/HST status, and the broker's own invoice DEMO-INV-4471 for review.

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

const billsTable = (page: Page) => page.getByRole("table").filter({ hasText: "Pay period" }).first();
const views = (page: Page) => page.getByRole("navigation", { name: "Which bills" });

test.describe.configure({ mode: "serial" });

test.describe("driver and broker bills (B01–B05, UI04)", () => {
  test("approve a draft driver bill, open its pay statement and record the payment", async ({ page }) => {
    await signIn(page);
    await page
      .getByRole("link", { name: /^Driver bills/ })
      .first()
      .click();
    await expect(page.getByRole("heading", { level: 1, name: "Driver bills" })).toBeVisible();
    await expect(billsTable(page).getByRole("link", { name: "DB-1001" })).toHaveCount(0); // paid: not "open"
    await views(page).getByRole("link", { name: "Paid" }).click();
    await expect(billsTable(page).getByRole("link", { name: "DB-1001" })).toBeVisible();

    await views(page).getByRole("link", { name: "Drafts" }).click();
    await billsTable(page).getByRole("link", { name: "Draft" }).first().click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Draft driver bill");
    await expect(page.getByRole("heading", { name: "Tickets on this bill" })).toBeVisible();

    await page.getByRole("button", { name: /^Approve \$/ }).click();
    await expect(page.getByText(/DB-\d{4} approved\./)).toBeVisible();
    const number = ((await page.getByRole("heading", { level: 1 }).textContent()) ?? "").match(/DB-\d+/)![0];
    expect(number).not.toBe("DB-1001");

    // The stored pay statement is a PDF.
    const id = page.url().split("/bills/")[1]!.split("?")[0]!;
    const pdf = await page.request.get(`/api/bills/${id}/pdf`);
    expect(pdf.status()).toBe(200);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

    // B04: recording the payment made outside the app.
    await field(page, "How it was paid").selectOption({ label: "EFT" });
    await field(page, "Cheque or transfer reference").fill("EFT-OUT 7781");
    await page.getByRole("button", { name: "Mark paid" }).click();
    await expect(page.getByText("Payment recorded.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Payment record" })).toBeVisible();
  });

  test("claim the input tax credit on the broker's own invoice", async ({ page }) => {
    await signIn(page);
    await page.goto("/bills/broker?tab=supplier");
    await page.getByRole("link", { name: "DEMO-INV-4471" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("DEMO-INV-4471");
    await page.getByRole("button", { name: /^Claim \$/ }).click();
    await expect(page.getByText("Input tax credit claimed.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Claim \$/ })).toHaveCount(0);
  });

  test("held tickets show why they cannot go on a bill", async ({ page }) => {
    await signIn(page);
    await page.goto("/bills/driver?tab=holds");
    await expect(page.getByText(/GST\/HST registration on .* is not recorded/).first()).toBeVisible();
  });

  test("a clerk has no access to bills", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await expect(page.getByRole("link", { name: /^Driver bills/ })).toHaveCount(0);
    await page.goto("/bills/driver");
    await expect(page.getByRole("heading", { name: "You do not have access to driver bills" })).toBeVisible();
    await page.goto("/bills/supplier-invoices/new");
    await expect(
      page.getByRole("heading", { name: "You do not have access to recording supplier invoices" }),
    ).toBeVisible();
  });
});

async function billPaths(page: Page) {
  await page.goto("/bills/driver?view=all");
  const paid = await billsTable(page).getByRole("link", { name: "DB-1001" }).getAttribute("href");
  const draft = await billsTable(page).getByRole("link", { name: "Draft" }).first().getAttribute("href");
  await page.goto("/bills/broker?tab=supplier");
  const supplier = await page.getByRole("link", { name: "DEMO-INV-4471" }).getAttribute("href");
  const ws = await (async () => {
    await page.goto(paid!);
    return page.locator("main a[href^='/workslips/']").first().getAttribute("href");
  })();
  const driver = await page.locator("main a[href^='/drivers/']").first().getAttribute("href");
  const truck = await (async () => {
    await page.goto(ws!);
    return page.locator("main a[href^='/fleet/']").first().getAttribute("href");
  })();
  return {
    paid: paid!,
    draft: draft!,
    supplier: supplier!,
    workslip: ws!,
    driver: driver!,
    truck: `${truck!}?tab=costs`,
  };
}

test.describe("bills accessibility and screenshots", () => {
  for (const theme of ["Light", "Dark"] as const) {
    test(`no serious WCAG 2.2 AA issues on bill pages (${theme})`, async ({ page }) => {
      await signIn(page);
      await setTheme(page, theme);
      const p = await billPaths(page);
      const problems: string[] = [];
      for (const path of [
        "/bills/driver",
        "/bills/driver?tab=waiting",
        "/bills/driver?tab=holds",
        "/bills/driver?tab=exceptions",
        "/bills/broker?tab=supplier",
        "/bills/supplier-invoices/new",
        p.draft,
        p.paid,
        p.supplier,
        p.workslip,
        p.driver,
        p.truck,
        "/reports?tab=bills",
        "/settings/bills",
        "/",
      ]) {
        await page.goto(path);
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

  test("bill screenshots at 1440, 1024, 768 and 390 px in both themes", async ({ page }) => {
    await signIn(page);
    const p = await billPaths(page);
    for (const theme of ["Light", "Dark"] as const) {
      await setTheme(page, theme);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [name, path] of [
          ["driver-bills", "/bills/driver"],
          ["bill-draft", p.draft],
          ["bill-paid", p.paid],
          ["supplier-invoice", p.supplier],
          ["truck-costs", p.truck],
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

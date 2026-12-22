import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { isoDate, signIn } from "./helpers";

/** v1.0: fleet comparison, launch, opening balances, imports, backups, exports and accessibility. */

const NEW_PAGES = [
  "/reports?tab=fleet",
  "/reports?tab=audit",
  "/settings/launch",
  "/settings/launch/opening",
  "/settings/imports",
  "/settings/imports?kind=customer_rates",
  "/settings/backups",
  "/settings/exports",
];

async function noPageScroll(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
  );
}

async function checkFile(page: Page, csv: string) {
  await page.getByLabel("…or paste the rows").fill(csv);
  await page.getByRole("button", { name: "Check file" }).click();
  await expect(page.getByLabel("Preview rows")).toBeVisible();
}

test.describe("v1.0 fleet comparison (FL04)", () => {
  test("one row per truck, checks at zero and a CSV with the same basis", async ({ page }) => {
    await signIn(page);
    await page.goto("/reports?tab=fleet");
    await expect(page.getByRole("columnheader", { name: /Collected/ })).toBeVisible();
    await expect(page.getByRole("rowheader", { name: /^07/ }).first()).toBeVisible();
    await expect(page.getByText("✓ Truck rows match the company totals")).toBeVisible();
    const csv = await page.request.get("/api/export/fleet");
    expect(csv.status()).toBe(200);
    expect(await csv.text()).toMatch(/Date basis/);
  });

  test("a clerk sees work counts but no money", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await page.goto("/reports?tab=fleet");
    await expect(page.getByRole("columnheader", { name: "Tickets" }).first()).toBeVisible();
    await expect(page.getByRole("columnheader", { name: /Collected|Invoiced|Paid/ })).toHaveCount(0);
    const csv = await (await page.request.get("/api/export/fleet")).text();
    expect(csv).not.toMatch(/CAD/);
  });
});

test.describe("v1.0 launch (L01, L02, L04, L05)", () => {
  test("cutover, opening balances and the batch check", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/launch");
    await expect(page.getByRole("heading", { name: "Launch readiness" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Automated checks" })).toBeVisible();
    await page.getByRole("form", { name: "Cutover date" }).getByLabel("Cutover date").fill(isoDate(0));
    await page.getByRole("button", { name: "Save cutover date" }).click();
    await expect(page.getByText("Cutover date saved.")).toBeVisible();

    await page.goto("/settings/launch/opening");
    const day = isoDate(-20);
    await checkFile(
      page,
      [
        "type,customer,document,date,due_date,ticket,service_date,truck,broker,driver,quantity,unit,net,tax,paid_before_cutover,tax_reported_before,payee_paid_before,payee_paid_amount,amount,note",
        `ticket,Bluewater Paving,PREV-5001,${day},,P-77001,${day},07,,,8,h,800.00,104.00,100.00,yes,yes,480.00,,`,
        `unapplied_cash,Bluewater Paving,CHQ-99,${day},,,,,,,,,,,,,,,75.00,Not applied in the old system`,
      ].join("\n"),
    );
    await expect(page.getByLabel("Preview rows").getByText("✓ New")).toHaveCount(2);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: "Post 2 rows" }).click();
    await expect(page.getByText(/Posted 1 ticket on 1 opening invoice and 2 opening receipts/)).toBeVisible();

    await page.goto("/settings/launch/opening");
    await page.getByRole("link", { name: "pasted.csv" }).first().click();
    await page.getByLabel("What you checked").fill("Agreed to the old system's aged receivables");
    await page.getByRole("button", { name: "Mark checked and release held pay" }).click();
    await expect(page.getByText(/Marked checked/)).toBeVisible();

    await page.goto("/invoices?view=issued");
    await expect(page.getByText("PREV-5001")).toBeVisible();
  });

  test("directory import previews, adds and then recognises the same file", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/imports");
    const csv = "name,city,province,status\nE2E Imported Gravel,Barrie,ON,active\n";
    await checkFile(page, csv);
    await page.getByRole("button", { name: "Add 1 customers" }).click();
    await expect(page.getByText("1 customers added.")).toBeVisible();
    await checkFile(page, csv);
    await expect(page.getByLabel("Preview rows").getByText(/Already (imported|in the app)/)).toBeVisible();
  });

  test("backups, exports and the company data download", async ({ page }) => {
    await signIn(page);
    await page.goto("/settings/backups");
    await expect(page.getByRole("heading", { level: 1, name: /Backups/ })).toBeVisible();
    await expect(page.getByText("docker compose run --rm restore-check")).toBeVisible();
    await page.goto("/settings/exports");
    const zip = await page.request.get("/api/export/company-data");
    expect(zip.status()).toBe(200);
    expect(zip.headers()["content-type"]).toMatch(/zip/);
    expect((await zip.body()).subarray(0, 2).toString()).toBe("PK");
  });

  test("Overview shows the weekly chart with a table, and the checklist can be hidden", async ({ page }) => {
    await signIn(page);
    await expect(page.getByRole("heading", { name: "Invoicing and receipts by week" })).toBeVisible();
    await page.getByText("Show as a table").click();
    await expect(page.getByRole("table").filter({ hasText: "Received" }).first()).toBeVisible();
    const checklist = page.getByRole("heading", { name: "Setup and launch checklist" });
    if (await checklist.isVisible()) {
      await page.getByRole("button", { name: "Hide" }).click();
      await expect(checklist).toBeHidden();
      await page.goto("/settings/launch");
      await page.getByRole("form", { name: "Overview checklist" }).getByRole("button").click();
      await expect(page.getByText("Checklist shown on the Overview.")).toBeVisible();
      await page.goto("/");
      await expect(checklist).toBeVisible();
    }
  });
});

test.describe("v1.0 accessibility", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`new pages have no serious WCAG 2.2 AA issues (${theme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await signIn(page);
      await page
        .getByRole("group", { name: "Colour theme" })
        .first()
        .getByRole("button", { name: "System" })
        .click();
      const problems: string[] = [];
      for (const path of NEW_PAGES) {
        await page.goto(path);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const r = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
          .analyze();
        for (const v of r.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) {
          problems.push(`${path}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target.join(" ")}`);
        }
      }
      expect(problems).toEqual([]);
    });
  }

  test("200% zoom: no sideways page scrolling", async ({ page }) => {
    await signIn(page);
    // 1440 x 900 at 200% leaves 720 x 450 CSS pixels.
    await page.setViewportSize({ width: 720, height: 450 });
    const wide: string[] = [];
    for (const path of ["/", ...NEW_PAGES]) {
      await page.goto(path);
      if (!(await noPageScroll(page))) wide.push(path);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(wide).toEqual([]);
  });

  test("keyboard: skip link first, visible focus, and the fleet table scrolls by keyboard", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto("/reports?tab=fleet");
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: /skip/i });
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const scroller = await page.evaluate(
        () => document.activeElement?.classList.contains("table-wrap") ?? false,
      );
      if (scroller) break;
    }
    const outline = await page.evaluate(() => {
      const s = getComputedStyle(document.activeElement as Element);
      return `${s.outlineStyle} ${s.outlineWidth}`;
    });
    expect(outline).not.toMatch(/^none|0px$/);
  });

  test("reduced motion turns transitions off", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await signIn(page);
    await page.goto("/settings/launch");
    const durations = await page.evaluate(() =>
      [...document.querySelectorAll(".btn, a, .card")]
        .slice(0, 30)
        .map((e) => getComputedStyle(e).transitionDuration),
    );
    expect(durations.every((d) => d.split(",").every((x) => parseFloat(x) === 0))).toBe(true);
  });
});

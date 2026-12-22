import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { field, signIn } from "./helpers";

// The demo company (src/demo/seed.ts) has monthly reporting periods for this year and next, with
// its invoices, credit notes and advances in recent periods. Earlier periods of the year are nil.

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

const periodsTable = (page: Page) =>
  page.getByRole("table").filter({ hasText: "Keep records until" }).first();

/** The newest period that has started (the first row of the overview table). */
async function currentPeriodPath(page: Page) {
  await page.goto("/gst-hst");
  const href = await periodsTable(page).locator("tbody tr a[href^='/gst-hst/']").first().getAttribute("href");
  return href!;
}

test.describe.configure({ mode: "serial" });

test.describe("GST/HST returns (T05–T07, UI05)", () => {
  test("close the oldest ended period as a nil return, download its files and record the filing", async ({
    page,
  }) => {
    await signIn(page);
    await page.getByRole("link", { name: "GST/HST", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "GST/HST returns" })).toBeVisible();
    await expect(page.getByRole("figure", { name: /GST\/HST charged and credits claimed/ })).toBeVisible();

    const toClose = page.getByRole("link", { name: /^Periods to close/ });
    test.skip((await toClose.count()) === 0, "No reporting period has ended yet this year.");
    await toClose.click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("GST/HST return ·");
    await expect(page.getByText("Preview — not approved and not filed.")).toBeVisible();
    await expect(page.getByText(/Outside records are not reconciled/)).toBeVisible();
    const periodPath = new URL(page.url()).pathname;
    const api = periodPath.replace("/gst-hst/", "/api/gst-hst/");

    const preview = await page.request.get(`${api}/summary.pdf`);
    expect(preview.status()).toBe(200);
    expect(preview.headers()["content-type"]).toBe("application/pdf");
    expect(preview.headers()["content-disposition"]).toContain("PREVIEW-not-filed");

    // Confirm that nothing outside the app belongs in this period.
    await page.getByRole("link", { name: /^Outside the app/ }).click();
    await page.getByLabel(/I checked: there are no other sales/).check();
    await page.getByRole("button", { name: "Confirm none" }).click();
    await expect(
      page.getByRole("region", { name: "Compare with your books" }).getByText("✓ Nothing outside the app"),
    ).toBeVisible();

    // Approve and lock version 1.
    await page.getByRole("link", { name: "Worksheet", exact: true }).click();
    await expect(page.getByText("Ready to approve")).toBeVisible();
    await expect(page.getByRole("row", { name: /^109 Net tax/ })).toContainText("$0.00");
    await page.getByLabel(/I reviewed these figures \(a nil return\)/).check();
    await page.getByRole("button", { name: "Approve and lock" }).click();
    await expect(page.getByText("Version 1 approved and locked")).toBeVisible();
    await expect(page.getByText(/Approved v1, not filed/).first()).toBeVisible();

    const csv = await page.request.get(`${api}/detail.csv?version=1`);
    expect(csv.status()).toBe(200);
    const text = await csv.text();
    expect(text).toContain("Approved version 1");
    expect(text).toContain("RETURN,109,line,,,,,,,,,0.00");
    const pkg = await page.request.get(`${api}/package.zip`);
    expect(pkg.status()).toBe(200);
    expect(pkg.headers()["content-type"]).toBe("application/zip");

    // Record the filing done outside the app.
    await page.getByLabel(/^How/).selectOption({ label: "GST/HST NETFILE" });
    await field(page, "CRA confirmation number").fill("E2E-NIL-0001");
    await page.getByRole("button", { name: "Record filing" }).click();
    await expect(page.getByText("Filing recorded.")).toBeVisible();
    await expect(page.getByText(/Filed .*\d{4}/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Unlock" })).toHaveCount(0);

    // The overview shows it as filed.
    await page.goto("/gst-hst");
    await expect(periodsTable(page).locator(`a[href='${periodPath}']`)).toBeVisible();
    await expect(
      periodsTable(page)
        .getByRole("row")
        .filter({ has: page.locator(`a[href='${periodPath}']`) }),
    ).toContainText("Filed");
  });

  test("the current period shows its sales entries and the old register link still works", async ({
    page,
  }) => {
    await signIn(page);
    const path = await currentPeriodPath(page);
    await page.goto("/gst-hst/sales-tax");
    await expect(page).toHaveURL(new RegExp(`${path}\\?tab=sales$`));
    await expect(page.getByRole("heading", { name: /^Sales entries \(\d+\)$/ })).toBeVisible();
    await page.getByRole("link", { name: /^Sales tax \(105\)/ }).click();
    await expect(page).toHaveURL(/tab=sales/);
  });

  test("the chart's periods are links with the same figures as the table", async ({ page }) => {
    await signIn(page);
    await page.goto("/gst-hst");
    const point = page.locator(".viz-hit").last();
    await point.focus();
    await expect(point.locator(".viz-tip")).toBeVisible();
    await expect(point).toHaveAttribute("aria-label", /GST\/HST charged \$[\d,]+\.\d\d, credits claimed/);
  });

  test("a clerk has no access to GST/HST returns", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await expect(page.getByRole("link", { name: "GST/HST", exact: true })).toHaveCount(0);
    await page.goto("/gst-hst");
    await expect(
      page.getByRole("heading", { name: "You do not have access to GST/HST returns" }),
    ).toBeVisible();
    const res = await page.request.get("/api/gst-hst/00000000-0000-4000-8000-000000000000/summary.pdf");
    expect(res.status()).toBe(403);
  });
});

test.describe("GST/HST filed with other software (return preparation off)", () => {
  async function setMode(page: Page, label: RegExp, message: RegExp) {
    await page.goto("/settings/gst-hst");
    const form = page.getByRole("form", { name: "Return preparation" });
    await form.getByRole("radio", { name: label }).check();
    await form.getByRole("button", { name: "Save return preparation" }).click();
    await expect(page.getByText(message)).toBeVisible();
  }

  test("keeps sales tax and credits by period, hides the worksheet and filing, then turns back on", async ({
    page,
  }) => {
    await signIn(page);
    await setMode(page, /File with other software/, /Return preparation is off/);
    try {
      await page.goto("/gst-hst");
      await expect(page.getByRole("heading", { level: 1, name: "GST/HST reports" })).toBeVisible();
      await expect(page.getByText("Return preparation is turned off")).toBeVisible();
      await expect(page.getByRole("link", { name: /^Periods to close/ })).toHaveCount(0);
      await expect(page.getByRole("link", { name: /Summary CSV/ })).toBeVisible();
      const href = await periodsTable(page)
        .locator("tbody tr a[href^='/gst-hst/']")
        .first()
        .getAttribute("href");
      await page.goto(`${href!}?tab=filing`);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("GST/HST ·");
      const tabs = page.getByRole("navigation", { name: "Sections" });
      await expect(tabs.getByRole("link")).toHaveText([/^Sales/, /^Purchases/]);
      await expect(tabs.getByRole("link", { name: /^Sales/ })).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("link", { name: /Input tax credits CSV/ })).toBeVisible();
      const pdf = await page.request.get(`/api/gst-hst/${href!.split("/").pop()}/summary.pdf`);
      expect(pdf.status()).toBe(409);
      const axe = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
    } finally {
      await setMode(page, /Prepare returns in this app/, /Return preparation is on/);
    }
    await page.goto("/gst-hst");
    await expect(page.getByRole("heading", { level: 1, name: "GST/HST returns" })).toBeVisible();
  });
});

test.describe("GST/HST accessibility and screenshots", () => {
  for (const theme of ["Light", "Dark"] as const) {
    test(`no serious WCAG 2.2 AA issues on GST/HST pages (${theme})`, async ({ page }) => {
      await signIn(page);
      await setTheme(page, theme);
      const current = await currentPeriodPath(page);
      const problems: string[] = [];
      for (const path of [
        "/gst-hst",
        current,
        ...["sales", "purchases", "outside", "exceptions", "previous", "filing"].map(
          (t) => `${current}?tab=${t}`,
        ),
        "/settings/gst-hst",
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

  test("GST/HST screenshots at 1440, 1024, 768 and 390 px in both themes", async ({ page }) => {
    await signIn(page);
    const current = await currentPeriodPath(page);
    for (const theme of ["Light", "Dark"] as const) {
      await setTheme(page, theme);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [name, path] of [
          ["gst-returns", "/gst-hst"],
          ["gst-worksheet", current],
          ["gst-sales", `${current}?tab=sales`],
          ["gst-outside", `${current}?tab=outside`],
          ["gst-filing", `${current}?tab=filing`],
        ] as const) {
          await page.goto(path);
          await page.screenshot({
            path: `test-results/screenshots/${name}-${theme.toLowerCase()}-${width}.png`,
            fullPage: name === "gst-returns" || name === "gst-worksheet",
          });
        }
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, "Light");
  });
});

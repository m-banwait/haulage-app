import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

async function startInvoice(page: Page, customer: string) {
  await page.goto("/invoices/new");
  const value = await page
    .locator('select[name="customer_id"] option', { hasText: customer })
    .first()
    .getAttribute("value");
  await page.getByLabel(/^Bill to/).selectOption(value!);
  await page.getByRole("button", { name: "Start invoice" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`Draft invoice · ${customer}`);
}

test.describe("invoicing (I01–I04, T05, UI02)", () => {
  test("build, review, issue, download, deliver, credit and replace an invoice", async ({ page }) => {
    await signIn(page);
    await startInvoice(page, "Copperleaf Construction");

    // I01: tick two approved tickets; the running total shows before they are added.
    const boxes = page.getByRole("checkbox", { name: /^Select WS-/ });
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    await expect(page.locator(".picker-sum")).toContainText("2 selected");
    await page.getByRole("button", { name: "Add 2 to invoice" }).click();
    await expect(page.getByText("2 tickets added and reserved for this invoice.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tickets on this invoice (2)" })).toBeVisible();
    await expect(page.getByText("✓ Ready to review")).toBeVisible();

    // UI02: review shows the document and a distinct Issue step.
    await page.getByRole("link", { name: "Review and issue" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Review and issue" })).toBeVisible();
    await expect(page.getByRole("article", { name: "Invoice preview" })).toContainText(
      "Copperleaf Construction",
    );
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Issue invoice" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/INV-\d{4}/);
    const number = ((await page.getByRole("heading", { level: 1 }).textContent()) ?? "").match(/INV-\d+/)![0];
    await expect(page.getByText(`${number} issued`)).toBeVisible();

    // I04: the exact stored PDF downloads with the invoice number as its name.
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: "Download PDF" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`${number}.pdf`);
    const bytes = readFileSync((await download.path())!);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");

    await page.getByLabel(/^To/).fill("ap@copperleaf.demo.test");
    await page.getByRole("button", { name: "Record delivery" }).click();
    await expect(page.getByText("Delivery recorded.")).toBeVisible();
    await expect(page.getByText("Email to ap@copperleaf.demo.test")).toBeVisible();

    // T05: full credit note, then a replacement draft holding the same tickets.
    await page.getByText(`Credit ${number} in full`).click();
    await page
      .getByLabel(/^Reason \(printed on the credit note\)/)
      .fill("Wrong job reference on the invoice");
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Issue credit note" }).click();
    await expect(page.getByText(`Replacement for ${number}`)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tickets on this invoice (2)" })).toBeVisible();

    await page.goto(`/invoices?view=credited`);
    await page.getByRole("link", { name: number }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Credited");
    await expect(page.getByRole("heading", { name: "Credit note" })).toBeVisible();

    // T03: the sales tax register shows the invoice and its reversal.
    await page.goto("/gst-hst/sales-tax");
    await expect(page.getByRole("link", { name: number }).first()).toBeVisible();
    await expect(page.getByText(`Credit for ${number}`).first()).toBeVisible();
  });

  test("a ticket reserved on one draft cannot be added to another", async ({ page }) => {
    await signIn(page);
    // The demo's open draft for Stonebridge already holds some tickets.
    await startInvoice(page, "Stonebridge Aggregates");
    await expect(page.getByText(/Reserved on another draft by Sam Admin/).first()).toBeVisible();
    const held = page
      .getByRole("row")
      .filter({ hasText: /Reserved on another draft/ })
      .first();
    await expect(held.getByRole("checkbox")).toBeDisabled();
    await page.getByText("Discard this draft").click();
    await page.getByLabel(/^Reason/).fill("Test draft");
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Discard draft" }).click();
    await expect(page.getByText("Draft discarded.")).toBeVisible();
  });

  test("a clerk has no access to invoices", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await expect(page.getByRole("link", { name: "Invoices" })).toHaveCount(0);
    await page.goto("/invoices");
    await expect(page.getByRole("heading", { name: "You do not have access to invoices" })).toBeVisible();
    const res = await page.request.get("/api/export/sales-tax?period=00000000-0000-4000-8000-000000000000");
    expect(res.status()).toBe(403);
  });
});

async function invoicePaths(page: Page) {
  await page.goto("/invoices?view=draft");
  const draft = await page.locator("tbody tr a[href^='/invoices/']").first().getAttribute("href");
  await page.goto("/invoices?view=issued");
  const issued = await page.locator("tbody tr a[href^='/invoices/']").first().getAttribute("href");
  // The issued invoice links to its customer and to each line's truck (FL04).
  await page.goto(issued!);
  const customer = await page.locator("a[href^='/customers/']").first().getAttribute("href");
  const truck = await page.locator("tbody a[href^='/fleet/']").first().getAttribute("href");
  return { draft: draft!, issued: issued!, customer: customer!, truck: `${truck!}?tab=invoices` };
}

test.describe("invoicing accessibility and screenshots", () => {
  for (const theme of ["Light", "Dark"] as const) {
    test(`no serious WCAG 2.2 AA issues on invoicing pages (${theme})`, async ({ page }) => {
      await signIn(page);
      await setTheme(page, theme);
      const { draft, issued, customer, truck } = await invoicePaths(page);
      const problems: string[] = [];
      for (const path of [
        customer,
        truck,
        "/invoices",
        "/invoices?view=draft",
        "/invoices?view=unbilled",
        "/invoices/new",
        draft,
        `${draft}/review`,
        issued,
        "/settings/invoicing",
        "/gst-hst/sales-tax",
        "/reports?tab=invoicing",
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

  test("invoice screenshots at 1440, 1024, 768 and 390 px in both themes", async ({ page }) => {
    await signIn(page);
    const { draft, issued, truck } = await invoicePaths(page);
    for (const theme of ["Light", "Dark"] as const) {
      await setTheme(page, theme);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [name, path] of [
          ["invoices", "/invoices"],
          ["invoice-builder", draft],
          ["invoice-review", `${draft}/review`],
          ["invoice-issued", issued],
          ["truck-invoices", truck],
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

  test("the builder keeps its totals beside the tickets on wide screens", async ({ page }) => {
    await signIn(page);
    const { draft } = await invoicePaths(page);
    await page.setViewportSize({ width: 2560, height: 1080 });
    await page.goto(draft);
    const tickets = (await page.locator(".builder-main").boundingBox())!;
    const summary = (await page.locator(".builder-summary").boundingBox())!;
    expect(summary.x).toBeGreaterThan(tickets.x + tickets.width);
    await page.screenshot({ path: "test-results/screenshots/invoice-builder-light-2560x1080.png" });
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});

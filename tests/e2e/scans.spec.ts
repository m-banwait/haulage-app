import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ticketPdf } from "../scanFixtures";
import { isoDate, signIn } from "./helpers";

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

async function seriousA11yIssues(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    // The PDF inside the viewer is the browser's own plugin, not the app's page.
    .exclude(".scan-viewer")
    .analyze();
  return r.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`);
}

async function bothThemes(page: Page) {
  for (const theme of ["Light", "Dark"] as const) {
    await setTheme(page, theme);
    expect(await seriousA11yIssues(page), `${theme} theme`).toEqual([]);
  }
  await setTheme(page, "Light");
}

test("a multi-ticket PDF is read into one draft per ticket and checked side by side", async ({ page }) => {
  await signIn(page);

  // Settings → Scanning: add the company's own API key (invented; never sent anywhere in tests),
  // approve how images are handled, then turn reading on.
  await page.goto("/settings/scanning");
  await expect(page.getByText("No key yet")).toBeVisible();
  const keyField = page.getByLabel("API key", { exact: true });
  await keyField.fill("sk-ant-api03-invented-e2e-key-not-real-0000");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByText(/API key saved \(ending 0000\)/)).toBeVisible();
  await expect(page.getByText("sk-ant-…0000")).toBeVisible();
  await expect(page.getByLabel("New API key")).toHaveValue("");
  await expect(page.locator("body")).not.toContainText("invented-e2e-key");
  await page.getByLabel("I approve sending this company's ticket images to Anthropic to be read").check();
  await page.getByLabel(/Read new scans with AI/).check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Scanning settings saved.")).toBeVisible();
  await expect(page.getByText("✓ Approved")).toBeVisible();

  // Upload one PDF: two tickets on page 1, one on page 2 (invented test data).
  const date = isoDate(-3);
  const t = (n: string) => ({
    ticket_issuer: "E2E Scale House",
    ticket_number: n,
    service_date: date,
    quantity: "3",
    quantity_unit: "loads",
  });
  const pdf = await ticketPdf(
    [["Invented ticket E2E-701", "Invented ticket E2E-702"], ["Invented ticket E2E-703"]],
    {
      both: {
        tickets: [
          { pages: [1], region: "top half", fields: t("E2E-701") },
          { pages: [1], region: "bottom half", fields: t("E2E-702") },
          { pages: [2], fields: t("E2E-703") },
        ],
      },
    },
  );
  await page.goto("/scans/new");
  await page.getByLabel("Choose scanned ticket files").setInputFiles({
    name: "e2e-batch.pdf",
    mimeType: "application/pdf",
    buffer: pdf,
  });
  await expect(page.getByText("e2e-batch.pdf")).toBeVisible();
  await page.getByRole("button", { name: "Upload 1" }).click();
  await expect(page.getByText(/Drafts to check · 3 drafts/)).toBeVisible({ timeout: 30_000 });

  // The scan: three tickets, the pages of each, and the original kept.
  await page.getByRole("link", { name: /^SC-\d+$/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: /SC-\d+/ })).toBeVisible();
  const tickets = page.locator("section[aria-labelledby=tickets-h]");
  await expect(tickets.locator("tbody tr")).toHaveCount(3);
  await expect(tickets.getByRole("link", { name: "p. 1" })).toHaveCount(2);
  await expect(page.getByRole("link", { name: "Open the original" })).toBeVisible();
  await bothThemes(page);

  // Check the first draft beside its pages, then move straight to the next one.
  await page.getByRole("link", { name: "Check drafts (3)" }).click();
  await expect(page.getByRole("heading", { name: "Check against the image" })).toBeVisible();
  await expect(page.locator("iframe.scan-viewer")).toHaveAttribute("src", /\/api\/files\//);
  await expect(page.getByRole("textbox", { name: "Ticket number", exact: true })).toHaveValue("E2E-701");
  await bothThemes(page);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText(/saved\. Next ticket from the same scan\./)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Ticket number", exact: true })).toHaveValue("E2E-702");

  // The scan is in the list; the drafts are in the work register, which uses compact rows.
  await page.goto("/scans?view=all");
  await expect(page.locator("table.dense tbody tr").first()).toContainText("e2e-batch.pdf");
  await page.goto("/workslips?q=E2E-70");
  await expect(page.locator("table.dense tbody tr")).toHaveCount(3);
  await bothThemes(page);
});

test("the same file asks before it is uploaded again, and a scan nothing depends on can be deleted", async ({
  page,
}) => {
  await signIn(page);
  // Invented test data; the reader finds no tickets on it, so no drafts depend on it.
  const pdf = await ticketPdf([["Invented page E2E-DUP-1"]], { both: { tickets: [] } });
  const choose = async () => {
    await page.goto("/scans/new");
    await page.getByLabel("Choose scanned ticket files").setInputFiles({
      name: "e2e-same.pdf",
      mimeType: "application/pdf",
      buffer: pdf,
    });
    await page.getByRole("button", { name: "Upload 1" }).click();
  };
  await choose();
  const firstLink = page.getByRole("link", { name: /^SC-\d+$/ });
  await expect(firstLink).toBeVisible({ timeout: 30_000 });
  const first = (await firstLink.textContent())!.trim();

  // The same file again: nothing is stored until the person says so.
  await choose();
  const ask = page.getByRole("group", { name: "e2e-same.pdf was uploaded before" });
  await expect(ask).toContainText(`uploaded before as ${first}`);
  await expect(ask.getByRole("link", { name: `Open ${first}` })).toBeVisible();
  await ask.getByRole("button", { name: "Upload anyway" }).click();
  const secondLink = page.getByRole("link", { name: /^SC-\d+$/ });
  await expect(secondLink).toBeVisible({ timeout: 30_000 });
  const second = (await secondLink.textContent())!.trim();
  expect(second).not.toBe(first);

  // Open the copy, wait for any reading to finish, then delete it.
  await secondLink.click();
  await expect(page.getByRole("heading", { level: 1, name: new RegExp(second) })).toBeVisible();
  await expect(page.getByText("Uploaded again on purpose")).toBeVisible();
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByText(/^(Waiting to be read|Being read now)$/).count();
      },
      { timeout: 30_000 },
    )
    .toBe(0);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Delete scan" }).click();
  await expect(page).toHaveURL(/\/scans\?view=all&deleted=/);
  await expect(page.getByText(`${second} deleted.`)).toBeVisible();
  await expect(page.getByRole("link", { name: second, exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: first, exact: true })).toBeVisible();
});

test("the Overview leads with money for people who see it", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("link", { name: /^Invoiced in / })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Receipts in / })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Open invoices at / })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fleet on the job" })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Invoiced per week/ })).toBeVisible();
  await bothThemes(page);
});

test("a clerk's Overview keeps the work counts and shows no money", async ({ page }) => {
  await signIn(page, "clerk@demo.test");
  await expect(page.getByRole("link", { name: /^Workslips this month/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Invoiced in / })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fleet on the job" })).toBeVisible();
});

test("the scanning pages have no serious accessibility issues in either theme", async ({ page }) => {
  await signIn(page);
  for (const path of ["/scans?view=all", "/scans/new", "/settings/scanning", "/reports?tab=scanning"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await bothThemes(page);
  }
});

test("only administrators can see or change the company's API key", async ({ page }) => {
  await signIn(page, "clerk@demo.test");
  await page.goto("/settings/scanning");
  await expect(page.getByRole("heading", { name: "Anthropic API key" })).toHaveCount(0);
  await expect(page.getByLabel(/API key/)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("sk-ant-");
});

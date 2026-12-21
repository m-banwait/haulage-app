import { expect, test } from "@playwright/test";
import { enterWorkslip, isoDate, signIn } from "./helpers";

test.describe("manual entry to approval (UI01, F03)", () => {
  test("a drivered ticket shows exactly one driver and can be approved", async ({ page }) => {
    await signIn(page);
    const number = await enterWorkslip(page, {
      ticket: `E2E-D-${Date.now()}`,
      date: isoDate(2),
      customer: "Bluewater Paving",
      truckLabel: "03",
      basis: "Hours",
      quantity: "8",
      unit: "Hours (h)",
    });
    expect(number).toMatch(/^WS-/);
    await expect(page.getByText(/Entered by Sam Admin/)).toBeVisible();
    await page.getByRole("button", { name: `Approve ${number}` }).click();
    await expect(page.getByText(`${number}: Approved.`)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Approved");
    const payee = page.getByRole("region", { name: "Truck and payee" });
    await expect(payee.getByText("Driver", { exact: true })).toBeVisible();
    await expect(payee.getByText("Broker", { exact: true })).toHaveCount(0);
  });

  test("a brokered ticket is paid to the broker, never a driver", async ({ page }) => {
    await signIn(page, "reviewer@demo.test");
    await enterWorkslip(page, {
      ticket: `E2E-B-${Date.now()}`,
      date: isoDate(2),
      customer: "Stonebridge Aggregates",
      truckLabel: "13", // listed under "Broker: North Broker Ltd."
      basis: "Weight",
      quantity: "24.5",
      unit: "Tonnes (metric) (t)",
      paperName: "Name On The Paper",
    });
    await page.getByRole("button", { name: /^Approve WS-/ }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Approved");
    const payee = page.getByRole("region", { name: "Truck and payee" });
    await expect(payee.getByText("Broker", { exact: true })).toBeVisible();
    await expect(payee.getByText("North Broker Ltd.")).toBeVisible();
    await expect(payee.getByText("Driver", { exact: true })).toHaveCount(0);
  });

  test("save draft keeps an incomplete ticket, and a clerk cannot approve or see rates", async ({ page }) => {
    await signIn(page, "clerk@demo.test");
    await page.goto("/workslips/new");
    await page.getByRole("textbox", { name: "Ticket number", exact: true }).fill(`E2E-DRAFT-${Date.now()}`);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved.")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
    await page.goto("/settings/rates");
    await expect(page.getByRole("heading", { name: /do not have access/ })).toBeVisible();
  });

  test("the reviewer sees duplicate warnings and must give a reason", async ({ page }) => {
    await signIn(page, "reviewer@demo.test");
    await page.goto("/workslips/review");
    const row = page.getByRole("row").filter({ hasText: "possible duplicate" }).first();
    await row.getByRole("link").first().click();
    await expect(page.getByRole("heading", { name: "Possible duplicates" })).toBeVisible();
    await page.getByRole("button", { name: "Keep both — separate tickets" }).first().click();
    await expect(page.getByText(/fields? need attention|Enter a reason/).first()).toBeVisible();
  });

  test("the work register filters and the export use the same filters", async ({ page }) => {
    await signIn(page);
    await page.goto("/workslips?status=approved");
    const rows = await page.locator("tbody tr").count();
    const href = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
    expect(href).toContain("status=approved");
    const res = await page.request.get(href!);
    expect(res.ok()).toBe(true);
    const lines = (await res.text()).trim().split(/\r?\n/);
    expect(lines.length - 2).toBe(rows);
  });
});

test.describe("companies (F01)", () => {
  test("a copied ticket link from another company fails until you switch", async ({ page }) => {
    await signIn(page);
    await page.goto("/workslips?status=approved");
    await page.locator("tbody tr a").first().click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("WS-");
    const demoUrl = page.url();

    await page.goto("/companies/new");
    await page.getByLabel("Legal name").fill("E2E Second Company Ltd.");
    await page.getByRole("button", { name: "Create company" }).click();
    await expect(page.getByText(/is ready/)).toBeVisible();
    await expect(page.getByLabel("Active company")).toHaveValue(/.+/);

    await page.goto(demoUrl);
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();

    await page.goto("/");
    await page.getByLabel("Active company").selectOption({ label: "Ridgeline Haulage (Demo)" });
    await expect(page.getByText("Demo data")).toBeVisible();
    await page.goto(demoUrl);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("WS-");
  });
});

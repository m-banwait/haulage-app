import { expect, test } from "@playwright/test";
import { enterWorkslip, field, isoDate, signIn } from "./helpers";

// Demo data (src/demo/seed.ts): truck 05's default driver is Omar Haddad, and the spare driver
// Priya Nair is set on truck 05 for the day the demo was loaded and the day after.

test.describe("any driver on any company truck, any day", () => {
  test("a ticket can name a driver other than the truck's default, and that driver is recorded", async ({
    page,
  }) => {
    await signIn(page);
    const number = await enterWorkslip(page, {
      ticket: `E2E-DRV-${Date.now()}`,
      date: isoDate(3),
      customer: "Bluewater Paving",
      truckLabel: "03",
      basis: "Hours",
      quantity: "6",
      unit: "Hours (h)",
      driver: "Leah Martin",
    });
    await page.getByRole("button", { name: `Approve ${number}` }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Approved");
    const payee = page.getByRole("region", { name: "Truck and payee" });
    await expect(payee.getByText("Leah Martin")).toBeVisible();
    await expect(payee.getByText("Chosen on this ticket")).toBeVisible();
    await expect(payee.getByText("Broker", { exact: true })).toHaveCount(0);
  });

  test("the form suggests the driver set for the day, and switching back is one click", async ({ page }) => {
    await signIn(page);
    await page.goto("/workslips/new");
    await field(page, "Service date").fill(isoDate(0));
    await field(page, "Truck").selectOption({ label: "05" });
    const status = page.getByRole("status").filter({ hasText: /^Driver set for this day:/ });
    await expect(status).toContainText("Priya Nair");
    await expect(field(page, "Driver")).toHaveValue(/.+/);
    await field(page, "Driver").selectOption({ label: "Grace Kim" });
    await expect(page.getByRole("status").filter({ hasText: /^Chosen for this ticket/ })).toBeVisible();
    await page.getByRole("button", { name: "Use Priya Nair" }).click();
    await expect(status).toBeVisible();
  });

  test("the truck's Drivers tab sets and removes a driver for a day", async ({ page }) => {
    await signIn(page);
    await page.goto("/fleet?view=own");
    await page.getByRole("link", { name: "05", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Truck 05");
    await page
      .getByRole("navigation", { name: "Sections" })
      .getByRole("link", { name: /^Drivers/ })
      .click();
    const panel = page.getByRole("region", { name: "Drivers by day" });
    await expect(panel.getByRole("cell", { name: "Priya Nair" }).first()).toBeVisible();

    const form = page.getByRole("form", { name: "Set the driver for a day" });
    await form.getByLabel("Driver").selectOption({ label: "Hannah Lee" });
    await form.getByLabel("Day").fill(isoDate(9));
    await form.getByRole("button", { name: "Set driver" }).click();
    await expect(page.getByText(/Hannah Lee is the driver for that day/)).toBeVisible();
    page.once("dialog", (d) => void d.accept());
    await panel
      .getByRole("row")
      .filter({ hasText: "Hannah Lee" })
      .getByRole("button", { name: "Remove" })
      .click();
    await expect(page.getByText(/Driver removed from .*\. Tickets that day suggest/)).toBeVisible();
    await expect(panel.getByRole("cell", { name: "Priya Nair" }).first()).toBeVisible();
    await expect(panel.getByRole("cell", { name: "Hannah Lee" })).toHaveCount(0);
  });
});

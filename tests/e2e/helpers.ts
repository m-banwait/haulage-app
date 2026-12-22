import { expect, type Page } from "@playwright/test";

export const PASSWORD = "haulage-demo";

export async function signIn(page: Page, email = "admin@demo.test") {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
}

/** A form field by its exact label; required fields show a trailing "*". */
export function field(page: Page, label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  return page.getByLabel(new RegExp(`^${escaped}\\s*\\*?$`));
}

export function isoDate(offsetDays: number): string {
  const now = new Date();
  // Company time zone is Toronto; a few days' offset keeps tests clear of midnight edges.
  const toronto = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const d = new Date(`${toronto}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

/** Enter a workslip through the form and submit it for review. Returns the workslip number. */
export async function enterWorkslip(
  page: Page,
  o: {
    ticket: string;
    date: string;
    customer: string;
    truckLabel: string;
    basis: "Hours" | "Weight" | "Loads";
    quantity: string;
    unit: string;
    paperName?: string;
    /** Company trucks: choose someone other than the suggested driver. */
    driver?: string;
  },
) {
  await page.goto("/workslips/new");
  await field(page, "Ticket issuer").fill("E2E Scale House");
  await page.getByRole("textbox", { name: "Ticket number", exact: true }).fill(o.ticket);
  await field(page, "Service date").fill(o.date);
  await field(page, "Customer").selectOption({ label: o.customer });
  await field(page, "Truck").selectOption({ label: o.truckLabel });
  await expect(
    page.getByRole("status").filter({
      hasText: /^(Broker:|Truck's default driver:|Driver set for this day:|This truck has no default)/,
    }),
  ).toBeVisible();
  if (o.driver) await field(page, "Driver").selectOption({ label: o.driver });
  if (o.paperName) await page.getByLabel("Driver name written on the ticket (optional)").fill(o.paperName);
  await field(page, "Billing basis").selectOption({ label: o.basis });
  await field(page, "Quantity").fill(o.quantity);
  await field(page, "Unit").selectOption({ label: o.unit });
  await page.getByRole("button", { name: "Submit for review" }).click();
  await expect(page.getByText("Submitted for review.")).toBeVisible();
  const h1 = (await page.getByRole("heading", { level: 1 }).textContent()) ?? "";
  return h1.match(/WS-\d+/)?.[0] ?? "";
}

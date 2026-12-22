import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { sampleLogoPng } from "../images";
import { field, signIn } from "./helpers";

async function setTheme(page: Page, name: "Light" | "Dark") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

async function seriousA11yIssues(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  return r.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes[0]?.target.join(" ")}`);
}

/** The logo has loaded from the server (not a broken image) at the uploaded width. */
async function expectLoaded(page: Page, selector: string, width: number) {
  await expect
    .poll(() => page.locator(selector).evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(width);
}

test("an Administrator uploads the company logo and it shows in the menu", async ({ page }) => {
  await signIn(page);
  const brand = page.locator(".sidebar .brand");
  await expect(brand.locator(".brand-mark")).toBeVisible();

  await page.goto("/settings/company");
  await expect(page.getByText("No logo yet")).toBeVisible();

  // A file that is not really an image is refused, whatever its name says.
  await field(page, "Main logo file").setInputFiles({
    name: "logo.png",
    mimeType: "image/png",
    buffer: Buffer.from("this is not a picture"),
  });
  await page.getByRole("button", { name: "Upload logo" }).click();
  await expect(page.getByText("Only PNG or JPEG files can be used.").first()).toBeVisible();

  await field(page, "Main logo file").setInputFiles({
    name: "test-logo.png",
    mimeType: "image/png",
    buffer: sampleLogoPng(180, 48, [27, 42, 74, 255]),
  });
  await page.getByRole("button", { name: "Upload logo" }).click();
  await expect(page.getByText(/^Logo saved\./)).toBeVisible();
  await expect(brand.locator(".brand-mark")).toHaveCount(0);
  await expect(brand.locator("img.brand-logo-main")).toBeVisible();
  await expectLoaded(page, ".sidebar img.brand-logo-main", 180);
  await expect(page.getByRole("link", { name: "Ridgeline Haulage (Demo) — Overview" })).toBeVisible();
  await page.screenshot({ path: "test-results/screenshots/logo-settings-light.png", fullPage: true });

  // It stays after a reload and on other pages.
  await page.goto("/workslips");
  await expectLoaded(page, ".sidebar img.brand-logo-main", 180);

  // Dark theme without a Dark-theme version: the logo sits on a white panel.
  await setTheme(page, "Dark");
  await expect(page.locator(".sidebar img.brand-logo-main")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await page.screenshot({ path: "test-results/screenshots/logo-menu-dark-on-panel.png" });

  // With a Dark-theme version, that one shows instead.
  await page.goto("/settings/company");
  await field(page, "Dark-theme logo file").setInputFiles({
    name: "test-logo-white.png",
    mimeType: "image/png",
    buffer: sampleLogoPng(160, 44, [241, 246, 255, 255]),
  });
  await page.getByRole("button", { name: "Upload logo" }).click();
  await expect(page.getByText(/^Dark-theme logo saved\./)).toBeVisible();
  await expect(page.locator(".sidebar img.brand-logo-main")).toBeHidden();
  await expect(page.locator(".sidebar img.brand-logo-dark")).toBeVisible();
  await expectLoaded(page, ".sidebar img.brand-logo-dark", 160);
  await page.screenshot({ path: "test-results/screenshots/logo-settings-dark.png", fullPage: true });
  expect(await seriousA11yIssues(page)).toEqual([]);

  await setTheme(page, "Light");
  await expect(page.locator(".sidebar img.brand-logo-main")).toBeVisible();
  await expect(page.locator(".sidebar img.brand-logo-dark")).toBeHidden();
  expect(await seriousA11yIssues(page)).toEqual([]);

  // The icon-only menu (1024–1279 px) still fits the logo inside the rail.
  await page.setViewportSize({ width: 1100, height: 900 });
  const box = await page.locator(".sidebar img.brand-logo-main").boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(56);
  await page.screenshot({ path: "test-results/screenshots/logo-rail-light-1100.png" });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Removing both brings back the standard mark.
  await page.getByRole("button", { name: "Remove Dark-theme logo" }).click();
  await expect(page.getByText("Dark-theme logo removed.")).toBeVisible();
  await page.getByRole("button", { name: "Remove logo" }).click();
  await expect(page.getByText("Logo removed.", { exact: true })).toBeVisible();
  await expect(brand.locator(".brand-mark")).toBeVisible();
  await expect(brand.locator("img")).toHaveCount(0);
});

test("only Administrators can open the logo settings", async ({ page }) => {
  await signIn(page, "clerk@demo.test");
  await page.goto("/settings/company");
  await expect(page.getByLabel("Main logo file")).toHaveCount(0);
});

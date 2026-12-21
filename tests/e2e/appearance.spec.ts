import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

async function setTheme(page: Page, name: "Light" | "Dark" | "System") {
  const done = page.waitForResponse((r) => r.url().includes("/api/preferences/theme"));
  await page.getByRole("group", { name: "Colour theme" }).first().getByRole("button", { name }).click();
  await done;
}

test.describe("appearance (§9)", () => {
  test("Dark is remembered after reload and applied before the first paint", async ({ page }) => {
    await signIn(page);
    await setTheme(page, "Dark");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe("rgb(9, 19, 31)");
    await setTheme(page, "Light");
  });

  test("System follows the operating system in both directions", async ({ page }) => {
    await signIn(page);
    await setTheme(page, "System");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await setTheme(page, "Light");
  });

  test("switching theme keeps unsaved form input", async ({ page }) => {
    await signIn(page);
    await page.goto("/workslips/new");
    await page.getByRole("textbox", { name: "Ticket number", exact: true }).fill("UNSAVED-123");
    await page.getByLabel("Notes").fill("typed but not saved");
    await setTheme(page, "Dark");
    await expect(page.getByRole("textbox", { name: "Ticket number", exact: true })).toHaveValue(
      "UNSAVED-123",
    );
    await expect(page.getByLabel("Notes")).toHaveValue("typed but not saved");
    await setTheme(page, "Light");
  });

  test("printing uses white paper and dark text", async ({ page }) => {
    await signIn(page);
    await setTheme(page, "Dark");
    await page.emulateMedia({ media: "print" });
    const [bg, fg] = await page.evaluate(() => [
      getComputedStyle(document.body).backgroundColor,
      getComputedStyle(document.body).color,
    ]);
    expect(bg).toBe("rgb(255, 255, 255)");
    expect(fg).toBe("rgb(16, 30, 51)");
    await page.emulateMedia({ media: "screen" });
    await setTheme(page, "Light");
  });
});

const PAGES = [
  "/",
  "/workslips",
  "/workslips/review",
  "/workslips/new",
  "/fleet",
  "/customers",
  "/drivers",
  "/reports",
  "/settings",
];

test.describe("accessibility and screenshots", () => {
  for (const theme of ["Light", "Dark"] as const) {
    test(`no serious WCAG 2.2 AA issues (${theme})`, async ({ page }) => {
      await signIn(page);
      await setTheme(page, theme);
      const problems: string[] = [];
      for (const path of PAGES) {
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

  test("screenshots at 1440, 1024, 768 and 390 px in both themes", async ({ page }) => {
    await signIn(page);
    for (const theme of ["Light", "Dark"] as const) {
      await setTheme(page, theme);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [name, path] of [
          ["overview", "/"],
          ["workslips", "/workslips"],
          ["fleet", "/fleet"],
        ] as const) {
          await page.goto(path);
          await page.screenshot({
            path: `test-results/screenshots/${name}-${theme.toLowerCase()}-${width}.png`,
            fullPage: false,
          });
        }
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await setTheme(page, "Light");
  });
});

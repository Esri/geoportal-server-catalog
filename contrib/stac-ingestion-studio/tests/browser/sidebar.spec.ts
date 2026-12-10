import { test, expect, studioAccount, openStudioSection } from "./fixtures.ts";
import { expectReadableText } from "./layout.ts";

test("theme defaults to System, follows live changes, and persists explicit choices", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  const root = page.locator("html");
  await expect(root).toHaveClass(/calcite-mode-dark/);
  await openStudioSection(page, "Settings");
  await expect(page.getByRole("radio", { name: "System", exact: true })).toBeChecked();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).not.toHaveClass(/calcite-mode-dark/);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).toHaveClass(/calcite-mode-dark/);
  await page.getByRole("radio", { name: "Light", exact: true }).check();
  await expect(root).not.toHaveClass(/calcite-mode-dark/);
  await page.emulateMedia({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).not.toHaveClass(/calcite-mode-dark/);
  await page.reload();
  await expect(root).not.toHaveClass(/calcite-mode-dark/);
  await openStudioSection(page, "Settings");
  await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
  await page.getByRole("radio", { name: "Dark", exact: true }).check();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).toHaveClass(/calcite-mode-dark/);
  await page.getByRole("radio", { name: "System", exact: true }).check();
  await expect(root).not.toHaveClass(/calcite-mode-dark/);
  await page.reload();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).toHaveClass(/calcite-mode-dark/);
});

test("the left header menu opens tools by keyboard and API in its own tab", async ({ page }) => {
  await page.goto("/");
  const drawer = page.locator("#studio-connections");
  const menu = page.getByRole("navigation", { name: "Studio tools" });
  const trigger = page.locator("#connections-menu").getByRole("button");
  const connections = menu.getByRole("button", { name: "Connections" });
  const settings = menu.getByRole("button", { name: "Settings" });
  const log = menu.getByRole("button", { name: "Log" });
  const api = menu.getByRole("link", { name: "API explorer (opens in a new tab)" });
  await expect(trigger).toBeVisible();
  const hamburger = (await trigger.boundingBox())!, wordmark = (await page.locator(".brand-mark").boundingBox())!;
  expect(hamburger.x + hamburger.width).toBeLessThanOrEqual(wordmark.x);
  expect(Math.min(hamburger.width, hamburger.height)).toBeGreaterThanOrEqual(44);
  await trigger.press("Enter");
  await expect(connections).toBeFocused();
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await connections.press("Tab");
  await expect(settings).toBeFocused();
  await settings.press("Enter");
  await expect(page.locator("#sidebar-settings")).toBeVisible();
  await expect(page.locator("#sidebar-connections")).toBeHidden();
  const back = drawer.getByRole("button", { name: "Studio menu", exact: true });
  await expect(back).toBeFocused();
  await back.press("Enter");
  await expect(settings).toBeFocused();
  await settings.press("Tab");
  await expect(log).toBeFocused();
  await log.press("Enter");
  await expect(page.locator("#activity-log-dialog")).toBeVisible();
  await back.press("Enter");
  await expect(log).toBeFocused();
  await expect(page.locator("#activity-log-dialog")).toBeHidden();
  await log.press("Tab");
  await expect(api).toBeFocused();
  const opened = page.waitForEvent("popup");
  await api.press("Enter");
  const explorer = await opened;
  await expect(explorer).toHaveURL(new URL(studioAccount.apiExplorerUrl, page.url()).href);
  await explorer.close();
  await api.press("Escape");
  await expect(drawer.getByRole("dialog")).toBeHidden();
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
});

test("sidebar fits small screens, enlarged text, dark mode and forced colors", async ({ page }, info) => {
  await page.goto("/");
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
  await page.locator("#connections-menu").click();
  const menu = page.locator("#sidebar-menu");
  for (const dark of [false, true]) {
    await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
    for (const item of await menu.locator("button, a").all()) {
      await expect(item).toBeInViewport();
      await expectReadableText(item);
    }
  }
  for (const name of ["Connections", "Settings", "Log"]) {
    await menu.getByRole("button", { name, exact: true }).click();
    const panel = page.getByRole("region", { name, exact: true });
    await expect(panel).toBeVisible();
    await expect.poll(() => panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`sidebar-${name.toLowerCase()}-dark.png`) });
    await page.locator("#sidebar-back").click();
  }
  await page.emulateMedia({ forcedColors: "active" });
  await menu.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("radio", { name: "Light", exact: true }).check();
  await expect(page.getByRole("radio", { name: "Light", exact: true })).toBeChecked();
  await page.screenshot({ path: info.outputPath("sidebar-forced-colors.png") });
});

test("members retain account access without gaining connection management", async ({ page }) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false } }));
  await page.goto("/");
  await openStudioSection(page, "Connections");
  await expect(page.locator("#connections-management")).toBeHidden();
  await expect(page.locator("#connection-proposal")).toBeVisible();
  await page.locator("#sidebar-back").click();
  await page.locator("#sidebar-menu").getByRole("button", { name: "Settings" }).click();
  await page.getByRole("radio", { name: "Dark", exact: true }).check();
  await page.locator("#sidebar-back").click();
  await page.locator("#sidebar-menu").getByRole("button", { name: "Connections" }).click();
  await expect(page.locator("#connections-management")).toBeHidden();
  await page.locator("#account-menu").click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
});

test("blocked local storage does not prevent appearance changes", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Blocked", "SecurityError"); } });
  });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await openStudioSection(page, "Settings");
  await expect(page.locator("#studio-theme-status")).toContainText("Browser storage is unavailable");
  await page.getByRole("radio", { name: "Dark", exact: true }).check();
  await expect(page.locator("html")).toHaveClass(/calcite-mode-dark/);
  await expect(page.locator("#studio-theme-status")).toContainText("until you reload");
});

import { test, expect } from "@playwright/test";
import { expectNoPanelOverflow } from "./layout.ts";
import { openGeoportalAccount } from "./fixtures.ts";

test("deployed workflows expose one shared Geoportal sign-in without server writes", async ({ page }, info) => {
  test.skip(!process.env.STUDIO_TEST_URL, "Requires an explicitly selected deployed Studio.");
  const mutations: string[] = [], failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("requestfailed", request => failures.push(request.url()));
  page.on("response", response => { if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`); });
  await page.route("**/api/**", route => {
    if (route.request().method() !== "GET") {
      mutations.push(route.request().method());
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  await expect(page.locator("#connections-menu")).toBeVisible();
  await expect(page.locator(".masthead #account-menu")).toHaveCount(0);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#source-extraction-status")).toContainText("sign in once");
  await expect(page.locator('form:not(#studio-setup-unlock)').filter({ has: page.locator('calcite-input[type="password"]') })).toHaveCount(1);
  await expect(page.locator("#source-login")).toHaveCount(0);
  for (const id of ["workspace-stac", "workspace-imagery", "workspace-sources"]) {
    await page.locator(`#${id}`).click();
    await expect(page.locator("#publisher-login")).toBeHidden();
    await expect(page.locator("#publisher-password input")).toHaveValue("");
  }
  await openGeoportalAccount(page);
  await expect(page.getByRole("dialog", { name: "Geoportal sign in", exact: true })).toBeVisible();
  await page.locator("#publisher-target").click();
  await expect(page.locator("#publisher-target calcite-combobox-item").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("live-shared-destinations.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("live-shared-sign-in.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
  expect(mutations).toEqual([]);
  expect(failures).toEqual([]);
});

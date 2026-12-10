import { test, expect } from "@playwright/test";
import { manualDraft } from "../../src/domain.ts";
import { WORKSPACE_KEY } from "../../src/workspace.ts";
import { expectNoPanelOverflow } from "./layout.ts";

test("deployed source deletion removes only isolated browser test metadata without server writes", async ({ page }, info) => {
  test.skip(!process.env.STUDIO_TEST_URL, "Requires an explicitly selected deployed Studio.");
  const mutations: string[] = [];
  await page.route("**/api/**", route => {
    if (route.request().method() !== "GET") {
      mutations.push(route.request().method());
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/");
  const record = { path: "probe.tif", size: 12, modified: 10 };
  const workspace = { version: 1, collection: "ui-only-probe", catalog: "",
    sources: [{ id: "ui-probe", name: "UI deletion probe", kind: "server", location: "/ui-only-probe", assetBase: "", inventory: [record] }],
    drafts: [{ ...manualDraft(), origin: { sourceId: "ui-probe", ...record } }] };
  await page.evaluate(({ key, workspace }) => localStorage.setItem(key, JSON.stringify(workspace)), { key: WORKSPACE_KEY, workspace });
  await page.reload();
  await page.getByRole("button", { name: "Delete source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete source and drafts?", exact: true });
  await expect(dialog).toBeVisible();
  await expect(page.locator("#delete-source-summary")).toBeVisible();
  await expect(page.locator("#delete-source-summary")).toContainText("UI deletion probe");
  await expect(page.locator("#delete-source-summary")).toContainText("1 linked STAC drafts");
  await page.screenshot({ path: info.outputPath("live-delete-confirmation.png"), animations: "disabled" });
  await page.locator("#delete-source-confirm").click();
  await expect(dialog).not.toBeVisible();
  await page.locator("#save-workspace").click();
  await page.reload();
  await expect(page.locator("#sources-empty")).toBeVisible();
  await expect(page.locator("#batch-count")).toHaveText("0");
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), WORKSPACE_KEY);
  expect(saved.sources).toEqual([]);
  expect(saved.drafts).toEqual([]);
  expect(mutations).toEqual([]);
  await expectNoPanelOverflow(page);
});

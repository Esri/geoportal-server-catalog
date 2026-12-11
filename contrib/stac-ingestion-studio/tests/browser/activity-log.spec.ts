import { readFile } from "node:fs/promises";
import { test, expect, openStudioSection, type Page } from "./fixtures.ts";
import { fakeJobs } from "./jobs.ts";
import { expectNoPanelOverflow } from "./layout.ts";

const catalog = "https://catalog.example.test/stac/collections/survey/items";
const missing = "https://missing.example.test/stac/items";
const item = (id: string) => ({
  type: "Feature", stac_version: "1.1.0", id, geometry: null, links: [],
  properties: { title: `Survey ${id}`, datetime: "2025-01-03T00:00:00Z" },
  assets: { data: { href: `https://assets.example.test/${id}.tif` } }
});

async function pillIsPainted(page: Page) {
  return page.evaluate(() => {
    const pill = document.getElementById("activity-log-count");
    const button = document.getElementById("activity-log-open");
    if (!pill || !button) return false;
    const p = pill.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    const inside = p.left >= b.left - 1 && p.right <= b.right + 1 && p.top >= b.top - 1 && p.bottom <= b.bottom + 1;
    return inside && document.elementFromPoint(p.left + p.width / 2, p.top + p.height / 2) === pill;
  });
}

async function readCatalog(page: Page, url: string) {
  if (!await page.locator("#stac-source-url input").isVisible()) {
    await page.locator("#source-kind").click();
    await page.locator('#source-kind calcite-combobox-item[value="stac"]').click();
  }
  await page.locator("#stac-source-url input").fill(url);
  await page.locator("#stac-source-discover").click();
}

test("the Log records what happened, flags problems and can be copied, downloaded and cleared", async ({ page }, info) => {
  await page.addInitScript(() => {
    Object.assign(window, { copiedLog: "" });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (text: string) => { Object.assign(window, { copiedLog: text }); }
    } });
  });
  const jobs = await fakeJobs(page);
  await jobs.crawls(({ url }) => url === missing
    ? { fail: "The catalog could not be read: the provider answered HTTP 404." }
    : { items: [item("a"), item("b")], documents: 3 });
  await page.goto("/");
  const open = page.locator("#activity-log-open");
  const count = page.locator("#activity-log-count");
  await expect(open).toBeHidden();
  await expect(count).toBeHidden();

  await readCatalog(page, catalog);
  await expect(page.locator("#item-title input")).toHaveValue("Survey a");
  await page.locator("#connections-menu").click();
  await expect(count).toBeVisible();
  await expect.poll(() => pillIsPainted(page)).toBe(true);
  await expect(open).toHaveAccessibleName(/^Log, \d+ new$/);
  await expect(page.locator("#sidebar-tab-connections")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await page.locator("#workspace-sources").click();
  await readCatalog(page, missing);
  await expect(page.locator("#workspace-message")).toContainText("could not be read");
  await page.locator("#connections-menu").click();
  await expect(count).toHaveAttribute("data-problems", "true");
  await expect(open).toHaveAccessibleName(/, 1 of them problems$/);
  await page.screenshot({ path: info.outputPath("log-menu-with-problem.png"), animations: "disabled" });

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("#sidebar-back").click();
  await expect(count).toBeVisible();
  await open.click();
  const dialog = page.locator("#activity-log-dialog");
  const rows = page.locator("#activity-log-list li");
  await expect(dialog).toBeVisible();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await expect(count).toBeHidden();
  await expect(rows.first()).toContainText("The catalog could not be read");
  await expect(rows.first()).toHaveAttribute("data-level", "error");
  await expect(rows.filter({ hasText: "2 item(s) discovered" })).toHaveCount(1);
  expect(await rows.count()).toBeGreaterThanOrEqual(3);
  const overflow = await page.evaluate(() => {
    const list = document.getElementById("activity-log-list");
    return list ? list.scrollWidth - list.clientWidth : -1;
  });
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("log-dialog.png"), animations: "disabled" });

  await page.locator("#activity-log-problems").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-level", "error");
  await page.locator("#activity-log-problems").click();
  expect(await rows.count()).toBeGreaterThanOrEqual(3);

  await page.locator("#activity-log-copy").click();
  await expect(page.locator("#activity-log-status")).toContainText("Copied to the clipboard.");
  const copied = await page.evaluate(() => (window as unknown as { copiedLog: string }).copiedLog);
  expect(copied).toContain("The catalog could not be read");
  expect(copied).toContain("2 item(s) discovered");

  const downloading = page.waitForEvent("download");
  await page.locator("#activity-log-download").click();
  const file = await downloading;
  expect(file.suggestedFilename()).toMatch(/^studio-activity-.+\.txt$/);
  expect(await readFile(await file.path(), "utf8")).toContain("The catalog could not be read");

  await page.locator("#activity-log-clear").click();
  await expect(rows).toHaveCount(0);
  await expect(page.locator("#activity-log-empty")).toBeVisible();
  await expect(page.locator("#activity-log-status")).toContainText("Log cleared.");
  await expect(page.locator("#activity-log-copy")).toHaveJSProperty("disabled", true);
  await expect(page.locator("#activity-log-download")).toHaveJSProperty("disabled", true);
  await page.locator("#sidebar-back").click();
  await expect(open).toHaveAccessibleName("Log");
  await expect(count).toBeHidden();
  await expectNoPanelOverflow(page);
});

test("the Log survives a reload in the same tab and shows nothing sensitive", async ({ page }) => {
  const jobs = await fakeJobs(page);
  // Assembled at run time so the repository holds no complete token literal for secret scanners to flag.
  const jwt = [{ alg: "none" }, { sub: "redaction-test" }, "unsigned"]
    .map(part => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url")).join(".");
  await jobs.crawls(() => ({ refuse: { status: 422, error:
    `The provider rejected https://user:secret@catalog.example.test/items?token=abc123&page=2 with Bearer ${jwt}.` } }));
  await page.goto("/");
  await readCatalog(page, catalog);
  await expect(page.locator("#workspace-message")).toContainText("provider rejected");
  await page.reload();
  await openStudioSection(page, "Log");
  const first = page.locator("#activity-log-list li").first();
  await expect(first).toContainText("The provider rejected");
  await expect(first).not.toContainText("secret");
  await expect(first).not.toContainText("abc123");
  await expect(first).not.toContainText(jwt.split(".")[0]);
});

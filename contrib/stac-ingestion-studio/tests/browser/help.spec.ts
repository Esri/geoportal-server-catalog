import { test, expect, type Page } from "./fixtures.ts";
import { expandBlock, expectNoPanelOverflow } from "./layout.ts";

async function openHelp(page: Page, trigger: string, name: string) {
  const button = page.locator(`#${trigger}`).getByRole("button");
  await expect(button).toHaveAccessibleName(name);
  await button.focus();
  await button.press("Enter");
  const help = page.getByRole("dialog", { name, exact: true });
  await expect(help.locator(".help-content")).toBeVisible();
  await expect(help.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(help.getByRole("button", { name: "Close" })).toBeInViewport();
  const box = await help.locator(".help-content").boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
  return { button, help };
}

test("info icons keep help off the canvas and preserve forms with keyboard and touch", async ({ page }, info) => {
  const failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("requestfailed", request => failures.push(`${request.method()} ${request.url()}`));
  page.on("response", response => {
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
  });
  await page.goto("/");
  const app = await openHelp(page, "app-info", "About this workspace");
  await expect(app.help).toContainText("Downloading does not publish or host imagery");
  await app.help.getByRole("button", { name: "Close" }).click();
  await expect(app.help).toBeHidden();
  await expect(app.button).toBeFocused();
  await page.locator("#source-name input").fill("Unfinished imagery source");
  await expect(page.locator("#sources-workspace calcite-accordion")).toHaveCount(0);
  const { button, help } = await openHelp(page, "source-info", "Source help");
  await page.screenshot({ path: info.outputPath("source-info-open.png") });
  await help.getByRole("button", { name: "Close" }).press("Escape");
  await expect(help.locator(".help-content")).toBeHidden();
  await expect(button).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished imagery source");

  await page.locator("#source-info").click();
  await expect(help.locator(".help-content")).toBeVisible();
  await page.locator("#sources-heading").click();
  await expect(help.locator(".help-content")).toBeHidden();
  await expectNoPanelOverflow(page);
  await page.locator("#create-source").evaluate(element => element.scrollIntoView({ block: "center" }));
  await expect(page.locator("#create-source")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("sources-actions.png") });

  await expandBlock(page, "source-asset-settings");
  const assetHelp = await openHelp(page, "asset-base-info", "Asset base URL help");
  await expect(assetHelp.help).toContainText("Leave blank");
  await assetHelp.help.getByRole("button", { name: "Close" }).click();
  await expect(assetHelp.button).toBeFocused();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#inventory-info, #inventory-help")).toHaveCount(0);
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#formats-info")).toHaveCount(0);
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-title input").fill("Preserve this draft");
  await expect(page.locator("#facts")).toBeHidden();
  const metadata = await openHelp(page, "metadata-info", "Metadata provenance and limitations");
  await expect(page.locator("#facts")).toBeVisible();
  await expect(metadata.help).toContainText("acquisition time");
  await page.screenshot({ path: info.outputPath("metadata-info-open.png") });
  await metadata.help.getByRole("button", { name: "Close" }).click();
  await expect(page.locator("#item-title input")).toHaveValue("Preserve this draft");
  await expect(page.locator("#item-errors")).toBeHidden();
  await page.locator("#item-list calcite-button").nth(1).click();
  await expect(page.locator("#item-errors")).toBeVisible();
  await page.locator("#datetime input").fill("2024-06-08T10:46:31Z");
  await expect(page.getByText("Before export or import", { exact: true })).toHaveCount(0);
  await expect(page.locator("#ack")).toBeVisible();
  await expect(page.locator(".acknowledgment")).toContainText("reviewed the metadata and links for the catalog download");
  await expect(page.locator("#download-catalog").getByRole("button", { includeHidden: true })).toBeDisabled();
  expect(failures).toEqual([]);
});

test("info popovers remain readable and scrollable with enlarged text and dark theme", async ({ page }, info) => {
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "20px";
    document.documentElement.classList.add("calcite-mode-dark");
  });
  const { help, button } = await openHelp(page, "source-info", "Source help");
  const content = help.locator(".help-content");
  await expect(content).toHaveCSS("color", "rgb(255, 255, 255)");
  await content.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(content.locator("p").last()).toBeInViewport();
  await page.screenshot({ path: info.outputPath("source-info-dark-enlarged.png") });
  await help.getByRole("button", { name: "Close" }).press("Escape");
  await expect(button).toBeFocused();
  await expectNoPanelOverflow(page);
});

import { test, expect } from "./fixtures.ts";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expectNoPanelOverflow } from "./layout.ts";

test("packaged STAC metadata still imports without device imagery selection", async ({ page }) => {
  const expected = JSON.parse(await readFile(resolve("public/test-kit-v3/expected/coastal-batch.json"), "utf8"));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#files input[type=file]").setInputFiles({
    name: "coastal-batch.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(expected))
  });
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#review-heading")).toBeFocused();
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expectNoPanelOverflow(page);
});

test("compact source UI keeps help discoverable and warnings visible", async ({ page }, info) => {
  await page.goto("/");
  await expect(page.locator("#save-status")).toBeHidden();
  const help = page.locator("#source-help");
  await expect(help.locator("p").first()).toBeHidden();
  await page.screenshot({ path: info.outputPath("compact-sources.png"), fullPage: true });
  await page.locator("#source-info").click();
  await expect(help.locator("p").first()).toBeVisible();
  await expect(help).toContainText("not imagery validity");
  await help.getByRole("button", { name: "Close" }).click();
  await page.locator("#source-kind").click();
  await page.locator("#source-kind calcite-combobox-item[value=azure]").click();
  await expect(page.locator("#source-type-guidance")).toHaveText("Connect an Azure Blob container or folder.");
  await expect(page.locator("#source-location input")).toBeVisible();
  await expect(page.locator("#remote-source-controls")).toContainText("Paste the path only, without keys or signed URLs");
  await expectNoPanelOverflow(page);
});

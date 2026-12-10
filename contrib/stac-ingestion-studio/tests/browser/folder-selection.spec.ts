import { test, expect } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";

for (const kind of ["s3", "azure"] as const) test(`${kind} folder check selects unopened descendants and pages without extracting`, async ({ page }, info) => {
  const location = kind === "s3" ? "s3://imagery-test/tree/" : "https://testaccount.blob.core.windows.net/imagery/tree/";
  const assetBase = "https://imagery.example.test/tree/";
  const requests: string[] = [];
  let fail = true, extractions = 0;
  const file = (path: string, size = 4) => ({ path, size, modified: 0, etag: '"v1"' });
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/list", route => {
    const { folder, cursor } = route.request().postDataJSON();
    requests.push(`${folder}:${cursor || ""}`);
    if (folder === "aerial/deep" && fail) {
      fail = false;
      return route.fulfill({ status: 503, json: { error: "Synthetic folder unavailable." } });
    }
    const contents = folder === "" ? { folders: ["aerial", "other"], files: [file("root.jpg")] }
      : folder === "aerial" ? { folders: cursor ? [] : ["aerial/deep"],
        files: [file(cursor ? "aerial/second.jpg" : "aerial/first.jpg")], nextCursor: cursor ? null : "page-two" }
      : { folders: [], files: [file("aerial/deep/third.jpg"), file("aerial/deep/empty.jpg", 0)] };
    return route.fulfill({ json: { location, assetBase, folder, nextCursor: null, otherFiles: [],
      skippedCount: 0, ...contents } });
  });
  await page.route("**/api/sources/extract", route => { extractions++; return route.abort(); });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator(`#source-kind calcite-combobox-item[value="${kind}"]`).click();
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  const tree = page.locator("#inventory-list");
  const root = tree.locator('calcite-tree-item[data-path="root.jpg"]');
  const folder = tree.locator('calcite-tree-item[data-path="aerial"]');
  const checkbox = folder.getByRole("checkbox", { name: "Select folder aerial and all subfolders", exact: true });
  await root.click();
  await expect(checkbox).toBeVisible();
  await expect(checkbox).toBeInViewport();
  await checkbox.click();
  await expect(page.locator("#workspace-message")).toContainText("Synthetic folder unavailable");
  await expect(page.locator("#workspace-message")).toHaveJSProperty("kind", "warning");
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await expect(root).toHaveJSProperty("selected", true);
  await checkbox.click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("4 selected.");
  await expect(page.locator("#workspace-message")).toBeHidden();
  await expect(checkbox).toBeChecked();
  await expect(folder).toHaveJSProperty("expanded", false);
  expect(requests).toEqual([":", "aerial:", "aerial:page-two", "aerial/deep:", "aerial/deep:"]);
  expect(extractions).toBe(0);
  await folder.focus(); await folder.press("ArrowRight");
  const child = tree.locator('calcite-tree-item[data-path="aerial/first.jpg"]');
  await expect(child).toHaveJSProperty("selected", true);
  await child.click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("3 selected.");
  await expect(page.locator("#workspace-message")).toBeHidden();
  await expect(checkbox).not.toBeChecked();
  await expect(folder.locator(":scope > calcite-checkbox")).toHaveJSProperty("indeterminate", true);
  await page.locator("#clear-imagery").click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  await checkbox.focus(); await checkbox.press("Space");
  await expect(page.locator("#imagery-selection-status")).toHaveText("3 selected.");
  await tree.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`${kind}-folder-selection.png`), animations: "disabled" });
  await checkbox.click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  await expectNoPanelOverflow(page);
});

test("folder selection can be cancelled and keeps the collection limit instead of silently truncating", async ({ page }) => {
  const location = "s3://imagery-test/tree/", assetBase = "https://imagery.example.test/tree/";
  let release: (() => void) | undefined, hold = true;
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/list", async route => {
    const { folder, cursor } = route.request().postDataJSON();
    if (folder && hold) {
      hold = false;
      await new Promise<void>(resolve => { release = resolve; });
    }
    const count = !folder ? 0 : cursor ? 1 : 500;
    return route.fulfill({ json: { location, assetBase, folder,
      folders: folder ? [] : ["wide"], otherFiles: [], skippedCount: 0,
      files: Array.from({ length: count }, (_, i) => ({
        path: `wide/${cursor ? 500 : i}.jpg`, size: 4, modified: 0, etag: '"v1"'
      })), nextCursor: folder && !cursor ? "last" : null } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  const checkbox = page.getByRole("checkbox", { name: "Select folder wide and all subfolders", exact: true });
  await checkbox.click();
  await expect.poll(() => !!release).toBe(true);
  await page.locator("#cancel-folder-selection").click();
  release!();
  await expect(page.locator("#workspace-message")).toContainText("Folder selection cancelled");
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  await checkbox.click();
  await expect(page.locator("#imagery-selection-status")).toContainText("501 selected. Remove 1 selection");
  await expect(page.locator("#inventory-to-stac")).toHaveJSProperty("disabled", true);
  await page.locator("#save-workspace").click();
  await expect(page.locator("#workspace-message")).toHaveJSProperty("kind", "success");
});

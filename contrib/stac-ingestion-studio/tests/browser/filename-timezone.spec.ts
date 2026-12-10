import { test, expect } from "./fixtures.ts";

test("filename UTC is source-scoped, persists, and reaches extraction without turning a partial batch green", async ({ page }) => {
  const location = "s3://imagery-test/dates/";
  const timestamp = "2026-03-05T04:33:31.830475";
  const records = ["good", "bad"].map(name => ({
    path: `${timestamp}_${name}.jpg`, size: 4, modified: 0, etag: '"v1"'
  }));
  let extracts = 0;
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/list", route => {
    expect(route.request().postDataJSON()).not.toHaveProperty("filenameTimezone");
    return route.fulfill({ json: { location, folder: "", files: records, folders: [], otherFiles: [],
      skippedCount: 0, assetBase: "https://imagery.example.test/dates/", nextCursor: null } });
  });
  await page.route("**/api/sources/extract", route => {
    extracts++;
    const input = route.request().postDataJSON();
    expect(input.filenameTimezone).toBe("UTC");
    if (input.path.endsWith("_bad.jpg")) return route.fulfill({ status: 422, json: {
      error: "This file could not be decoded as an image. Check its actual format and original bytes."
    } });
    return route.fulfill({ json: {
      version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
      properties: { datetime: `${timestamp}Z`, "studio:filename_datetime_candidate": timestamp },
      asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 }, extensions: [],
      facts: ["Acquisition time inferred from filename with the selected UTC setting."],
      warnings: ["Filename-derived acquisition time requires review."], missing: []
    } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  await expect(page.locator("#filename-utc")).toHaveJSProperty("checked", false);
  await page.getByRole("checkbox", { name: "Filename timestamps use UTC", exact: true }).click();
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#filename-utc")).toHaveJSProperty("checked", true);
  await page.locator("#refresh-blob").click();
  await page.locator("#select-all-imagery").click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expect(page.locator("#extraction-result")).toBeVisible();
  await expect(page.locator("#extraction-result")).toHaveJSProperty("kind", "warning");
  await expect(page.locator("#extraction-result-text")).toContainText(`${timestamp}_bad.jpg`);
  await expect(page.locator("#extraction-result-text")).toContainText("could not be decoded");
  expect(extracts).toBe(2);
  await expect(page.locator("#datetime input")).toHaveValue(`${timestamp}Z`);
  await page.locator("#save-workspace").click();
  await expect(page.locator("#workspace-message")).toHaveJSProperty("kind", "success");
});

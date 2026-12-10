import { test, expect } from "./fixtures.ts";
import { buildItem, importItems, manualDraft, samples } from "../../src/domain.ts";
import { expectNoPanelOverflow } from "./layout.ts";

test.setTimeout(120000);

test("collection review filters, scoped selection, bulk time and resume preserve drafts", async ({ page }, info) => {
  await page.addInitScript(drafts => {
    if (localStorage.getItem("stac-studio.workspace.v1")) return;
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  }, samples());
  await page.goto("/");
  await expect(page.locator("#resume-collection")).toContainText("2 items");
  await page.locator("#resume-review").click();
  await expect(page.locator("#review-filter-status")).toHaveText("2 shown · 1 ready · 1 need attention");
  const filter = page.locator("#review-filter");
  await filter.click();
  await expect(filter.locator('calcite-combobox-item[value="attention"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("review-filter-open.png") });
  await filter.locator('calcite-combobox-item[value="attention"]').click();
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(1);
  await page.locator("#batch-select-mode").click();
  await page.locator("#batch-select-all").click();
  await expect(page.locator("#batch-remove-selected")).toContainText("(1)");
  await page.locator("#batch-edit").getByRole("button", { name: "Edit selected items" }).click();
  await page.locator("#batch-datetime input").fill("2024-06-10T10:36:29Z");
  await page.locator("#batch-apply").click();
  await expect(page.locator("#batch-edit-status")).toContainText("updated for 1 item");
  await expect(page.locator("#review-filter-status")).toHaveText("0 shown · 2 ready · 0 need attention");
  await expect(page.locator("#review-no-results")).toBeVisible();
  await filter.click();
  await filter.locator('calcite-combobox-item[value="all"]').click();
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(2);
  await filter.click();
  await page.keyboard.press("Escape");
  await expect(filter.locator('calcite-combobox-item[value="ready"]')).not.toBeVisible();
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(2);
  await page.locator("#batch-remove-selected").click();
  await expect(page.locator("#draft-removal").getByRole("dialog")).toBeVisible();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(1);
  await expect(page.locator("#message")).toContainText("Source images and published records are unchanged");
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#resume-review").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("collection-review.png"), fullPage: true });
});

test("descriptive metadata, searchable selection and reversible draft removal remain usable on phone and desktop", async ({ page }, info) => {
  const drafts = samples();
  drafts[1].datetime = drafts[0].datetime;
  await page.addInitScript(drafts => {
    if (localStorage.getItem("stac-studio.workspace.v1")) return;
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts, collection: "reviewed", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  }, drafts);
  await page.goto("/");
  await page.locator("#resume-review").click();
  await expect(page.locator("#batch-selection-tools")).toBeHidden();
  await expect(page.locator("#item-list calcite-checkbox").first()).toBeHidden();
  await page.locator("#descriptive-details").getByRole("button", { name: "Description, rights and discovery" }).click();
  await expect(page.locator("#metadata-gaps")).toContainText("License");
  for (const [field, text] of Object.entries({
    description: "Reviewed optical imagery over the test site.", license: "CC-BY-4.0",
    keywords: "optical, test site", platform: "Test platform", instruments: "Test sensor", providers: "Test producer"
  })) await page.locator(`#item-${field} input`).fill(text);
  await expect(page.locator("#metadata-gaps")).toContainText("Descriptive metadata supplied");
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#resume-review").click();
  await page.locator("#descriptive-details").getByRole("button", { name: "Description, rights and discovery" }).click();
  await expect(page.locator("#item-license input")).toHaveValue("CC-BY-4.0");
  await expect(page.locator("#item-description input")).toHaveValue("Reviewed optical imagery over the test site.");
  await page.locator("#batch-select-mode").click();
  await page.locator("#item-list calcite-checkbox").first().click();
  await page.locator("#review-search input").fill(drafts[1].title);
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(1);
  await expect(page.locator("#batch-selection-summary")).toContainText("1 hidden");
  await page.locator("#batch-remove-selected").click();
  await expect(page.locator("#draft-removal-summary")).toContainText(drafts[0].title);
  await expect(page.locator("#draft-removal-confirm")).toBeInViewport();
  await page.locator("#draft-removal-cancel").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#batch-remove-selected")).toBeFocused();
  await page.locator("#batch-remove-selected").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await page.locator("#review-search input").fill("");
  await page.locator("#batch-undo-remove").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#item-license input")).toHaveValue("CC-BY-4.0");
  await page.locator("#review-search input").fill(drafts[1].title);
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(1);
  await page.locator("#batch-clear").click();
  await expect(page.locator("#draft-removal-summary")).toContainText("2 drafts:");
  await expect(page.locator("#draft-removal-summary")).toContainText(drafts[0].title);
  await page.locator("#draft-removal-cancel").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#batch-clear")).toBeFocused();
  await page.locator("#batch-clear").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#review-panel")).toBeHidden();
  await expect(page.locator("#batch-undo-remove")).toBeVisible();
  await page.locator("#batch-undo-remove").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#item-list .batch-item-row")).toHaveCount(2);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("metadata-and-draft-management.png"), fullPage: true });
});

test("spatial review lazily renders local camera points and coverage without fetching imagery", async ({ page }, info) => {
  const polygon = { ...manualDraft(), id: "coverage", title: "Raster coverage", bbox: [4, 52, 5, 53] as [number, number, number, number],
    datetime: "2024-06-08T10:46:31Z", href: "https://private-imagery.example.test/scene.tif" };
  const camera = buildItem({ ...polygon, id: "camera", title: "Camera point" }, "satellite-poc");
  camera.geometry = { type: "Point", coordinates: [4.5, 52.5] };
  camera.bbox = [4.5, 52.5, 4.5, 52.5];
  (camera.properties as Record<string, unknown>)["oi:camera_heading"] = 90;
  const drafts = [polygon, ...importItems(camera, "camera.json")];
  await page.addInitScript(drafts => {
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  }, drafts);
  const requests: string[] = [];
  page.on("request", request => requests.push(request.url()));
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("'wasm-unsafe-eval'");
  expect(response?.headers()["content-security-policy"]).not.toMatch(/(?:^|\s)'unsafe-eval'(?:;|\s|$)/);
  expect(await page.evaluate(async () => {
    await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    return true;
  })).toBe(true);
  await page.locator("#resume-review").click();
  await expect(page.locator("arcgis-map")).toHaveCount(0);
  await expect(page.locator("#spatial-summary")).toContainText("Coverage extent");
  await page.locator("#review-map-toggle").click();
  await expect(page.locator("#review-map-status")).toContainText("Select a location", { timeout: 45000 });
  await expect(page.locator("#review-map arcgis-map")).toBeVisible();
  await expect.poll(() => page.locator("#review-map arcgis-map").evaluate(element => {
    if (!(element instanceof HTMLElement) || !("map" in element)) return [];
    const map = element.map as { layers: { getItemAt(index: number): { graphics: { toArray(): { geometry: { type: string } }[] } } } };
    return map.layers.getItemAt(0).graphics.toArray().map(graphic => graphic.geometry.type).sort();
  }), { timeout: 30000 }).toEqual(["point", "polygon"]);
  await expect(page.locator("#review-map-panel")).toBeInViewport();
  await page.locator("#item-list calcite-button").nth(1).click();
  await expect(page.locator("#editor-title")).toHaveText("Camera point");
  await expect(page.locator("#spatial-summary")).toContainText("Camera location, not a footprint");
  await page.locator("#review-map-panel").scrollIntoViewIfNeeded();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("spatial-review.png"), fullPage: true });
  expect(requests.some(url => url.includes("private-imagery.example.test"))).toBe(false);
  expect(requests.some(url => /(?:basemaps|services)\.arcgis\.com/.test(url))).toBe(false);
  await page.locator("#review-map-toggle").click();
  await expect(page.locator("#review-map-panel")).toBeHidden();
  await expect(page.locator("#item-id input")).toHaveValue("camera");
});

test("a failed spatial module download leaves metadata editing and saving available", async ({ page }) => {
  await page.addInitScript(drafts => {
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  }, samples());
  let blocked = false;
  await page.route(/\/assets\/spatial-review-[^/]+\.js$/, route => {
    blocked = true;
    return route.abort("failed");
  });
  await page.goto("/");
  await page.locator("#resume-review").click();
  await page.locator("#review-map-toggle").click();
  await expect(page.locator("#review-map-status")).toContainText("Spatial review unavailable");
  expect(blocked).toBe(true);
  await page.locator("#item-title input").fill("Draft retained after map failure");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toContainText("Workspace saved");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1") || "{}"));
  expect(saved.drafts[0].title).toBe("Draft retained after map failure");
});

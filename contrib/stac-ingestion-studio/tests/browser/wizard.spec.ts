import { test, expect, type Page } from "./fixtures.ts";
import { readFile } from "node:fs/promises";
import { writeArrayBuffer } from "geotiff";
import { strFromU8, unzipSync } from "fflate";
import { buildItem, importItems, samples, manualDraft, type Draft } from "../../src/domain.ts";
import { expandBlock, expectNoPanelOverflow } from "./layout.ts";

async function seedCollection(page: Page, drafts: Draft[] = samples()) {
  await page.addInitScript(workspace => {
    if (!localStorage.getItem("stac-studio.workspace.v1"))
      localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(workspace));
  }, { version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac" });
}

test("complete catalog ZIP contains a complete linked graph without publishing", async ({ page }, info) => {
  const writes: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/sources/registry" && request.postDataJSON()?.operation === "list") return;
    // Checking for background work only reads; it is a POST so the session's CSRF token can accompany it.
    if (new URL(request.url()).pathname === "/api/jobs/poll") return;
    if (!["GET", "HEAD"].includes(request.method())) writes.push(request.url());
  });
  await seedCollection(page);
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T10:36:29Z");
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await page.locator("#ack").click();
  await expect(page.locator("#publish-open")).toBeEnabled();
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#download-catalog").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("satellite-poc-sample-stac-catalog.zip");
  const files = unzipSync(await readFile((await download.path())!));
  expect(Object.keys(files).sort()).toEqual(["arcgis-pro-access.json", "catalog.json", "collection.json", "items/000001.json", "items/000001.xml", "items/000002.json", "items/000002.xml"]);
  const handoff = JSON.parse(strFromU8(files["arcgis-pro-access.json"]));
  expect(handoff.accessVerified).toBe(false);
  expect(handoff.stacApi).toBeUndefined();
  expect(handoff.assets).toHaveLength(2);
  const documents = Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith(".json"))
    .map(([path, bytes]) => [path, JSON.parse(strFromU8(bytes))]));
  for (const index of ["000001", "000002"]) {
    const xml = strFromU8(files[`items/${index}.xml`]);
    const parsed = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, "application/xml");
      return { errors: doc.querySelectorAll("parsererror").length,
        id: doc.getElementsByTagNameNS("http://www.isotc211.org/2005/gmd", "fileIdentifier")[0]?.textContent,
        details: doc.getElementsByTagNameNS("http://www.isotc211.org/2005/gmd", "supplementalInformation")[0]?.textContent };
    }, xml);
    expect(parsed.errors).toBe(0);
    expect(parsed.id).toBe(documents[`items/${index}.json`].id);
    expect(parsed.details).toContain(documents[`items/${index}.json`].properties.datetime);
    expect(documents[`items/${index}.json`].links).toContainEqual({
      rel: "describedby", href: `./${index}.xml`, type: "application/xml", title: "ISO 19139 metadata"
    });
  }
  expect(documents["catalog.json"].links).toEqual([{ rel: "child", href: "./collection.json", type: "application/json" }]);
  expect(documents["collection.json"].links.filter((link: { rel: string }) => link.rel === "item")).toHaveLength(2);
  expect(documents["items/000002.json"].properties.datetime).toBe("2024-06-10T10:36:29Z");
  expect(documents["items/000001.json"].collection).toBe("satellite-poc");
  await expect(page.locator("#message")).toContainText("Nothing was published");
  expect((await page.locator("#message").innerText()).trim().split(/\s+/).length).toBeLessThanOrEqual(25);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("complete-catalog-download.png"), fullPage: true });
  expect(writes).toEqual([]);
});

test("Pro collection mode requires renewed review and survives workspace save/reload", async ({ page }, info) => {
  await seedCollection(page);
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T10:36:29Z");
  await page.locator("#ack").click();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeEnabled();
  await page.locator("#asset-access-change").click();
  await page.getByRole("button", { name: "ArcGIS Pro access (optional)", exact: true }).click();
  await page.locator("#canonical-assets").click();
  await expect(page.getByRole("checkbox", { name: "Keep canonical storage URLs when importing for ArcGIS Pro" })).toBeChecked();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toContainText("Workspace saved");
  await page.reload();
  await page.locator("#workspace-stac").click();
  await page.locator("#asset-access-change").click();
  await page.getByRole("button", { name: "ArcGIS Pro access (optional)", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Keep canonical storage URLs when importing for ArcGIS Pro" })).toBeChecked();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("pro-collection-access.png"), fullPage: true });
});

test("Pro collection mode reaches the publication plan without changing canonical asset URLs", async ({ page }) => {
  const draft = { ...manualDraft(), id: "real-scene", title: "Real scene", datetime: "2024-06-08T10:46:31Z",
    bbox: [4, 52, 5, 53] as [number, number, number, number], href: "https://account.blob.core.windows.net/imagery/scene.tif" };
  await seedCollection(page, [draft]);
  await page.route("**/api/geoportal/local/session", route => route.fulfill({
    json: { signedIn: true, username: "fixture-user", csrf: "fixture-csrf" }
  }));
  let reviewed = false;
  await page.route("**/api/geoportal/local/plan", route => {
    const body = route.request().postDataJSON();
    expect(body.canonicalAssets).toBe(true);
    expect(body.items[0].assets.data.href).toBe(draft.href);
    reviewed = true;
    return route.fulfill({ json: { id: "11111111-1111-4111-8111-111111111111", mode: "create",
      canonicalAssets: body.canonicalAssets, collectionId: "satellite-poc", itemCount: 1,
      username: "fixture-user", target: "https://geoportal.example.test/geoportal" } });
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.locator("#asset-access-change").click();
  await page.getByRole("button", { name: "ArcGIS Pro access (optional)", exact: true }).click();
  await page.locator("#canonical-assets").click();
  await page.locator("#workspace-stac").click();
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  await page.getByRole("button", { name: "Publication details", exact: true }).click();
  await expect(page.locator("#publisher-plan-details")).toContainText("ArcGIS Pro mode: all canonical asset URLs remain unchanged");
  expect(reviewed).toBe(true);
  await page.locator("#publisher-cancel").click();
  await expect(page.locator("#asset-access")).toHaveJSProperty("open", true);
  await page.locator("#canonical-assets").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
});

test("sample review, validation, navigation and JSON download without external requests", async ({ page }, info) => {
  const errors: string[] = [];
  const external: string[] = [];
  const failedResponses: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const origin = String(info.project.use.baseURL);
  page.on("request", r => { if (!r.url().startsWith(origin) && !r.url().startsWith("blob:")) external.push(r.url()); });
  page.on("response", r => { if (r.status() >= 400) failedResponses.push(`${r.status()} ${r.url()}`); });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#stac-heading")).toHaveText("Review & publish");
  await expect(page.locator("#stac-workspace nav")).toHaveCount(0);
  await expect(page.locator("#nav-source, #nav-review, #nav-export, #review-export, #export-panel, #resume")).toHaveCount(0);
  await expect(page.locator("#stac-from-source")).toBeHidden();
  await expect(page.locator("#load-sample")).toBeHidden();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await expect(page.locator("#load-sample").getByRole("button")).toBeVisible();
  await page.screenshot({ path: info.outputPath("01-source.png"), fullPage: true });
  await page.locator("#load-sample").click();
  await expect(page.locator("#source-panel")).not.toHaveAttribute("expanded", "");
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#readiness")).toHaveText("1 of 2 items ready for publication review");
  await expect(page.locator("#delivery-review-help")).toBeVisible();
  await expect(page.locator("#delivery-review-help")).toContainText("Needs attention");
  await expect(page.locator("#download-catalog").getByRole("button", { includeHidden: true })).toBeDisabled();
  await page.locator("#item-list calcite-button").nth(1).click();
  await expect(page.locator("#datetime input")).toHaveAttribute("placeholder", "2024-06-08T10:46:31.123Z");
  await expect(page.locator("#item-errors")).toContainText("acquisition time");
  await page.locator("#datetime").locator("input").fill("2024-06-10T10:36:29Z");
  await expect(page.locator("#readiness")).toHaveText("2 of 2 items ready for publication review");
  await expect(page.locator("#item-errors")).toBeHidden();
  await expect(page.locator("#delivery-review-help")).toBeHidden();
  await page.locator("#collection").locator("input").fill("reviewed-satellite");
  await page.locator("#workspace-imagery").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#datetime").locator("input")).toHaveValue("2024-06-10T10:36:29Z");
  await page.screenshot({ path: info.outputPath("02-review.png"), fullPage: true });
  await expect(page.locator("#review-panel")).toBeVisible();
  await expect(page.locator("#sample-warning")).toBeVisible();
  await expect(page.locator("#download-catalog")).toHaveAttribute("disabled", "");
  await page.locator("#ack").click();
  await page.screenshot({ path: info.outputPath("03-export.png"), fullPage: true });
  const download = page.waitForEvent("download");
  await page.locator("#download-catalog").click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("reviewed-satellite-sample-stac-catalog.zip");
  const path = await saved.path();
  expect(path).toBeTruthy();
  const output = unzipSync(await readFile(path!));
  const second = JSON.parse(strFromU8(output["items/000002.json"]));
  expect(second.properties.datetime).toBe("2024-06-10T10:36:29Z");
  expect(second.collection).toBe("reviewed-satellite");
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
  expect(failedResponses).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectNoPanelOverflow(page);
});

test("DJI filename evidence stays separate from UTC while verified signed bounds unlock review", async ({ page }) => {
  const name = "DJI_20221005130918_0011_Z";
  await seedCollection(page, importItems({
    type: "Feature", stac_version: "1.0.0", id: name, geometry: null,
    properties: { datetime: null, "studio:filename_datetime_candidate": "2022-10-05T13:09:18" },
    assets: { data: { href: `https://example.org/${name}.JPG`, roles: ["data"] } }
  }, `${name}.JPG`));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#filename-time-hint")).toBeVisible();
  await expect(page.locator("#filename-time-hint")).toContainText("2022-10-05T13:09:18.");
  await expect(page.locator("#datetime input")).toHaveValue("");
  await page.locator("#datetime input").fill("2022-10-05T11:09:18.123456Z");
  await page.locator("#west input").pressSequentially("-2.75");
  await page.locator("#south input").pressSequentially("-4.5");
  await page.locator("#east input").fill("5");
  await page.locator("#north input").fill("125");
  await expect(page.locator("#north input")).toHaveValue("125");
  await expect(page.locator("#item-errors")).toContainText("North latitude must be a decimal number between -90 and 90 degrees");
  await expect(page.locator("#spatial-summary")).toContainText("Location missing");
  await expect(page.locator("#ack").getByRole("checkbox", { includeHidden: true })).toBeDisabled();
  await page.locator("#north input").fill("-3");
  await expect(page.locator("#item-errors")).toBeHidden();
  await expect(page.locator("#spatial-summary")).toContainText("Coverage extent");
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  const item = async () => JSON.parse(await page.locator("#json-preview").innerText()).features[0];
  expect((await item()).bbox).toEqual([-2.75, -4.5, 5, -3]);
  await page.locator("#west input").fill("0");
  await expect(page.locator("#west input")).toHaveValue("0");
  expect((await item()).bbox).toEqual([0, -4.5, 5, -3]);
  expect((await item()).properties.datetime).toBe("2022-10-05T11:09:18.123456Z");
});

test("partial coordinate edits survive item switching, navigation and save/reload", async ({ page }) => {
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  await page.locator("#item-title input").fill("Partial coverage");
  await expandBlock(page, "technical-details");
  await page.locator("#west input").fill("4");
  await page.locator("#south input").fill("52");
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  await page.locator("#item-list calcite-button").first().click();
  await expect(page.locator("#west input")).toHaveValue("4");
  await expect(page.locator("#south input")).toHaveValue("52");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toContainText("Workspace saved");
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expandBlock(page, "technical-details");
  await expect(page.locator("#west input")).toHaveValue("4");
  await expect(page.locator("#south input")).toHaveValue("52");
  await expect(page.locator("#east input")).toHaveValue("");
  await expect(page.locator("#north input")).toHaveValue("");
  await expect(page.locator("#download-catalog").getByRole("button", { includeHidden: true })).toBeDisabled();
  await page.locator("#item-list calcite-button").last().click();
  await page.locator("#remove").click();
  await page.locator("#draft-removal-confirm").click();
  await page.locator("#item-id input").fill("partial-completed");
  await page.locator("#datetime input").fill("2024-01-02T03:04:05Z");
  await page.locator("#href input").fill("https://example.org/partial.tif");
  await page.locator("#east input").fill("5");
  await page.locator("#north input").fill("53");
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  await expect(page.locator("#json-preview")).toContainText('"FeatureCollection"');
  const output = JSON.parse(await page.locator("#json-preview").innerText());
  expect(output.features[0].bbox).toEqual([4, 52, 5, 53]);
  expect(output.features[0].geometry.coordinates[0]).toEqual([[4, 52], [5, 52], [5, 53], [4, 53], [4, 52]]);
});

test("delayed multi-file import locks editing and preserves the existing item between completions", async ({ page }) => {
  await page.addInitScript(() => {
    const original = File.prototype.text;
    File.prototype.text = async function () {
      if (this.name === "first.json" || this.name === "second.json") {
        document.documentElement.dataset.waitingFile = this.name;
        await new Promise<void>(resolve => window.addEventListener(`release-${this.name}`, () => resolve(), { once: true }));
      }
      return original.call(this);
    };
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  await page.locator("#item-id input").fill("existing");
  await page.locator("#item-title input").fill("Original title");
  await page.locator("#href input").fill("https://example.org/original.tif");
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  const item = buildItem(samples()[0], "original", "https://example.org/stac");
  await page.locator("#files input[type=file]").setInputFiles([
    { name: "first.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ ...item, id: "first-import" })) },
    { name: "second.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ ...item, id: "second-import" })) },
    { name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{") }
  ]);
  await page.waitForFunction(() => document.documentElement.dataset.waitingFile === "first.json");
  await expect(page.locator("#workspace-imagery").getByRole("button")).toBeDisabled();
  await expect(page.locator("#download-catalog").getByRole("button", { includeHidden: true })).toBeDisabled();
  await expect(page.locator("#item-title input")).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("release-first.json")));
  await page.waitForFunction(() => document.documentElement.dataset.waitingFile === "second.json");
  await expect(page.locator("#batch-count")).toHaveText("1");
  await page.locator("#workspace-imagery").dispatchEvent("click");
  await expect(page.locator("#review-panel")).toBeVisible();
  await page.locator("#item-title").evaluate(element => {
    if (element.localName === "calcite-input-text") {
      const input = element as HTMLCalciteInputTextElement;
      input.value = "Attempted edit while importing";
      input.dispatchEvent(new CustomEvent("calciteInputTextInput", { bubbles: true }));
    }
  });
  await page.evaluate(() => window.dispatchEvent(new Event("release-second.json")));
  await expect(page.locator("#review-run-summary")).toContainText("Incoming batch: 2 items");
  await page.locator("#review-run-add").click();
  await expect(page.locator("#batch-count")).toHaveText("3");
  await expect(page.locator("#item-id input")).toHaveValue("first-import");
  await expect(page.locator("#message")).toContainText("bad.json");
  await expect(page.locator("#message")).toBeInViewport();
  await page.locator("#item-list calcite-button").first().click();
  await expect(page.locator("#item-title input")).toHaveValue("Original title");
  await expect(page.locator("#item-id input")).toHaveValue("existing");
  await expect(page.locator("#href input")).toHaveValue("https://example.org/original.tif");
});

test("actual GeoTIFF header extraction and metadata correction", async ({ page }) => {
  const buffer = writeArrayBuffer([10,20,30,40], {
    width: 2, height: 2, GeographicTypeGeoKey: 4326, GTModelTypeGeoKey: 2,
    ModelPixelScale: [0.1,0.1,0], ModelTiepoint: [0,0,0,4,53,0]
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#files").locator("input[type=file]").setInputFiles({ name: "tiny.tif", mimeType: "image/tiff", buffer: Buffer.from(buffer) });
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expect(page.locator("#facts")).toContainText("2 x 2 pixels");
  await expect(page.locator("#west").locator("input")).toHaveValue("4");
  await expect(page.locator("#north").locator("input")).toHaveValue("53");
  await page.locator("#datetime").locator("input").fill("2024-01-02T03:04:05Z");
  await page.locator("#href").locator("input").fill("https://example.org/tiny.tif?sig=secret");
  await expect(page.locator("#item-errors")).toContainText("signed URLs");
  await page.locator("#href").locator("input").fill("https://example.org/tiny.tif");
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  await expect(page.locator("#review-heading")).toBeVisible();
  await expect(page.locator("#json-preview")).toContainText("2024-01-02T03:04:05Z");
});

test("invalid input reports errors, does not discard existing work, and keyboard entry works", async ({ page }) => {
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  const id = page.locator("#item-id").locator("input");
  await id.fill("draft-01");
  await id.press("Tab");
  await expect(page.locator("#item-title").locator("input")).toBeFocused();
  await page.locator("#item-title").locator("input").fill("My draft");
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#files").locator("input[type=file]").setInputFiles({ name:"bad.json", mimeType:"application/json", buffer:Buffer.from('{"type":"Collection"}') });
  await expect(page.locator("#message")).toContainText("expected a STAC");
  await expect(page.locator("#message")).toBeInViewport();
  await expect(id).toHaveValue("draft-01");
  await expect(page.locator("#item-title").locator("input")).toHaveValue("My draft");
  await page.locator("#remove").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#stac-empty-state")).toBeVisible();
  await expect(page.locator("#review-panel")).toBeHidden();
  await expect(page.locator("#json-preview")).toBeEmpty();
});

test("single STAC screen keeps the catalog download and preview current after edits, invalidation and removal", async ({ page }, info) => {
  const downloads: string[] = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator(".workspace-nav calcite-button")).toHaveCount(3);
  await expect(page.locator("#stac-workspace nav")).toHaveCount(0);
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).press("Enter");
  await page.locator("#load-sample").click();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await expect(page.getByText("More download formats", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Publish to STAC", exact: true })).toHaveCount(1);
  await expect(page.locator("#ack").getByRole("checkbox")).toBeDisabled();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-08T10:46:31Z");
  await page.locator("#ack").click();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeEnabled();
  await expect(page.locator("#json-preview")).toBeHidden();
  await expect(page.locator("#load-sample")).toBeHidden();
  await page.locator("#download-catalog").evaluate(element => element.scrollIntoView({ block: "center" }));
  await expect(page.locator("#download-catalog")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("single-screen-download.png") });
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  await expect(page.locator("#json-preview")).toContainText("2024-06-08T10:46:31Z");
  await page.locator("#item-title input").fill("Updated before download");
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await expect(page.locator("#json-preview")).toContainText("Updated before download");
  await expect(page.locator("#collection-preview")).toContainText("Updated before download");
  await expandBlock(page, "asset-details");
  await page.locator("#href input").fill("http://invalid.example/image.tif");
  await expect(page.locator("#item-errors")).toContainText("HTTPS");
  await expect(page.locator("#json-preview")).toBeEmpty();
  await expect(page.locator("#collection-preview")).toBeEmpty();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await expect(page.locator("#preview-block")).not.toHaveAttribute("expanded", "");
  await page.locator("#download-catalog").dispatchEvent("click");
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await expect(page.locator("#item-errors")).toContainText("HTTPS");
  await page.locator("#href input").fill("https://example.org/image.tif");
  await page.locator("#ack").click();
  await page.locator("#remove").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("#download-catalog").getByRole("button")).toBeDisabled();
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  await expect(page.locator("#json-preview")).toContainText('"FeatureCollection"');
  expect(JSON.parse(await page.locator("#json-preview").innerText()).features).toHaveLength(1);
  await page.locator("#remove").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#review-panel")).toBeHidden();
  await expect(page.locator("#stac-empty-state")).toBeVisible();
  await expect(page.locator("#stac-heading")).toBeFocused();
  expect(downloads).toEqual([]);
});

test("Review stays focused and Imagery explains when no folder tree is available", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("#sources-workspace")).toBeVisible();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#imagery-workspace")).toBeVisible();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#stac-workspace")).toBeVisible();
  for (const id of ["publisher-confirmation", "publisher-history-support", "preview-block", "publish-open", "download-catalog"])
    await expect(page.locator(`#${id}`)).toBeHidden();
  await expect(page.locator("#stac-empty-state")).toBeVisible();
  await expect(page.getByRole("button", { name: "Other ways to add items", exact: true })).toBeVisible();
  await expect(page.locator("#load-sample")).toBeHidden();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#imagery-empty-state")).toBeVisible();
  await expect(page.locator("#inventory-list calcite-tree-item")).toHaveCount(0);
  await page.locator("#imagery-connect-sources").click();
  await expect(page.locator("#sources-heading")).toBeVisible();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#imagery-workspace")).toBeVisible();
  expect(errors).toEqual([]);
});

test.skip("collection and items downloads use distinct Geoportal contracts on the same screen", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T00:00:00Z");
  await expect(page.locator("#catalog input")).toBeHidden();
  await expandBlock(page, "more-downloads");
  await page.locator("#collection input").fill("a".repeat(26));
  await expect(page.locator("#item-errors")).toContainText("maximum 25");
  await expect(page.locator("#download-collection").getByRole("button")).toBeDisabled();
  await expect(page.locator("#download").getByRole("button")).toBeDisabled();
  await page.locator("#collection input").fill("a".repeat(25));
  await page.locator("#ack").click();
  await page.locator("#download-collection").evaluate(element => element.scrollIntoView({ block: "center" }));
  await expect(page.locator("#download-collection")).toBeInViewport({ ratio: 1 });
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("collection-items-actions.png") });
  const collectionDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Collection definition JSON", exact: true }).click();
  const savedCollection = await collectionDownload;
  expect(savedCollection.suggestedFilename()).toBe(`${"a".repeat(25)}-sample-stac-collection.json`);
  const collection = JSON.parse(await readFile((await savedCollection.path())!, "utf8"));
  expect(collection.type).toBe("Collection");
  expect(collection.id).toBe("a".repeat(25));
  expect(collection.providers).toEqual([]);
  expect(collection.assets["demo-sentinel-1"].href).toBe("https://example.invalid/imagery/demo-scene-1.tif");
  expect(collection.assets["demo-sentinel-2"].datetime).toBe("2024-06-10T00:00:00Z");
  expect(collection.extent.spatial.bbox).toEqual([[4.6, 52.2, 5.05, 52.45]]);
  expect(collection.extent.temporal.interval).toEqual([["2024-06-08T10:46:31.000Z", "2024-06-10T00:00:00.000Z"]]);
  await expect(page.locator("#message")).toContainText("not searchable item records");
  const itemsDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Items JSON", exact: true }).click();
  const savedItems = await itemsDownload;
  const items = JSON.parse(await readFile((await savedItems.path())!, "utf8"));
  expect(items.type).toBe("FeatureCollection");
  expect(items.features).toHaveLength(2);
  expect(items.features.every((item: { collection: string }) => item.collection === collection.id)).toBe(true);
  expect(collection.links).toEqual([]);
  expect(items.features[0].links[0].href).toBe("./" + savedCollection.suggestedFilename());
  await page.locator("#export-info").click();
  const help = page.locator('calcite-popover[reference-element="export-info"]');
  await expect(help).toContainText("for the definition only, not searchable items");
  await expect(help).toContainText("Import STAC Collection: publishes searchable items");
  await expect(help).toContainText("Unknown rights stay unknown");
  await page.screenshot({ path: info.outputPath("collection-import-help.png") });
  await page.keyboard.press("Escape");
  await expect(page.locator("#export-info").getByRole("button")).toBeFocused();
  expect(errors).toEqual([]);
});

test.skip("portable downloads work without publishing configuration or a destination URL", async ({ page }, info) => {
  const mutations: string[] = [];
  page.on("request", request => { if (request.method() !== "GET") mutations.push(request.url()); });
  await page.route("**/api/geoportal/config", route => route.fulfill({
    json: { enabled: false, message: "Geoportal publishing is not configured on this server." }
  }));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T00:00:00Z");
  await expect(page.locator("#catalog input")).toBeHidden();
  await expect(page.locator("#catalog input")).toHaveValue("");
  await page.locator("#ack").click();
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  const preview = await page.locator("#json-preview").innerText();
  await page.screenshot({ path: info.outputPath("portable-export-no-destination.png"), fullPage: true });
  await page.locator("#publish-open").click();
  await expandBlock(page, "publisher-details");
  await expect(page.locator("#catalog")).toBeVisible();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await page.locator("#catalog input").fill("http://not-an-approved-import");
  await expect(page.locator("#catalog input")).toBeFocused();
  await expect(page.locator("#item-errors")).not.toContainText("HTTPS");
  await expect(page.locator("#ack").getByRole("checkbox")).toBeChecked();
  await expect(page.locator("#json-preview")).toHaveText(preview);
  await expandBlock(page, "more-downloads");
  const pendingCollection = page.waitForEvent("download");
  await page.locator("#download-collection").click();
  const collectionFile = await pendingCollection;
  const collection = JSON.parse(await readFile((await collectionFile.path())!, "utf8"));
  expect(collection.links).toEqual([]);
  const pendingItems = page.waitForEvent("download");
  await page.locator("#download").click();
  const itemsFile = await pendingItems;
  const items = JSON.parse(await readFile((await itemsFile.path())!, "utf8"));
  expect(items).toEqual(JSON.parse(preview));
  for (const item of items.features)
    expect(item.links).toEqual([{ rel: "collection", href: "./" + collectionFile.suggestedFilename(), type: "application/json" }]);
  await page.locator("#catalog input").fill("");
  await page.locator("#save-workspace").click();
  await page.reload();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#catalog input")).toHaveValue("");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  await expect(page.locator("#json-preview")).toHaveText(preview);
  await expectNoPanelOverflow(page);
  expect(mutations).toEqual([]);
});

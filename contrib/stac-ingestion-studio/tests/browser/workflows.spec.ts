import { test, expect } from "./fixtures.ts";
import type { Page } from "@playwright/test";
import { WORKSPACE_KEY } from "../../src/workspace.ts";
import { importItems, manualDraft } from "../../src/domain.ts";
import { expectNoPanelOverflow } from "./layout.ts";

test("STAC API discovery reads once after consent and adds the upstream item to review", async ({ page }) => {
  const url = "https://catalog.example.test/stac/collections/survey/items";
  const calls: unknown[] = [];
  await page.route("**/api/sources/stac-crawl", route => {
    calls.push(route.request().postDataJSON());
    expect(route.request().headers()["x-studio-csrf"]).toBe("studio-csrf");
    return route.fulfill({ json: { itemCount: 1, documentsFetched: 2, truncated: false, items: [{
      type: "Feature", stac_version: "1.1.0", id: "survey-one", geometry: null, links: [],
      properties: { title: "Upstream survey", datetime: "2025-01-03T00:00:00Z" },
      assets: { data: { href: "https://assets.example.test/survey.tif" } }
    }] } });
  });
  await page.goto("/");
  await expect(page.getByRole("link", { name: "API explorer", exact: true }).filter({ visible: true }).first()).toHaveAttribute("href", "./api-explorer.html");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="stac"]').click();
  await page.locator("#stac-source-url input").fill(url);
  await expect(page.locator("#stac-catalog-panel")).toContainText("one-time read");
  await expect(page.locator("#source-api-links").getByRole("link", { name: "API guide" })).toHaveAttribute("href", "./docs/automation-api.md");
  expect(calls).toEqual([]);
  await page.locator("#stac-source-discover").click();
  await expect(page.locator("#item-title input")).toHaveValue("Upstream survey");
  expect(calls).toEqual([{ url, consent: true }]);
  await expect(page.locator("#extraction-result-text")).toContainText("Assets stay hosted");
  await expectNoPanelOverflow(page);
});

const stacCatalog = "https://catalog.example.test/stac/collections/survey/items";
const stacItem = (id: string) => ({
  type: "Feature", stac_version: "1.1.0", id, geometry: null, links: [],
  properties: { title: `Survey ${id}`, datetime: "2025-01-03T00:00:00Z" },
  assets: { data: { href: `https://assets.example.test/${id}.tif` } }
});
async function stacCrawls(page: Page, items: () => unknown[]) {
  const calls: unknown[] = [];
  await page.route("**/api/sources/stac-crawl", route => {
    calls.push(route.request().postDataJSON());
    const found = items();
    return route.fulfill({ json: { itemCount: found.length, documentsFetched: 2, truncated: false, items: found } });
  });
  return calls;
}
async function discoverStac(page: Page, url = stacCatalog, name = "") {
  if (!await page.locator("#stac-source-url input").isVisible()) {
    await page.locator("#source-kind").click();
    await page.locator('#source-kind calcite-combobox-item[value="stac"]').click();
  }
  await page.locator("#stac-source-url input").fill(url);
  if (name) await page.locator("#stac-source-name input").fill(name);
  await page.locator("#stac-source-discover").click();
}

test("a discovered static STAC catalog is listed as a source and opens its own panel in Choose imagery", async ({ page }) => {
  await stacCrawls(page, () => [stacItem("survey-one")]);
  await page.goto("/");
  await discoverStac(page);
  await expect(page.locator("#item-title input")).toHaveValue("Survey survey-one");
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-library")).toContainText("STAC catalog or API · 1 item(s) in review · Account");
  await page.locator("#source-library").getByRole("button", { name: "Use source" }).click();
  await expect(page.locator("#imagery-heading")).toBeFocused();
  await expect(page.locator("#imagery-stac")).toBeVisible();
  await expect(page.locator("#imagery-stac-location")).toHaveText(`Catalog: ${stacCatalog}`);
  await expect(page.locator("#imagery-source-status")).toContainText("1 item(s) in review from this catalog");
  await expect(page.locator("#imagery-source-status")).not.toContainText("not connected");
  for (const hidden of ["imagery-files", "imagery-empty-state", "refresh-blob", "keep-updated"])
    await expect(page.locator(`#${hidden}`)).toBeHidden();
  await expect(page.locator("#imagery-source")).toHaveJSProperty("disabled", false);
  await expect(page.locator("#imagery-source calcite-combobox-item")).toHaveCount(1);
  await expect(page.locator("#imagery-source calcite-combobox-item")).toHaveJSProperty("heading", "catalog.example.test");
  await page.locator("#stac-open-review").click();
  await expect(page.locator("#stac-heading")).toBeFocused();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await page.locator("#workspace-imagery").click();
  await expectNoPanelOverflow(page);
});

test("Read catalog again adds only items that are not in review, even after an item ID was edited", async ({ page }) => {
  let items = [stacItem("survey-one"), stacItem("survey-two")];
  const calls = await stacCrawls(page, () => items);
  await page.goto("/");
  await discoverStac(page);
  await expect(page.locator("#batch-count")).toHaveText("2");
  await page.locator("#item-id input").fill("renamed-in-review");
  await page.locator("#workspace-imagery").click();
  await page.locator("#stac-read-again").click();
  await expect(page.locator("#review-run-add-note")).toContainText("All 2 catalog items are already in review");
  await expect(page.locator("#review-run-add").getByRole("button")).toBeDisabled();
  await page.locator("#review-run-cancel").click();
  await expect(page.locator("#imagery-workspace")).toBeVisible();
  await expect(page.locator("#batch-count")).toHaveText("2");
  items = [...items, stacItem("survey-three")];
  await page.locator("#stac-read-again").click();
  await expect(page.locator("#review-run-add-note")).toContainText("adds only 1 missing");
  await page.locator("#review-run-add").click();
  await expect(page.locator("#extraction-result-text")).toContainText("1 new item(s) added (2 already in review stayed unchanged)");
  await expect(page.locator("#batch-count")).toHaveText("3");
  expect(calls).toEqual(Array(3).fill({ url: stacCatalog, consent: true }));
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-library")).toContainText("3 item(s) in review");
  items = [stacItem("separate")];
  await discoverStac(page, `${stacCatalog}-next`, "Separate catalog");
  await expect(page.locator("#review-run-summary")).toContainText("3 items");
  await page.locator("#review-run-new").click();
  await expect(page.locator("#item-list .item-button")).toHaveCount(1);
  await expect(page.locator("#item-title input")).toHaveValue("Survey separate");
});

test("static STAC catalogs are saved to the account, return in a clean browser and are not read twice", async ({ page }) => {
  const registry: { operation: string; source?: Record<string, unknown> }[] = [];
  await page.route("**/api/sources/registry", route => { registry.push(route.request().postDataJSON()); return route.fallback(); });
  const calls = await stacCrawls(page, () => [stacItem("survey-one")]);
  await page.goto("/");
  await discoverStac(page, stacCatalog, "Survey catalog");
  await expect(page.locator("#item-title input")).toHaveValue("Survey survey-one");
  expect(registry.filter(call => call.operation === "upsert").map(call => call.source))
    .toEqual([expect.objectContaining({ kind: "stac", name: "Survey catalog", location: stacCatalog, assetBase: "" })]);
  await page.locator("#workspace-sources").click();
  await discoverStac(page, stacCatalog, "Another name");
  await expect(page.locator("#workspace-message-text")).toContainText('This catalog is already your source "Survey catalog"');
  expect(calls).toHaveLength(1);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator("#source-library")).toContainText("Survey catalog");
  await expect(page.locator("#source-library")).toContainText("STAC catalog or API · 0 item(s) in review · Account");
  await page.locator("#source-library").getByRole("button", { name: "Use source" }).click();
  await page.locator("#stac-read-again").click();
  await expect(page.locator("#item-title input")).toHaveValue("Survey survey-one");
  expect(calls).toHaveLength(2);
});

test("a static STAC source saved only in this browser moves to the account without losing its drafts", async ({ page }) => {
  const source = { id: "legacy-stac", name: "Legacy catalog", kind: "stac", location: stacCatalog, assetBase: "", inventory: [] };
  const draft = { ...importItems({ type: "FeatureCollection", features: [stacItem("survey-one")] }, "stac-catalog")[0],
    origin: { sourceId: source.id, path: "legacy-key", size: 0, modified: 1 } };
  const registry: { operation: string; source?: Record<string, unknown> }[] = [];
  await page.route("**/api/sources/registry", route => { registry.push(route.request().postDataJSON()); return route.fallback(); });
  await page.addInitScript(({ key, workspace }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(workspace));
  }, { key: WORKSPACE_KEY, workspace: { version: 1, sources: [source], drafts: [draft], collection: "legacy", catalog: "" } });
  await page.goto("/");
  await expect(page.locator("#source-library")).toContainText("STAC catalog or API · 1 item(s) in review · Account");
  await expect(page.locator("#source-registry-status")).toContainText("1 source saved to your account");
  expect(registry.filter(call => call.operation === "upsert").map(call => call.source))
    .toEqual([expect.objectContaining({ id: "legacy-stac", kind: "stac", location: stacCatalog })]);
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), WORKSPACE_KEY);
  expect(saved.sources[0]).toMatchObject({ id: "legacy-stac", registeredId: "legacy-stac" });
  expect(saved.drafts).toHaveLength(1);
});

test("a catalog that cannot be saved to the account is kept in this browser with the reason", async ({ page }) => {
  await page.route("**/api/sources/registry", route => route.request().postDataJSON().operation === "upsert"
    ? route.fulfill({ status: 409, json: { error: "Your account supports up to 20 registered sources." } }) : route.fallback());
  await stacCrawls(page, () => [stacItem("survey-one")]);
  await page.goto("/");
  await discoverStac(page);
  await expect(page.locator("#item-title input")).toHaveValue("Survey survey-one");
  await expect(page.locator("#extraction-result-text")).toContainText("could not be saved to your account (Your account supports up to 20 registered sources.) and stays in this browser only");
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-library")).toContainText("STAC catalog or API · 1 item(s) in review · Browser");
});

test("account backup is explicit and loading never replaces the device save", async ({ page }) => {
  const device = { version: 1, sources: [], drafts: [manualDraft()], collection: "on-device", catalog: "" };
  await page.addInitScript(saved => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved)), device);
  let saved = false, failLoad = true;
  await page.route("**/api/workspace/draft", route => {
    if (route.request().method() === "PUT") {
      expect(route.request().headers()["x-studio-csrf"]).toBe("studio-csrf");
      expect(route.request().postDataJSON().workspace.collection).toBe("on-device");
      saved = true; return route.fulfill({ json: { saved: true } });
    }
    if (failLoad) return route.fulfill({ status: 503, json: { error: "Try again later" } });
    return route.fulfill({ json: { workspace: { ...device, collection: "on-server",
      drafts: [{ ...manualDraft(), id: "server-copy", title: "Only the account copy" }] } } });
  });
  await page.goto("/");
  await expect(page.locator("#review-nav-label")).toHaveText("Resume review");
  await expect(page.locator("#resume-collection-summary")).toContainText("Saved on this device");
  await page.getByRole("button", { name: "Account workspace backup" }).click();
  await expect(page.locator("#account-draft-load").getByRole("button")).toBeDisabled();
  await page.locator("#account-draft-save").click();
  await expect(page.locator("#account-draft-status")).toContainText("Account workspace saved");
  expect(saved).toBe(true);
  await page.locator("#account-draft-consent").click();
  await page.locator("#account-draft-load").click();
  await expect(page.locator("#account-draft-status")).toContainText("Try again later");
  await expect(page.locator("#resume-collection-summary")).toContainText("on-device");
  failLoad = false;
  await page.locator("#account-draft-consent").click();
  await page.locator("#account-draft-load").click();
  await expect(page.locator("#account-draft-status")).toContainText("Loaded 1 draft");
  await expect(page.locator("#resume-collection-summary")).toContainText("Loaded from your account: on-server");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#collection input")).toHaveValue("on-server");
  await expect(page.locator("#item-list .item-button")).toHaveCount(1);
  await expect(page.locator("#item-title input")).toHaveValue("Only the account copy");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1")!).collection)).toBe("on-device");
});

test("source picker defaults to server and has no device controls on initial load or reload", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  const picker = page.locator("#source-kind");
  await expect(picker).toHaveJSProperty("value", "server");
  await expect(page.locator("#source-type-guidance")).toHaveText("Read from a folder mounted on the Studio server.");
  await picker.click();
  await expect(picker.locator("calcite-combobox-item")).toHaveCount(4);
  for (const kind of ["server", "azure", "s3", "stac"])
    await expect(picker.locator(`calcite-combobox-item[value="${kind}"]`)).toBeVisible();
  await expect(picker.locator('calcite-combobox-item[value="device"]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("server-cloud-source-menu.png") });
  await page.keyboard.press("Escape");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await picker.click();
  await picker.locator('calcite-combobox-item[value="stac"]').click();
  await expect(picker).toHaveJSProperty("value", "stac");
  await expect(page.locator("#stac-source-url input")).toBeVisible();
  await expect(page.locator("#remote-source-controls")).toBeHidden();
  await picker.click();
  await picker.locator('calcite-combobox-item[value="server"]').click();
  await expect(picker).toHaveJSProperty("value", "server");
  await expect(page.locator("#stac-catalog-panel")).toBeHidden();
  await expect(page.locator("#choose-folder, #connection-files, #inventory-files, #reselect-folder, #change-files, #extraction-consent")).toHaveCount(0);
  await page.locator("#source-name input").fill("Unfinished server source");
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#imagery-heading")).toBeFocused();
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished server source");
  await expect(page.locator("#sources-heading")).toBeFocused();
  await expectNoPanelOverflow(page);
  await page.reload();
  await expect(picker).toHaveJSProperty("value", "server");
  expect(errors).toEqual([]);
});

test("legacy device sources and linked drafts survive save and reload without offering uploads", async ({ page }) => {
  const record = { path: "old.tif", size: 12, modified: 10 };
  const draft = { ...manualDraft(), id: "legacy-item", title: "Keep my metadata",
    origin: { sourceId: "legacy", ...record } };
  const workspace = { version: 1, collection: "legacy-collection", catalog: "", drafts: [draft],
    sources: [{ id: "legacy", name: "Old laptop imagery", kind: "device",
      location: "Selected device files", assetBase: "", inventory: [record] }] };
  await page.addInitScript(({ key, workspace }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(workspace));
  }, { key: WORKSPACE_KEY, workspace });
  await page.goto("/");
  await expect(page.locator("#source-library")).toContainText("Device sources are retired");
  await page.locator("#source-library").getByRole("button", { name: "Use source" }).click();
  await expect(page.locator("#imagery-source-status")).toContainText("Saved drafts remain editable");
  await expect(page.locator("#inventory-to-stac").getByRole("button")).toBeDisabled();
  await expect(page.locator("#choose-folder, #inventory-files, #extraction-consent")).toHaveCount(0);
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-title input")).toHaveValue("Keep my metadata");
  await page.locator("#item-title input").fill("Reviewed legacy metadata");
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-title input")).toHaveValue("Reviewed legacy metadata");
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), WORKSPACE_KEY);
  expect(saved.sources).toEqual(workspace.sources);
  expect(saved.drafts[0].origin).toEqual(draft.origin);
  expect(saved.collection).toBe(workspace.collection);
});

test("deleting an inactive legacy source preserves unrelated drafts and unfinished server input", async ({ page }) => {
  const record = { path: "same.tif", size: 12, modified: 10 };
  const linked = (sourceId: string) => ({ ...manualDraft(), origin: { sourceId, ...record } });
  const workspace = { version: 1, collection: "keep-collection", catalog: "", drafts: [linked("remove"), linked("keep"), manualDraft()],
    sources: [
      { id: "remove", name: "Delete device", kind: "device", location: "Selected device files", assetBase: "", inventory: [record] },
      { id: "keep", name: "Keep server", kind: "server", location: "/approved/keep", assetBase: "", inventory: [record] }
    ] };
  await page.goto("/");
  await page.evaluate(({ key, workspace }) => localStorage.setItem(key, JSON.stringify(workspace)), { key: WORKSPACE_KEY, workspace });
  await page.reload();
  await page.locator("#source-library calcite-card").filter({ hasText: "Keep server" }).getByRole("button", { name: "View plan" }).click();
  await page.locator("#workspace-sources").click();
  await page.locator("#source-name input").fill("Unfinished new source");
  const remove = page.locator("#source-library calcite-card").filter({ hasText: "Delete device" }).getByRole("button", { name: "Delete source", exact: true });
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioEditorBusy", { detail: true })));
  await expect(remove).toBeDisabled();
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioEditorBusy", { detail: false })));
  await remove.click();
  await expect(page.locator("#delete-source-cancel").getByRole("button")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(remove).toBeFocused();
  await remove.click();
  await page.locator("#delete-source-confirm").click();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished new source");
  await expect(page.locator("#source-library calcite-card")).toHaveCount(1);
  await expect(page.locator("#imagery-source")).toHaveJSProperty("value", "keep");
  await page.locator("#save-workspace").click();
  const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), WORKSPACE_KEY);
  expect(saved.sources).toHaveLength(1);
  expect(saved.sources[0]).toMatchObject(workspace.sources[1]);
  expect(saved.sources[0].registeredAccount).toBe("https://organization.example.test/portal|studio-owner");
  expect(saved.drafts).toEqual(workspace.drafts.slice(1));
  expect(saved.collection).toBe("keep-collection");
});

test("cloud source types reject credential URLs and cannot silently save unconfigured plans", async ({ page }) => {
  await page.goto("/");
  const picker = page.locator("#source-kind");
  await picker.click();
  await picker.locator('calcite-combobox-item[value="azure"]').click();
  await page.locator("#source-name input").fill("Cloud imagery");
  await page.locator("#source-location input").fill("https://account.blob.core.windows.net/imagery?sig=secret");
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("without credentials");
  await page.locator("#source-location input").fill("https://account.blob.core.windows.net/imagery");
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("Studio's storage connection is not configured");
  await expect(page.locator("#source-library")).toBeEmpty();
  await picker.click();
  await picker.locator('calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-location input").fill("s3://imagery-demo/test");
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("Studio's storage connection is not configured");
  await expect(page.locator("#source-library")).toBeEmpty();
});

test("corrupt saved metadata is not overwritten after source picker simplification", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(key => localStorage.setItem(key, '{"version":99}'), WORKSPACE_KEY);
  await page.reload();
  await expect(page.locator("#workspace-message")).toContainText("could not be restored");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#workspace-message")).toContainText("not been overwritten");
  expect(await page.evaluate(key => localStorage.getItem(key), WORKSPACE_KEY)).toBe('{"version":99}');
});

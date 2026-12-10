import { openStudioSection, studioAccount, test, expect, type Page } from "./fixtures.ts";
import { manualDraft } from "../../src/domain.ts";
import { expectNoPanelOverflow, expectReadableText } from "./layout.ts";

const group = "a".repeat(32);
const privateLocation = "https://account.blob.core.windows.net/private/";
const stacLocation = "https://catalog.example.test/stac/collections/survey/items";
const catalog = "https://geoportal.example.test/geoportal/stac";

// Private viewing only applies to imagery read from a connected Blob container or S3 bucket.
function privateImagery() {
  const source = { id: "private-source", name: "Private imagery", kind: "azure", location: privateLocation, assetBase: "", inventory: [] };
  const draft = { ...manualDraft(), id: "scene", title: "Private scene", datetime: "2024-06-08T10:46:31Z",
    bbox: [4, 52, 5, 53], href: `${privateLocation}scene.tif`, filename: "scene.tif",
    origin: { sourceId: source.id, path: "scene.tif", size: 1024, modified: 1717843591000, sourceKind: "azure",
      sourceLocation: privateLocation, sourceAssetBase: privateLocation, sourceTargetId: "local",
      sourceUsername: "fixture-user", sourceThumbnailPath: "scene.thumbnail.jpg" } };
  return { source, draft };
}

// A static STAC item keeps its provider's public links, so it has no Blob/S3 source kind.
function publicStac(id = "stac-scene") {
  const source = { id: "stac-source", name: "Public catalog", kind: "stac", location: stacLocation, assetBase: "", inventory: [] };
  const draft = { ...manualDraft(), id, title: `Public ${id}`, datetime: "2024-06-08T10:46:31Z", source: "stac",
    bbox: [4, 52, 5, 53], href: `https://assets.example.test/${id}.tif`, filename: `${id}.json`,
    origin: { sourceId: source.id, path: id, size: 0, modified: 1717843591000 } };
  return { source, draft };
}

test("a shared device does not restore another Studio user's viewer groups", async ({ page }) => {
  const { source, draft } = privateImagery();
  const saved = { version: 1, sources: [source], drafts: [draft], collection: "private-pilot",
    catalog, browserAssets: true, assetGroups: [group],
    assetGroupAccount: `${studioAccount.portalUrl}|someone-else` };
  await page.addInitScript(saved => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved)), saved);
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#asset-access-summary")).toContainText("publisher only");
  await page.locator("#asset-access-change").click();
  await expect(page.locator("#asset-groups-status")).toContainText("No groups selected");
});

test("starting a sample batch leaves the saved private review and its viewer groups untouched", async ({ page }) => {
  const { source, draft } = privateImagery();
  await page.addInitScript(saved => {
    if (!localStorage.getItem("stac-studio.workspace.v1")) localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved));
  }, { version: 1, sources: [source], drafts: [draft], collection: "private-pilot", catalog,
    browserAssets: true, assetGroups: [group], assetGroupAccount: `${studioAccount.portalUrl}|${studioAccount.username}` });
  await page.goto("/");
  await page.locator("#resume-review").click();
  await expect(page.locator("#asset-access-summary")).toContainText("publisher + 1 group");
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#review-run-new").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#item-list")).not.toContainText("Private scene");
  await expect(page.locator("#asset-access-summary")).toContainText("original links");
  await page.emulateMedia({ forcedColors: "active" });
  await page.locator("#asset-access-change").press("Enter");
  await page.locator("#browser-assets").click();
  await expect(page.locator("#asset-groups-status")).toContainText("No groups selected");
  await expect(page.locator("#asset-access-change .when-open")).toBeVisible();
  await page.reload();
  await page.locator("#resume-review").click();
  await expect(page.locator("#asset-access-summary")).toContainText("publisher + 1 group");
  await expect(page.locator("#item-list")).toContainText("Private scene");
});

test("private collection groups survive reload and require renewed publication review", async ({ page }, info) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("stac-studio.workspace.v1")) localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts: [], collection: "private-pilot", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  });
  await page.route("**/api/studio/groups", route => route.fulfill({ json: { groups: [{ id: group, title: "Imagery viewers" }] } }));
  const { source, draft } = privateImagery();
  await page.addInitScript(({ source, draft }) => {
    const saved = JSON.parse(localStorage.getItem("stac-studio.workspace.v1") || "{}");
    saved.sources = [source];
    saved.drafts = [draft];
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved));
  }, { source, draft });
  await page.route("**/api/geoportal/local/session", route => route.fulfill({
    json: { signedIn: true, username: "fixture-user", csrf: "fixture-csrf" }
  }));
  let reviewed = 0;
  await page.route("**/api/geoportal/local/plan", route => {
    const body = route.request().postDataJSON();
    expect(body.browserAssets).toBe(true);
    expect(body.canonicalAssets).toBe(false);
    expect(body.assetGroups).toEqual([group]);
    reviewed++;
    return route.fulfill({ json: { id: "11111111-1111-4111-8111-111111111111", mode: "create", browserAssets: true,
      assetGroups: [group], privateAssets: 1, collectionId: "private-pilot", itemCount: 1,
      username: "fixture-user", target: "https://geoportal.example.test/geoportal" } });
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#asset-access-summary")).toContainText("original links");
  const disclosure = page.locator("#asset-access-change");
  await expect(disclosure).toHaveAccessibleName(/Asset access & viewer groups.*Show settings/);
  await disclosure.press("Enter");
  await expect(disclosure).toHaveAccessibleName(/Hide settings/);
  await expect(page.locator("#stac-workspace #asset-access")).toBeVisible();
  await expect(page.locator("#imagery-workspace")).toBeHidden();
  await expect(page.locator("#browser-assets")).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("checkbox", { name: "Enable private Geoportal viewing and downloads through Studio" })).toBeFocused();
  await page.locator("#browser-assets").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("#publisher-account")).toContainText("fixture-user");
  await expect(page.locator("#asset-access-summary")).toContainText("Assets: private viewing · publisher only");
  await expect(page.locator("#asset-access-summary")).not.toContainText("sign-in required");
  await page.locator("#ack").click();
  await expect(page.locator("#asset-access")).toHaveJSProperty("open", true);
  await page.locator("#browser-assets").click();
  await page.locator("#browser-assets").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await disclosure.press("Space");
  await expect(page.locator("#private-asset-options")).toBeHidden();
  await disclosure.press("Enter");
  await page.locator("#asset-groups-load").click();
  await page.locator("#asset-groups input").fill("Imagery");
  await expect(page.getByRole("option", { name: "Imagery viewers", exact: true })).toBeVisible();
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("calcite-mode-dark", dark), dark);
    for (const selector of ["#asset-access-change .when-open", "#asset-access-summary", "#asset-groups-status"])
      await expectReadableText(page.locator(selector));
    await expectReadableText(page.locator("#asset-groups-load").getByRole("button"));
    await expectReadableText(page.locator("#asset-groups calcite-combobox-item").getByText("Imagery viewers", { exact: true }));
  }
  await page.screenshot({ path: info.outputPath("private-group-picker.png") });
  await page.locator(`#asset-groups calcite-combobox-item[value="${group}"]`).click();
  await page.locator("#asset-groups input").press("Escape");
  await expect(page.locator("#asset-groups-status")).toContainText("1 viewer group");
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#asset-access-summary")).toContainText("publisher + 1 group");
  await page.locator("#asset-access-change").click();
  await expect(page.getByRole("checkbox", { name: "Enable private Geoportal viewing and downloads through Studio" })).toBeChecked();
  await expect(page.locator("#asset-groups-status")).toContainText("1 viewer group");
  await page.locator("#workspace-stac").click();
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toContainText("1 selected group");
  await page.getByRole("button", { name: "Publication details", exact: true }).click();
  await expect(page.locator("#publisher-plan-details")).toContainText("1 selected ArcGIS group");
  await expect(page.locator("#publisher-access-warning")).toContainText("reviewed viewer policy");
  await expectNoPanelOverflow(page);
  expect(reviewed).toBe(1);
  await page.locator("#publisher-cancel").click();
  await expect(page.locator("#asset-access")).toHaveJSProperty("open", true);
  await page.locator("#browser-assets").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await expectNoPanelOverflow(page);
});

const localPlan = (overrides: Record<string, unknown> = {}) => ({ id: "11111111-1111-4111-8111-111111111111", mode: "create",
  collectionId: "private-pilot", itemCount: 2, username: "fixture-user", target: "https://geoportal.example.test/geoportal",
  privateAssets: 0, browserAssets: false, assetGroups: [], ...overrides });

async function openSignedInBatch(page: Page, sources: unknown[], drafts: unknown[], extra: Record<string, unknown> = {}) {
  await page.addInitScript(saved => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved)),
    { version: 1, sources, drafts, collection: "private-pilot", catalog, ...extra });
  await page.route("**/api/geoportal/local/session", route => route.fulfill({
    json: { signedIn: true, username: "fixture-user", csrf: "fixture-csrf" }
  }));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
}

test("a saved private-viewing choice does not follow public static STAC items", async ({ page }) => {
  const { source, draft } = publicStac();
  const bodies: Record<string, unknown>[] = [];
  await page.route("**/api/geoportal/local/plan", route => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: localPlan({ itemCount: 1 }) });
  });
  await openSignedInBatch(page, [source], [draft], { browserAssets: true });
  await expect(page.locator("#asset-access-summary")).toContainText("original links");
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ browserAssets: false, assetGroups: [] });
  await expect(page.locator("#asset-access-confirmation")).toContainText("original links");
});

test("a batch with items outside the private sources can switch to original links without publishing", async ({ page }) => {
  const privateScene = privateImagery(), staticScene = publicStac();
  const bodies: Record<string, unknown>[] = [];
  const published: string[] = [];
  await page.route("**/api/geoportal/local/publish", route => {
    published.push(route.request().url());
    return route.fulfill({ status: 500, json: { error: "Publishing must not start." } });
  });
  await page.route("**/api/geoportal/local/plan", route => {
    const body = route.request().postDataJSON();
    bodies.push(body);
    if (body.browserAssets) return route.fulfill({ status: 422, json: {
      error: "1 of 2 items link to files outside your connected private sources, so Geoportal can't show them privately. Connect that Blob container or S3 bucket in Sources, or use the original links.",
      code: "private_viewing", details: { unmatched: 1, total: 2, examples: ["stac-scene"] }
    } });
    return route.fulfill({ json: localPlan() });
  });
  await openSignedInBatch(page, [privateScene.source, staticScene.source], [privateScene.draft, staticScene.draft], { browserAssets: true });
  await expect(page.locator("#asset-access-summary")).toContainText("private viewing");
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  const recover = page.locator("#publisher-status-action");
  await expect(page.locator("#publisher-status")).toContainText("outside your connected private sources");
  await expect(recover).toBeVisible();
  await expect(recover).toHaveText("Use original links");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await expectNoPanelOverflow(page);
  await recover.click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  expect(bodies.map(body => body.browserAssets)).toEqual([true, false]);
  await expect(page.locator("#asset-access-confirmation")).toContainText("original links");
  await expect(recover).toBeHidden();
  expect(published).toEqual([]);
  await page.locator("#publisher-cancel").click();
  await openStudioSection(page, "Log");
  await expect(page.locator("#activity-log-dialog")).toContainText("outside your connected private sources");
  await expect(page.locator("#activity-log-dialog")).toContainText("Private viewing is off for this batch");
});

test("private asset viewer opens the protected preview and original download without loading the editor", async ({ page }, info) => {
  const asset = "/imagery/fixture.signature/scene.tif";
  const preview = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 256; canvas.height = 144;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable for the synthetic preview fixture.");
    const gradient = context.createLinearGradient(0, 0, 256, 144);
    gradient.addColorStop(0, "#276b44"); gradient.addColorStop(1, "#408ac4");
    context.fillStyle = gradient; context.fillRect(0, 0, 256, 144);
    return canvas.toDataURL("image/png");
  });
  await page.route("**/imagery/fixture.signature/scene.tif?info=1", route => route.fulfill({
    json: { name: "scene.tif", size: 1024, preview: `${new URL(route.request().url()).origin}/imagery/preview.signature/preview.png` }
  }));
  await page.route("**/imagery/preview.signature/preview.png", route => route.fulfill({
    contentType: "image/png", body: Buffer.from(preview.split(",")[1], "base64")
  }));
  await page.route("**/imagery/fixture.signature/scene.tif?download=1", route => route.fulfill({
    contentType: "application/octet-stream", headers: { "Content-Disposition": 'attachment; filename="scene.tif"' }, body: "original"
  }));
  await page.goto("/?asset=" + encodeURIComponent(asset));
  await expect(page.locator("#private-asset-name")).toHaveText("scene.tif");
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#private-asset-preview")).toBeVisible();
  await expect(page.locator("#private-asset-preview")).toHaveJSProperty("naturalWidth", 256);
  await expect(page.locator("#connections-menu")).toBeHidden();
  const waiting = page.waitForEvent("download");
  await page.locator("#private-asset-download").click();
  expect((await waiting).suggestedFilename()).toBe("scene.tif");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("private-asset-viewer.png"), fullPage: true });
});

test("private asset viewer denies unrelated users without exposing download or preview", async ({ page }) => {
  await page.route("**/imagery/fixture.signature/scene.tif?info=1", route => route.fulfill({ status: 403, body: "Denied" }));
  await page.goto("/?asset=" + encodeURIComponent("/imagery/fixture.signature/scene.tif"));
  await expect(page.locator("#private-asset-status")).toContainText("not the publisher");
  await expect(page.locator("#private-asset-download")).toBeHidden();
  await expect(page.locator("#private-asset-preview")).toBeHidden();
});

test("private asset entry waits for sign-in and clears access on local sign-out", async ({ page }) => {
  let signedIn = false, reads = 0;
  await page.route("**/api/studio/oauth-pending", route => route.fulfill({ json: { pending: false } }));
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, signedIn } }));
  await page.route("**/api/studio/logout", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    signedIn = false;
    return route.fulfill({ json: { ...studioAccount, signedIn: false } });
  });
  await page.route("**/imagery/fixture.signature/scene.tif?info=1", route => {
    reads++;
    return route.fulfill({ json: { name: "scene.tif", size: 1024, preview: null } });
  });
  await page.goto("/?asset=" + encodeURIComponent("/imagery/fixture.signature/scene.tif"));
  await expect(page.locator("#studio-signin")).toBeVisible();
  await expect(page.locator("#private-asset-viewer")).toBeHidden();
  expect(reads).toBe(0);
  signedIn = true;
  await page.locator("#studio-check-setup").click();
  await expect(page.locator("#private-asset-name")).toHaveText("scene.tif");
  await expect(page.locator("#private-asset-download")).toBeVisible();
  await page.locator("#studio-signout").click();
  await expect(page.locator("#studio-signin")).toBeVisible();
  await expect(page.locator("#private-asset-viewer")).toBeHidden();
  await expect(page.locator("#private-asset-download")).toBeHidden();
  await expect(page.locator("#private-asset-preview")).not.toHaveAttribute("src", /.+/);
  expect(new URL(page.url()).searchParams.get("asset")).toBe("/imagery/fixture.signature/scene.tif");
  expect(reads).toBe(1);
});

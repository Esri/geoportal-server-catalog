import { openStudioSection, test, expect, openGeoportalAccount, studioAccount, type Page } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";
import { readFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { manualDraft } from "../../src/domain.ts";

const report = {
  version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
  properties: { datetime: "2024-06-19T10:23:21.000Z", "oi:camera_heading": 0, "studio:camera_make": "Fixture",
    "oi:camera_pitch": -30, "oi:camera_roll": 10, "oi:horizontal_field_of_view": 90,
    "oi:vertical_field_of_view": 60, "oi:image_rotation": 90,
    "studio:camera_orientation_source": "Skydio CameraOrientationNED; source roll,pitch,yaw NED degrees",
    "studio:camera_focal_length_pixels": [2000, 1500] },
  asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 },
  extensions: ["https://stac-extensions.github.io/file/v2.1.0/schema.json"],
  facts: ["Source camera metadata"], warnings: ["Capture point, not footprint"], missing: ["license and providers"]
};
const preview = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6foAAAAASUVORK5CYII=",
  width: 1, height: 1, method: "Synthetic fixture",
  href: "https://studio.example.test/thumbnails/" + "a".repeat(64) + ".png" };
const automationRequests: Record<string, unknown>[] = [];
async function fixture(page: Page, extraction: unknown = report, signIn = true) {
  const calls: string[] = [];
  automationRequests.length = 0;
  let signedIn = false;
  let signedInTarget = "";
  await page.route("**/api/sources/**", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "registry") return route.fallback();
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    if (operation === "connections") return route.fulfill({ json: { connections: [] } });
    if (operation === "list") {
      calls.push("source-list");
      return route.fulfill({ json: {
        location: route.request().postDataJSON().location,
        files: [{ path: "photo.jpg", size: 4, modified: 0, etag: '"fixture"' }],
        folder: "", folders: [], otherFiles: [], nextCursor: null,
        skippedCount: 0, assetBase: "https://imagery.example.test/"
      } });
    }
    expect(operation).toBe("extract");
    calls.push("extract-source");
    expect(route.request().postDataJSON().etag).toBe('"fixture"');
    return route.fulfill({ json: extraction });
  });
  await page.route("**/api/geoportal/**", async route => {
    const request = route.request(), url = new URL(request.url()), operation = url.pathname.split("/").at(-1)!;
    const targetId = url.pathname.split("/").at(-2);
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (operation === "automation") {
      if (request.method() === "POST") automationRequests.push(request.postDataJSON());
      return send({ workflows: automationRequests.length ? [{ id: "src-1", label: "azure test", source: "azure", mode: "files",
        collectionId: "azure-test", intervalMinutes: 1440, enabled: true, running: false, credentialReady: true, custom: true,
        location: "https://testaccount.blob.core.windows.net/imagery/approved/", publisher: "tester",
        lastScan: null, nextRun: 0, error: null, policy: "New records only.", diagnostics: [], counts: [], attention: [] }] : [] });
    }
    if (operation === "config") return send({ enabled: true, automationEnabled: true, automationSetup: true, sourceExtraction: { enabled: true, maxBytes: 536870912 },
      defaultTarget: "local", targets: [
        { id: "local", label: "Local test identity", target: "https://geoportal.example.test/addon-test" },
        { id: "second", label: "Second test identity", target: "https://second.example.test/geoportal" }
      ] });
    if (operation === "session") return send(signedIn && signedInTarget === targetId ? { signedIn: true, username: "tester", csrf: "fixture" } : { signedIn: false });
    calls.push(operation);
    if (operation === "login") {
      expect(request.postDataJSON()).toEqual({ username: "tester", password: "test-password" });
      signedIn = true;
      signedInTarget = targetId!;
      return send({ username: "tester", csrf: "fixture" });
    }
    if (operation === "logout") { signedIn = false; return send({ signedOut: true }); }
    expect(signedIn).toBe(true);
    expect(targetId).toBe(signedInTarget);
    expect(request.headers()["x-studio-csrf"]).toBe("fixture");
    if (operation === "source-roots") return send({ roots: [
      { kind: "s3", location: "s3://imagery-test/approved/", assetBase: "https://imagery.example.test/" },
      { kind: "azure", location: "https://testaccount.blob.core.windows.net/imagery/approved/", assetBase: "https://imagery.example.test/" },
      { kind: "server", label: "Open Aerial", location: "/approved/imagery", assetBase: "https://imagery.example.test/" }
    ] });
    if (operation === "extract-upload") {
      expect(url.searchParams.get("consent")).toBe("true");
      expect(request.headers()["content-type"]).toBe("application/octet-stream");
      expect(request.postDataBuffer()?.toString()).toBe("test");
      return send(extraction);
    }
    if (operation === "source-list") return send({
      location: request.postDataJSON().location,
      files: [{ path: "photo.jpg", size: 4, modified: 0, etag: '"fixture"' }],
      skippedCount: 0, assetBase: "https://imagery.example.test/"
    });
    if (operation === "source-products-list") return send({
      location: request.postDataJSON().location,
      assetBase: "https://imagery.example.test/",
      packages: [{ key: "roads.gpkg", prefix: "", files: [
        { path: "roads.gpkg", size: 4, modified: 0, etag: '"fixture"' }
      ] }],
      diagnostics: []
    });
    if (operation === "extract-products") return send({
      facts: { reader: "GDAL/OGR" }, warnings: [],
      items: [{
        item: { type: "Feature", stac_version: "1.0.0", stac_extensions: [], id: "roads-layer",
          collection: "source", properties: { title: "Roads", datetime: null, "studio:source_layer": "roads" },
          geometry: null, bbox: null, assets: { data: { href: "https://imagery.example.test/roads.gpkg",
            type: "application/geopackage+sqlite3", roles: ["data"] } }, links: [] },
        assetPaths: { data: "roads.gpkg" }, sourcePaths: { data: "roads.gpkg" }, warnings: []
      }]
    });
    if (operation === "extract-source") {
      expect(request.postDataJSON().etag).toBe('"fixture"');
      return send(extraction);
    }
    throw new Error(`Unexpected request: ${operation}`);
  });
  await page.goto("/");
  await expect(page.locator("#source-extraction")).toBeVisible();
  await expect(page.locator('form:not(#studio-setup-unlock)').filter({ has: page.locator('calcite-input[type="password"]') })).toHaveCount(1);
  if (!signIn) return calls;
  await openGeoportalAccount(page);
  await page.locator("#publisher-username input").fill("tester");
  await page.locator("#publisher-password input").fill("test-password");
  await page.locator("#publisher-signin").click();
  await expect(page.locator("#source-extraction-status")).toContainText("Signed in as tester");
  return calls;
}

test("self-service folders preserve custom names and expose exact copyable data links", async ({ page }, info) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.defineProperty(window, "copiedUrls", { value: copied });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  });
  const calls = await fixture(page);
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await expect(page.locator("#source-name input")).toHaveValue("Open Aerial");
  await expect(page.locator("#source-location input")).toHaveValue("/approved/imagery");
  await expect(page.locator("#source-location input")).toBeHidden();
  await expect(page.locator("#source-access-step")).toBeHidden();
  await page.locator("#source-name input").fill("My aerial imagery");
  await page.route("**/api/geoportal/local/source-roots", route => route.fulfill({ json: { roots: [
    { kind: "server", label: "Open Aerial", location: "/approved/imagery", assetBase: "https://imagery.example.test/" },
    { kind: "server", label: "Second approved collection", location: "/approved/second", assetBase: "https://imagery.example.test/second/" }
  ] } }));
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioSourceAccessChanged")));
  const picker = page.locator("#source-root");
  await expect(picker.locator("calcite-combobox-item")).toHaveCount(2);
  await picker.click();
  await expect(picker.getByRole("option", { name: "Second approved collection" })).toBeVisible();
  await expect(picker.locator('calcite-combobox-item[value="/approved/second"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("named-resources-menu.png"), animations: "disabled" });
  await picker.getByRole("combobox").press("Escape");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await picker.click();
  await picker.locator('calcite-combobox-item[value="/approved/second"]').click();
  await expect(page.locator("#source-name input")).toHaveValue("My aerial imagery");
  await expect(page.locator("#source-location input")).toHaveValue("/approved/second");
  await picker.click();
  await picker.locator('calcite-combobox-item[value="/approved/imagery"]').click();
  await expect(page.locator("#source-name input")).toHaveValue("My aerial imagery");
  await page.route("**/api/geoportal/local/source-list", route => route.fulfill({ json: {
    location: "/approved/imagery", files: [{ path: "area one/photo #1.jpg", size: 4, modified: 0, etag: '"fixture"' }],
    skippedCount: 0, assetBase: "https://imagery.example.test/"
  } }));
  await page.locator("#create-source").click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#asset-details")).toHaveJSProperty("expanded", false);
  await page.getByRole("button", { name: "Data link", exact: true }).click();
  const url = "https://imagery.example.test/area%20one/photo%20%231.jpg";
  await expect(page.locator("#href input")).toHaveValue(url);
  await expect(page.locator("#asset-open")).toHaveAttribute("href", url);
  await page.locator("#asset-copy").click();
  await expect(page.locator("#asset-link-status")).toHaveText("Data URL copied.");
  expect(await page.evaluate(() => Reflect.get(window, "copiedUrls"))).toEqual([url]);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); }
  } }));
  await page.locator("#asset-copy").click();
  await expect(page.locator("#asset-link-status")).toContainText("copy it manually");
  await expect(page.locator("#href input")).toHaveValue(url);
  await expect(page.locator("#ack")).toHaveJSProperty("checked", false);
  await expect(page.getByText("Before export or import", { exact: true })).toHaveCount(0);
  expect(calls).not.toContain("publish");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("data-resource-link.png"), animations: "disabled" });
});

test("self-service source sign-in returns to drafts and Geoportal links follow destination", async ({ page }) => {
  await fixture(page, report, false);
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-name input").fill("Unfinished source");
  await expect(page.locator("#source-next-step")).toHaveText("Sign in to Geoportal");
  await expect(page.locator("#create-source").getByRole("button")).toBeDisabled();
  await page.locator("#source-next-step").click();
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#connection-open-geoportal")).toHaveAttribute("href", "https://geoportal.example.test/addon-test/");
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="second"]').click();
  await expect(page.locator("#connection-open-geoportal")).toHaveAttribute("href", "https://second.example.test/geoportal/");
  await expect(page.locator("#source-root calcite-combobox-item")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#source-next-step").getByRole("button")).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished source");
  await page.locator("#source-next-step").click();
  await page.locator("#publisher-username input").fill("tester");
  await page.locator("#publisher-password input").fill("test-password");
  await page.locator("#publisher-signin").click();
  await expect(page.locator("#source-access-step")).toBeHidden();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished source");
  await expect(page.locator("#source-location input")).toHaveValue("/approved/imagery");
  await openStudioSection(page, "Connections");
  await expect(page.locator("#resources-open-geoportal")).toHaveAttribute("href", "https://second.example.test/geoportal/");
});

test("self-service owner grants use the signed-in account but require explicit consent", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await fixture(page);
  await page.route("**/api/geoportal/local/source-roots", route => route.fulfill({ json: { roots: [] } }));
  await page.route("**/api/source-setup/status", route => route.fulfill({ json: {
    enabled: true, message: "Choose an approved folder.", grants: [],
    folders: [{ id: "aerial", label: "Open Aerial", location: "/approved/imagery", assetBase: "https://imagery.example.test/" }]
  } }));
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioSourceAccessChanged")));
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await expect(page.locator("#source-next-step")).toHaveText("Manage folder access");
  await page.locator("#source-next-step").click();
  await expect(page.locator("#source-setup-use-account")).toHaveText("Add tester");
  await page.locator("#source-setup-users input").fill("existing-user");
  await page.locator("#source-setup-consent").click();
  await page.locator("#source-setup-use-account").click();
  await expect(page.locator("#source-setup-users input")).toHaveValue("existing-user, tester");
  await expect(page.locator("#source-setup-consent")).toHaveJSProperty("checked", false);
  await expect(page.locator("#source-setup-save").getByRole("button")).toBeDisabled();
  await page.locator("#source-setup-use-account").click();
  await expect(page.locator("#source-setup-users input")).toHaveValue("existing-user, tester");
  await page.locator("#source-setup-target").click();
  await page.locator('#source-setup-target calcite-combobox-item[value="second"]').click();
  await expect(page.locator("#source-setup-use-account")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#source-next-step").getByRole("button")).toBeFocused();
  await page.route("**/api/source-setup/save", async route => {
    expect(route.request().postDataJSON()).toEqual({ folderId: "aerial", targetId: "local", users: ["tester"], confirm: true });
    await page.route("**/api/geoportal/local/source-roots", roots => roots.fulfill({ json: { roots: [
      { kind: "server", label: "Open Aerial", location: "/approved/imagery", assetBase: "https://imagery.example.test/" }
    ] } }));
    return route.fulfill({ json: { saved: true, message: "Source access saved." } });
  });
  await page.locator("#source-next-step").click();
  await page.locator("#source-setup-target").click();
  await page.locator('#source-setup-target calcite-combobox-item[value="local"]').click();
  await page.locator("#source-setup-use-account").click();
  await page.locator("#source-setup-consent").click();
  await page.locator("#source-setup-save").click();
  await expect(page.locator("#source-setup-message")).toHaveText("Source access saved.");
  await expect(page.locator("#source-access-step")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#source-setup-open").getByRole("button")).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Open Aerial");
  expect(errors).toEqual([]);
});

test("self-service members get an access request step rather than administrator controls", async ({ page }) => {
  await fixture(page);
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false } }));
  await page.route("**/api/geoportal/local/source-roots", route => route.fulfill({ json: { roots: [] } }));
  await page.reload();
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioGeoportalSessionChanged",
    { detail: { targetId: "local", signedIn: true } })));
  await expect(page.locator("#source-extraction-status")).toContainText("Signed in as tester");
  await expect(page.locator("#source-access-message")).toContainText("Ask the Studio operator for folder access");
  await expect(page.locator("#source-next-step")).toHaveText("View connection");
  await expect(page.locator("#source-setup-open")).toBeHidden();
  await expect(page.locator("#create-source").getByRole("button")).toBeDisabled();
  await page.locator("#source-next-step").click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#connection-storage-open")).toHaveCount(0);
});

test("cloud storage accepts a path without discovery or folder rules", async ({ page }) => {
  const calls = await fixture(page);
  await page.route("**/api/geoportal/local/source-roots", route => route.fulfill({ json: { roots: [] } }));
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioSourceAccessChanged")));
  for (const kind of ["azure", "s3"]) {
    await page.locator("#source-kind").click();
    await page.locator(`#source-kind calcite-combobox-item[value="${kind}"]`).click();
    await expect(page.locator("#source-access-step")).toBeHidden();
    await expect(page.locator("#source-location input")).toBeVisible();
    await expect(page.locator("#source-setup-open")).toBeHidden();
    await expect(page.locator("#create-source").getByRole("button")).toBeEnabled();
  }
  expect(calls).not.toContain("source-list");
  expect(calls).not.toContain("publish");
});

test("self-service advanced subfolders survive busy renders without widening the selected scope", async ({ page }) => {
  await fixture(page);
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.getByRole("button", { name: "Folder path (advanced)", exact: true }).click();
  await page.locator("#source-location input").fill("/approved/imagery/area one");
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioEditorBusy", { detail: true })));
  await expect(page.locator("#source-root").getByRole("combobox")).toBeDisabled();
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioEditorBusy", { detail: false })));
  await expect(page.locator("#source-root").getByRole("combobox")).toBeEnabled();
  await expect(page.locator("#source-location input")).toHaveValue("/approved/imagery/area one");
  let requestedLocation = "";
  await page.route("**/api/geoportal/local/source-list", route => {
    requestedLocation = route.request().postDataJSON().location;
    return route.fulfill({ json: {
      location: requestedLocation, files: [{ path: "photo.jpg", size: 4, modified: 0, etag: '"fixture"' }],
      skippedCount: 0, assetBase: "https://imagery.example.test/area%20one/"
    } });
  });
  await page.locator("#create-source").click();
  await expect(page.locator("#inventory-list")).toContainText("photo.jpg");
  expect(requestedLocation).toBe("/approved/imagery/area one");
});

test("generated imagery preview survives save and exports actual PNG bytes without publishing", async ({ page }, info) => {
  const calls = await fixture(page, { ...report, thumbnail: preview });
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-name input").fill("Preview imagery");
  await expect(page.locator("#source-location input")).toHaveValue("/approved/imagery");
  await page.locator("#create-source").click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#image-preview")).toBeVisible();
  await expect.poll(() => page.locator("#image-preview").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#image-preview")).toHaveAttribute("src", "data:image/png;base64," + preview.data);
  await page.locator("#ack").click();
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#download-catalog").click();
  const download = await downloadPromise;
  const archive = unzipSync(await readFile((await download.path())!));
  expect(Buffer.from(archive["thumbnails/000001.png"])).toEqual(Buffer.from(preview.data, "base64"));
  const item = JSON.parse(strFromU8(archive["items/000001.json"]));
  expect(item.assets.thumbnail.href).toBe("../thumbnails/000001.png");
  expect(strFromU8(archive["items/000001.xml"])).toContain("../thumbnails/000001.png");
  expect(calls).not.toContain("publish");
  expect(calls).not.toContain("plan");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("generated-preview-review.png"), animations: "disabled" });
});
test("shared destination changes apply to source access and require one new destination sign-in", async ({ page }) => {
  const calls = await fixture(page);
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#source-extraction-status")).toContainText("sign in once");
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="second"]').click();
  await expect(page.locator("#publisher-destination")).toHaveText("https://second.example.test/geoportal");
  const requests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/geoportal/")) requests.push(new URL(request.url()).pathname);
  });
  await page.locator("#publisher-password input").fill("test-password");
  await page.locator("#publisher-username input").fill("tester");
  await page.locator("#publisher-signin").click();
  await expect(page.locator("#source-extraction-status")).toContainText("Signed in as tester");
  expect(calls.filter(call => call === "login")).toHaveLength(2);
  expect(requests).toContain("/api/geoportal/second/login");
  expect(requests).toContain("/api/geoportal/second/source-roots");
  expect(requests.some(path => path.includes("/local/"))).toBe(false);
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#publisher-account")).toContainText("tester");
  await expect(page.locator("#publisher-login")).toBeHidden();
});
test("local folders without a hosted mapping explain the missing setup instead of inventing an asset URL", async ({ page }) => {
  const calls = await fixture(page);
  await page.route("**/api/geoportal/local/source-list", route => route.fulfill({ json: {
    location: "/approved/imagery", files: [{ path: "photo.jpg", size: 4, modified: 0, etag: '"fixture"' }],
    skippedCount: 0, assetBase: ""
  } }));
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-name input").fill("Unmapped folder");
  await expect(page.locator("#source-root")).toHaveJSProperty("value", "/approved/imagery");
  await expect(page.locator("#source-asset-settings")).toBeHidden();
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("configure its asset mapping");
  await expect(page.locator("#source-library calcite-card")).toHaveCount(0);
  expect(calls).not.toContain("extract-source");
});
test("source session expiry clears the one global account and reports why extraction cannot start", async ({ page }) => {
  const calls = await fixture(page);
  await page.route("**/api/geoportal/local/session", route => route.fulfill({ json: { signedIn: false } }));
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-name input").fill("Expired session");
  await expect(page.locator("#source-root")).toHaveJSProperty("value", "/approved/imagery");
  await page.locator("#create-source").click();
  await expect(page.locator("#publisher-account")).toHaveText("");
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-message")).toContainText("sign-in expired");
  await expect(page.locator("#workspace-message")).toContainText("Sign in to Geoportal in Connections");
  expect(calls).not.toContain("source-list");
});
test("server extraction preserves point metadata through save and export without device upload", async ({ page }, info) => {
  const calls = await fixture(page);
  await expect(page.locator("#publisher-account")).toContainText("tester");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await page.locator("#source-name input").fill("Photo test");
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await expect(page.locator("#source-location input")).toHaveValue("/approved/imagery");
  await page.locator("#create-source").click();
  await expect(page.locator("#extraction-consent")).toHaveCount(0);
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("server-extraction.png") });
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#readiness")).toHaveText("0 of 1 items ready for publication review");
  await expect(page.locator("#item-errors")).toContainText("A source thumbnail is required");
  await expect(page.locator("#west input")).toBeDisabled();
  await expect(page.locator("#datetime input")).toHaveValue("2024-06-19T10:23:21.000Z");
  await page.locator("#ack").click();
  const downloadPromise = page.waitForEvent("download");
  await page.locator("#download-catalog").click();
  const archive = unzipSync(await readFile((await (await downloadPromise).path())!));
  const item = JSON.parse(strFromU8(archive["items/000001.json"]));
  expect(item.geometry).toEqual(report.geometry);
  expect(item.properties["oi:camera_heading"]).toBe(0);
  expect(item.properties["studio:camera_make"]).toBe("Fixture");
  expect(item.properties["oi:camera_pitch"]).toBe(-30);
  expect(item.properties["oi:horizontal_field_of_view"]).toBe(90);
  expect(item.properties["oi:vertical_field_of_view"]).toBe(60);
  expect(item.properties["studio:camera_focal_length_pixels"]).toEqual([2000, 1500]);
  expect(item.assets.data.type).toBe("image/jpeg");
  expect(item.links_s).toBeUndefined();
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#readiness")).toHaveText("0 of 1 items ready for publication review");
  await expect(page.locator("#item-errors")).toContainText("A source thumbnail is required");
  await expect(page.locator("#west input")).toBeDisabled();
  await expectNoPanelOverflow(page);
  expect(calls.filter(operation => operation.startsWith("extract"))).toEqual(["extract-source"]);
});

test("dataset mode discovers a layer and adds its item as a review draft", async ({ page }) => {
  const calls = await fixture(page);
  await page.route("**/api/geoportal/local/source-roots", route => route.fulfill({ json: { roots: [
    { kind: "server", label: "Open Aerial", location: "/approved/imagery", assetBase: "https://imagery.example.test/" }
  ] } }));
  await page.locator("#create-source").click();
  const mode = page.locator("#extraction-mode");
  await mode.click();
  await mode.locator('calcite-combobox-item[value="products"]').click();
  const layer = page.locator('#inventory-list calcite-tree-item[data-kind="package"]');
  await expect(layer).toHaveJSProperty("label", "roads.gpkg");
  await expect(layer).toContainText("roads.gpkg");
  await page.getByRole("button", { name: "Select all datasets" }).click();
  await expect(layer).toHaveJSProperty("selected", true);
  await page.getByRole("button", { name: "Unselect all" }).click();
  await expect(layer).toHaveJSProperty("selected", false);
  await layer.click();
  await expect(page.locator("#inventory-to-stac")).toBeEnabled();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expect(page.locator("#item-list")).toContainText("Roads");
  expect(calls).not.toContain("publish");
});

test("a fresh extraction never mixes prior saved items or viewer settings into the new review", async ({ page }, info) => {
  const saved = { version: 1, sources: [], drafts: [{ ...manualDraft(), id: "previous", title: "Previous scene" }],
    collection: "old-review", catalog: "https://geoportal.example.test/addon-test/stac", canonicalAssets: true };
  await page.addInitScript(saved => {
    if (!localStorage.getItem("stac-studio.workspace.v1")) localStorage.setItem("stac-studio.workspace.v1", JSON.stringify(saved));
  }, saved);
  const calls = await fixture(page);
  await page.locator("#resume-review").click();
  await page.locator("#item-title input").fill("Unsaved previous edit");
  await page.locator("#workspace-sources").click();
  await page.locator("#create-source").click();
  let fail = true;
  await page.route("**/api/geoportal/local/extract-source", route => fail
    ? route.fulfill({ status: 422, json: { error: "Synthetic unsupported source" } }) : route.fallback());
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#extraction-progress-text")).toContainText("0 completed, 1 failed");
  await expect(page.locator("#review-run-choice")).not.toHaveAttribute("open", "");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-title input")).toHaveValue("Unsaved previous edit");
  await expect(page.locator("#asset-access-summary")).toContainText("ArcGIS Pro");
  fail = false;
  await page.locator("#workspace-imagery").click();
  await page.locator("#inventory-to-stac").click();
  const dialog = page.locator("#review-run-choice");
  await expect(dialog).toContainText("old-review · 1 item");
  await expect(page.locator("#review-run-cancel").getByRole("button")).toBeFocused();
  await page.screenshot({ path: info.outputPath("review-run-choice.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-title input")).toHaveValue("Unsaved previous edit");
  await page.locator("#review-search input").fill("Previous");
  await page.locator("#workspace-imagery").click();
  await page.locator("#inventory-to-stac").click();
  await page.locator("#review-run-new").click();
  await expect(page.locator("#item-list .item-button")).toHaveCount(1);
  await expect(page.locator("#item-title input")).not.toHaveValue("Unsaved previous edit");
  await expect(page.locator("#review-search input")).toHaveValue("");
  await expect(page.locator("#collection input")).toHaveValue("");
  await expect(page.locator("#asset-access-summary")).toHaveText("Assets: original links");
  await expect(page.locator("#ack")).not.toHaveAttribute("checked", "");
  await page.locator("#workspace-imagery").click();
  await page.locator("#repeat-imagery").click();
  await page.locator("#select-all-imagery").click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#review-run-add").getByRole("button")).toBeDisabled();
  await page.locator("#review-run-cancel").click();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1")!));
  expect(stored.drafts.map((draft: { id: string }) => draft.id)).toEqual(["previous"]);
  expect(calls).not.toContain("publish");
});

test("NAS selection toggles individual files and keeps empty files out of Select all", async ({ page }) => {
  const calls = await fixture(page);
  await page.route("**/api/geoportal/local/source-list", route => route.fulfill({ json: {
    location: "/approved/imagery", assetBase: "https://imagery.example.test/", skippedCount: 0,
    files: ["aerial/a.jpg", "aerial/b.jpg", "aerial/empty.jpg"].map((path, i) => ({
      path, size: i === 2 ? 0 : 4, modified: 0, etag: '"fixture"'
    }))
  } }));
  await page.locator("#create-source").click();
  const count = page.locator("#imagery-selection-status");
  await expect(count).toHaveText("2 selected.");
  await page.getByRole("button", { name: "Unselect all" }).click();
  await expect(count).toHaveText("0 selected.");
  await page.getByRole("button", { name: "Select all", exact: true }).click();
  await expect(count).toHaveText("2 selected.");
  const folder = page.locator('#inventory-list calcite-tree-item[data-path="aerial"]');
  await folder.focus(); await folder.press("ArrowRight");
  const first = folder.locator('calcite-tree-item[data-path="aerial/a.jpg"]');
  await first.click();
  await expect(count).toHaveText("1 selected.");
  await first.focus(); await first.press("Space");
  await expect(count).toHaveText("2 selected.");
  await expect(folder.locator('calcite-tree-item[data-path="aerial/empty.jpg"]')).toHaveJSProperty("selected", false);
  expect(calls).not.toContain("extract-source");
});

test("select all covers unopened pages; cancellation retains completed drafts and reports failed and untouched files", async ({ page }) => {
  await page.addInitScript(() => {
    const active: Record<string, string> = {};
    Object.defineProperty(window, "fixtureDownloadTypes", { value: active });
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = source => {
      const url = create(source);
      if (source instanceof Blob) active[url] = source.type;
      return url;
    };
    URL.revokeObjectURL = url => { delete active[url]; revoke(url); };
  });
  const calls = await fixture(page, report, false);
  const location = "s3://imagery-test/queue/", assetBase = "https://imagery.example.test/";
  const reads: string[] = [], listings: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/sources/list", route => {
    const { folder, cursor } = route.request().postDataJSON();
    listings.push(`${folder}:${cursor || ""}`);
    const paths = !folder ? [] : cursor ? ["nested/c.jpg", "nested/d.jpg"] : ["nested/a.jpg", "nested/b=synthetic-secret-path.jpg"];
    return route.fulfill({ json: { location, assetBase, folder, folders: folder ? [] : ["nested"], otherFiles: [],
      files: paths.map(path => ({ path, size: 4, modified: 0, etag: '"fixture"' })),
      skippedCount: 0, nextCursor: folder && !cursor ? "next" : null } });
  });
  await page.route("**/api/sources/extract", async route => {
    const { path } = route.request().postDataJSON();
    reads.push(path);
    if (reads.length === 1) return route.fulfill({ status: 429, json: { code: "extraction_busy" } });
    if (path.includes("b=")) return route.fulfill({ status: 422, json: { error: "sig=synthetic-secret-never-log" } });
    if (path.endsWith("c.jpg")) await held;
    return route.fulfill({ json: report });
  });
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  const selectAll = page.locator("#select-all-imagery");
  await selectAll.click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("4 selected.");
  await page.getByRole("button", { name: "Unselect all", exact: true }).click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  await selectAll.click();
  expect(listings).toEqual([":", "nested:", "nested:next"]);
  expect(reads).toEqual([]);
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#extraction-progress-text")).toContainText("Waiting for the extraction worker");
  await page.getByRole("button", { name: "Show extraction log" }).click();
  try {
    await expect.poll(() => reads.at(-1)).toBe("nested/c.jpg");
    await expect(page.locator("#extraction-meter")).toHaveJSProperty("value", 2);
    await page.getByRole("button", { name: "Cancel extraction" }).click();
    await expect(page.locator("#extraction-progress-text")).toContainText("no more files will start");
  } finally { release(); }
  await expect(page.locator("#extraction-progress-text")).toContainText("2 completed, 1 failed, 1 not started");
  const log = page.locator("#extraction-log");
  await expect(log).toContainText("nested/a.jpg — 1 draft created · worker busy 1×");
  await expect(log).toContainText("Entry 2 — Extraction failed (422)");
  await expect(log).toContainText("nested/d.jpg — Not started");
  await expect(log).not.toContainText("synthetic-secret");
  await expect(page.locator("#imagery-selection-status")).toHaveText("2 selected.");
  await expectNoPanelOverflow(page);
  const download = page.getByRole("link", { name: "Download log" });
  const logUrl = await page.locator("#extraction-log-download").evaluate(el => (el as HTMLCalciteButtonElement).href!);
  expect(await page.evaluate(url => Reflect.get(window, "fixtureDownloadTypes")[url], logUrl)).toContain("text/plain");
  const filePromise = page.waitForEvent("download");
  await download.click();
  const file = await filePromise;
  expect(file.suggestedFilename()).toMatch(/^extraction-.*\.txt$/);
  const downloaded = await readFile((await file.path())!, "utf8");
  expect(downloaded).toMatch(/Started \(UTC\): \d{4}-\d\d-\d\dT.*Z\nFinished \(UTC\): .*Z/);
  expect(downloaded).toContain("Selected: 4");
  expect(downloaded).toContain("2 completed, 1 failed, 1 not started");
  for (const entry of await log.locator("li").allTextContents()) expect(downloaded).toContain(entry);
  expect(downloaded).not.toMatch(/synthetic-secret|sig=|csrf|imagery-test|https?:\/\//i);
  await page.locator("#save-workspace").click();
  await page.route("**/api/studio/logout", route => route.fulfill({ json: { ...studioAccount, signedIn: false, csrf: undefined } }));
  await page.locator("#studio-signout").click();
  await expect(log.locator("li")).toHaveCount(0);
  await expect(page.locator("#extraction-log-download")).toBeHidden();
  expect(await page.evaluate(url => Reflect.get(window, "fixtureDownloadTypes")[url], logUrl)).toBeUndefined();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("2");
  expect(reads).toEqual(["nested/a.jpg", "nested/a.jpg", "nested/b=synthetic-secret-path.jpg", "nested/c.jpg"]);
  expect(calls).not.toContain("publish");
});

test("an account switch clears an in-flight log and cannot receive the previous account's drafts", async ({ page }) => {
  const start = "2030-01-03T10:00:00Z";
  await page.clock.install({ time: new Date(start) });
  let switched = false;
  await page.route("**/api/studio/session", route => route.fulfill({ json: switched
    ? { ...studioAccount, username: "other-owner" } : { ...studioAccount, expiresAt: "2030-01-03T10:10:00Z" } }));
  await page.route("**/api/sources/registry", route => switched ? route.fulfill({ json: { sources: [] } }) : route.fallback());
  await fixture(page);
  await page.route("**/api/geoportal/local/source-list", route => route.fulfill({ json: {
    location: "/approved/imagery", assetBase: "https://imagery.example.test/", skippedCount: 0,
    files: ["old-a.jpg", "old-b.jpg", "old-c.jpg"].map(path => ({ path, size: 4, modified: 0, etag: '"fixture"' }))
  } }));
  const reads: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/geoportal/local/extract-source", async route => {
    const { path } = route.request().postDataJSON(); reads.push(path);
    if (path === "old-b.jpg") await held;
    return route.fulfill({ json: report });
  });
  await page.locator("#create-source").click();
  await page.locator("#inventory-to-stac").click();
  try {
    await expect.poll(() => reads.length).toBe(2);
    await expect(page.locator("#extraction-log")).toContainText("old-a.jpg — 1 draft created");
    switched = true;
    await page.clock.fastForward(601000);
    await expect(page.locator("#studio-gate")).toBeVisible();
    await expect(page.locator("#extraction-log li")).toHaveCount(0);
    await page.locator("#studio-check-setup").click();
    await expect(page.locator("#studio-signout")).toHaveAttribute("title", /other-owner/);
  } finally { release(); }
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("0");
  await expect(page.locator("#extraction-log li")).toHaveCount(0);
  await expect(page.locator("#extraction-log-download")).toBeHidden();
  expect(reads).toEqual(["old-a.jpg", "old-b.jpg"]);
});

test("cancel while waiting for the worker does not retry or create a draft", async ({ page }) => {
  await fixture(page);
  let calls = 0;
  await page.route("**/api/geoportal/local/extract-source", route => {
    calls++;
    return route.fulfill({ status: 429, json: { code: "extraction_busy" } });
  });
  await page.locator("#create-source").click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#extraction-progress-text")).toContainText("Waiting for the extraction worker");
  await page.locator("#cancel-extraction").click();
  await expect(page.locator("#extraction-progress-text")).toContainText("0 completed, 0 failed, 1 not started");
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await expect(page.locator("#inventory-to-stac")).toHaveJSProperty("disabled", false);
  expect(calls).toBe(1);
});

test("generated source thumbnails require separate consent for each reviewed batch", async ({ page }) => {
  const calls = await fixture(page, { ...report, thumbnail: preview });
  const planId = "11111111-1111-4111-8111-111111111111";
  await page.route("**/api/geoportal/local/plan", route => {
    const { collectionId, items } = route.request().postDataJSON();
    expect(items[0].assets.thumbnail.href).toMatch(/^https:\/\/imagery\.example\.test\//);
    return route.fulfill({ json: { id: planId, mode: "create", collectionId, itemCount: 1,
      target: "https://geoportal.example.test/geoportal", username: "tester" } });
  });
  await page.route("**/api/geoportal/local/source-thumbnail", route => {
    calls.push("source-thumbnail");
    const { expectedHref, thumbnailHref } = route.request().postDataJSON();
    expect(thumbnailHref).toBe(preview.href);
    return route.fulfill({ json: { href: expectedHref, existed: false } });
  });
  await page.route("**/api/geoportal/local/publish", route => {
    calls.push("publish");
    expect(route.request().postDataJSON()).toEqual({ planId, confirm: true });
    return route.fulfill({ status: 409, json: { error: "Synthetic publication stopped." } });
  });
  await page.locator("#create-source").click();
  await page.locator("#inventory-to-stac").click();
  await page.locator("#publish-open").click();
  const consent = page.locator("#publisher-source-thumbnail-consent").getByRole("checkbox");
  const confirm = page.locator("#publisher-publish").getByRole("button");
  await expect(consent).toBeVisible();
  await expect(confirm).toBeDisabled();
  await consent.check();
  await expect(confirm).toBeEnabled();
  expect(calls).not.toContain("source-thumbnail");
  await page.locator("#publisher-cancel").click();
  await page.locator("#item-title input").fill("Revised before publication");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await page.locator("#publish-open").click();
  await expect(consent).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await consent.check();
  await confirm.click();
  await expect(page.locator("#publisher-message")).toContainText("Synthetic publication stopped");
  expect(calls.slice(-2)).toEqual(["source-thumbnail", "publish"]);
});
test("one global sign-in serves every workflow and sign-out revokes source access without publishing", async ({ page }, info) => {
  const calls = await fixture(page);
  await expect(page.locator("#publisher-account")).toContainText("tester");
  for (const id of ["workspace-stac", "workspace-imagery", "workspace-sources"]) {
    await page.locator(`#${id}`).click();
    await expect(page.locator("#publisher-account")).toContainText("tester");
    await expect(page.locator("#publisher-login")).toBeHidden();
  }
  await expect(page.locator("#account-menu")).toContainText("tester");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("shared-geoportal-connection.png"), animations: "disabled" });
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-account")).toHaveText("");
  await expect(page.locator("#source-extraction-status")).toContainText("sign in once");
  expect(calls).toEqual(["login", "source-roots", "logout"]);
});
for (const [kind, location] of [
  ["s3", "s3://imagery-test/approved/"],
  ["azure", "https://testaccount.blob.core.windows.net/imagery/approved/"],
  ["server", "/approved/imagery"]
]) test(`${kind} source loads inventory and extracts in one reviewed batch without publication`, async ({ page }, info) => {
  const calls = await fixture(page);
  if (kind !== "server") {
    const picker = page.locator("#source-kind");
    await picker.getByRole("combobox").press("ArrowDown");
    await picker.locator(`calcite-combobox-item[value="${kind}"]`).click();
  }
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", kind);
  await page.locator("#source-name input").fill(`${kind} test`);
  if (kind === "server") {
    const picker = page.locator("#source-root");
    await expect(picker.getByRole("combobox")).toBeVisible();
    await expect(picker).toHaveJSProperty("value", location);
    await page.screenshot({ path: info.outputPath(`${kind}-approved-roots.png`) });
  } else await page.locator("#source-location input").fill(location);
  await expect(page.locator("#source-location input")).toHaveValue(location);
  await expect(page.locator("#source-asset-settings")).toBeHidden();
  await page.locator("#create-source").click();
  await expect(page.locator("#imagery-source-status")).toContainText("Inventory listed");
  await expect(page.locator("#inventory-list")).toContainText("photo.jpg");
  await expect(page.locator("#imagery-selection-status")).toHaveText(kind === "server" ? "1 selected." : "0 selected.");
  await expect(page.locator("#extraction-upload")).toBeHidden();
  if (kind !== "server") {
    await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
    await page.locator('#inventory-list calcite-tree-item[data-path="photo.jpg"]').click();
  }
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#readiness")).toHaveText("0 of 1 items ready for publication review");
  await expect(page.locator("#item-errors")).toContainText("A source thumbnail is required");
  await expect(page.locator("#href input")).toHaveValue("https://imagery.example.test/photo.jpg");
  await expect(page.locator("#asset-field")).toBeHidden();
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as tester");
  await expect(page.locator("#technical-details")).not.toHaveAttribute("expanded", "");
  expect(calls).toEqual(["login", "source-roots", "source-list", "extract-source"]);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath(`${kind}-extracted.png`) });
});

test("a connected Blob source can keep a new collection updated after explicit consent", async ({ page }) => {
  await fixture(page);
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="azure"]').click();
  await page.locator("#source-name input").fill("azure test");
  await page.locator("#source-location input").fill("https://testaccount.blob.core.windows.net/imagery/approved/");
  await page.locator("#create-source").click();
  await expect(page.locator("#inventory-list")).toContainText("photo.jpg");
  await page.locator("#keep-updated").click();
  const dialog = page.getByRole("dialog", { name: "Keep a collection updated" });
  await expect(dialog).toBeVisible();
  await expect(page.locator("#automatic-collection-id input")).toHaveValue("azure-test");
  const description = page.locator("#automatic-collection-description textarea");
  await expect(description).toHaveValue("Imagery automatically published from https://testaccount.blob.core.windows.net/imagery/approved.");
  await description.fill("Aerial imagery of the test site");
  await expect(page.locator("#automatic-publisher-basic")).toBeVisible();
  const save = page.locator("#automatic-create-save").getByRole("button");
  await expect(save).toBeDisabled();
  await page.locator("#automatic-publisher-username input").fill("publisher");
  await page.locator("#automatic-publisher-password input").fill("synthetic-password");
  await page.locator("#automatic-create-consent").click();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(automationRequests).toHaveLength(1);
  expect(automationRequests[0]).toMatchObject({ action: "create", confirm: true, intervalMinutes: 1440,
    source: { kind: "azure", location: "https://testaccount.blob.core.windows.net/imagery/approved" },
    collection: { id: "azure-test", description: "Aerial imagery of the test site" }, publisher: { username: "publisher", password: "synthetic-password" } });
  await expect(page.locator("#automatic-source-list")).toContainText("Publishes as tester");
  await expect(page.locator("#automatic-source-list calcite-button", { hasText: "Remove automatic source" })).toBeAttached();
  await expectNoPanelOverflow(page);
});

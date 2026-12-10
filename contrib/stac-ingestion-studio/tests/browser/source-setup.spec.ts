import { openStudioSection, test, expect, studioAccount } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";

test("S3 registration preserves mixed-case credentials on phone and desktop and reuses saved access", async ({ page }) => {
  const location = "s3://imagery-test/coastal/";
  const credential = { accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "fIxTuRe/Secret+with=Case" };
  let calls = 0;
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Geoportal", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/list", route => {
    const input = route.request().postDataJSON();
    expect(input.location).toBe(location);
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    calls++;
    if (calls === 1) expect(input.credential).toEqual(credential);
    else expect(input.credential).toBeUndefined();
    return route.fulfill({ json: { location, folder: "", files: [], folders: [], otherFiles: [],
      skippedCount: 0, assetBase: "https://imagery-test.s3.eu-west-1.amazonaws.com/coastal/", nextCursor: null } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-location input").fill(location);
  await page.locator("#source-key-toggle").click();
  await page.locator("#source-s3-key-id input").fill(credential.accessKeyId);
  await page.locator("#source-s3-secret input").fill(credential.secretAccessKey);
  await page.locator("#create-source").click();
  await expect(page.locator("#imagery-workspace")).toBeVisible();
  await page.locator("#refresh-blob").click();
  await expect.poll(() => calls).toBe(2);
  await expect(page.locator("#source-s3-secret input")).toHaveValue("");
});

test("storage setup saves approved access, preserves source drafts and exposes readable folder menus", async ({ page }, info) => {
  let saved = false;
  const calls: string[] = [];
  await page.route("**/api/source-setup/**", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
    calls.push(action);
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    if (action === "status") return route.fulfill({ json: {
      enabled: true, platform: "linux", message: "Choose an approved folder.",
      folders: [
        { id: "aerial", label: "Open Aerial", location: "/imagery/aerial", assetBase: "https://imagery.example.test/aerial/" },
        { id: "second", label: "Second approved folder", location: "/imagery/second", assetBase: "https://imagery.example.test/second/" }
      ], grants: saved ? [{ folderId: "aerial", targetId: "local", users: ["imagery-reader"] }] : []
    } });
    if (action === "check") return route.fulfill({ json: { ready: true, message: "Folder opened and worker probe completed. No imagery published." } });
    if (action === "save") {
      expect(route.request().postDataJSON()).toEqual({ folderId: "aerial", targetId: "local", users: ["imagery-reader"], confirm: true });
      saved = true;
      return route.fulfill({ json: { saved: true, message: "Source access saved. Sign in to the selected Geoportal, then load or refresh the source." } });
    }
    if (action === "remove") {
      saved = false;
      return route.fulfill({ json: { saved: true, message: "Access rule removed. Original imagery was not changed." } });
    }
    throw new Error(`Unexpected storage action: ${action}`);
  });
  await page.goto("/");
  await page.locator("#source-name input").fill("Unfinished aerial source");
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await expect(page.locator("#source-setup-open")).toBeVisible();
  await page.locator("#source-setup-open").click();
  await expect(page.getByRole("dialog", { name: "Server / NAS folder access", exact: true })).toBeVisible();
  await expect(page.locator("#source-setup-heading")).toBeFocused();
  await expect(page.locator("#source-setup-path")).toHaveText("Runtime folder: /imagery/aerial");
  const picker = page.locator("#source-setup-folder");
  await picker.click();
  await expect(picker.getByRole("option", { name: "Second approved folder" })).toBeVisible();
  await expect(picker.locator('calcite-combobox-item[value="second"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("approved-storage-menu.png"), animations: "disabled" });
  await picker.getByRole("combobox").press("Escape");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await page.locator("#source-setup-check").click();
  await expect(page.locator("#source-setup-message")).toContainText("worker probe completed");
  await expect(page.locator("#source-setup-save").getByRole("button")).toBeDisabled();
  await page.locator("#source-setup-users input").fill("imagery-reader");
  await page.locator("#source-setup-consent").click();
  await page.locator("#source-setup-save").click();
  await expect(page.locator("#source-setup-message")).toContainText("Source access saved");
  await expect(page.locator("#source-setup-notice")).toHaveJSProperty("kind", "success");
  await expect(page.locator("#source-setup-consent")).toHaveJSProperty("checked", false);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Server / NAS folder access", exact: true })).not.toBeVisible();
  await expect(page.locator("#source-setup-open").getByRole("button")).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished aerial source");
  await openStudioSection(page, "Connections");
  await expect(page.getByRole("button", { name: "Administrator settings", exact: true })).toHaveCount(0);
  await expect(page.locator("#connection-storage-open")).toHaveCount(0);
  await expect(page.locator("#connection-add")).toBeVisible();
  await page.locator("#studio-connections").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#studio-connections")).not.toBeVisible();
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
  await page.locator("#source-setup-open").click();
  await expect(page.locator("#source-setup-users input")).toHaveValue("imagery-reader");
  await page.locator("#source-setup-consent").click();
  await page.locator("#source-setup-remove").click();
  await expect(page.locator("#source-setup-message")).toContainText("Access rule removed");
  await expect(page.locator("#source-setup-notice")).toHaveJSProperty("kind", "success");
  expect(calls.filter(call => call === "save")).toHaveLength(1);
  expect(calls.filter(call => call === "remove")).toHaveLength(1);
  await expectNoPanelOverflow(page);
});

test("unconfigured server folders cannot create plans and storage setup reports deployment prerequisites", async ({ page }) => {
  await page.route("**/api/source-setup/status", route => route.fulfill({ json: {
    enabled: false, folders: [], grants: [], message: "Deployment setup required: set STUDIO_SOURCES_CONFIG and approve runtime folders."
  } }));
  await page.goto("/");
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-name input").fill("Open Aerial");
  await page.locator("#source-location input").fill("/Users/example/imagery");
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("No connection or plan was saved");
  await expect(page.locator("#source-library")).toBeEmpty();
  await page.locator("#source-setup-open").click();
  await expect(page.locator("#source-setup-message")).toContainText("STUDIO_SOURCES_CONFIG");
  await expect(page.locator("#source-setup-save").getByRole("button")).toBeDisabled();
  await expect(page.locator("#source-setup-check").getByRole("button")).toBeDisabled();
});

test("failed storage save retains inputs and ownership controls remain unavailable to members", async ({ page }) => {
  await page.route("**/api/source-setup/status", route => route.fulfill({ json: {
    enabled: true, message: "Approved folder.", grants: [],
    folders: [{ id: "aerial", label: "Aerial", location: "C:\\Imagery", assetBase: "https://imagery.example.test/" }]
  } }));
  await page.route("**/api/source-setup/save", route => route.fulfill({ status: 503, json: { error: "Worker unavailable. Check Docker access." } }));
  await page.goto("/");
  await expect(page.locator("#source-kind")).toHaveJSProperty("value", "server");
  await page.locator("#source-setup-open").click();
  await expect(page.locator("#source-setup-path")).toContainText("C:\\Imagery");
  await page.locator("#source-setup-users input").fill("reader");
  await page.locator("#source-setup-consent").click();
  await page.locator("#source-setup-save").click();
  await expect(page.locator("#source-setup-message")).toHaveText("Worker unavailable. Check Docker access.");
  await expect(page.locator("#source-setup-users input")).toHaveValue("reader");
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false, username: "member" } }));
  await page.reload();
  await expect(page.locator("#source-setup-open")).toBeHidden();
  await openStudioSection(page, "Connections");
  await expect(page.locator("#connection-storage-open")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Administrator settings", exact: true })).toHaveCount(0);
});

test("source guidance and folder administration follow the selected source type", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#source-type-guidance")).toContainText("mounted on the Studio server");
  await expect(page.locator("#source-setup-open")).toBeVisible();
  await page.locator("#source-name input").fill("Unfinished source");
  for (const [kind, guidance] of [
    ["azure", "Connect an Azure Blob"], ["s3", "Connect an approved S3"], ["server", "mounted on the Studio server"]
  ]) {
    await page.locator("#source-kind").click();
    await page.locator(`#source-kind calcite-combobox-item[value="${kind}"]`).click();
    await expect(page.locator("#source-type-guidance")).toContainText(guidance);
    if (kind === "server") await expect(page.locator("#source-setup-open")).toBeVisible();
    else await expect(page.locator("#source-setup-open")).toBeHidden();
    await expect(page.locator("#source-name input")).toHaveValue("Unfinished source");
  }
  await openStudioSection(page, "Connections");
  await expect(page.locator("#connection-storage-open")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Administrator settings", exact: true })).toHaveCount(0);
  await expect(page.locator("#connection-add")).toBeVisible();
  await expectNoPanelOverflow(page);
});

test("approved S3 service connections use a readable picker and connect without personal keys", async ({ page }, info) => {
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local Geoportal", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/connections", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    expect(route.request().postDataJSON()).toEqual({ kind: "s3" });
    return route.fulfill({ json: { connections: [
      { location: "s3://imagery-test/approved/", label: "Imagery service" },
      { location: "s3://second-test/approved/", label: "Second service" }
    ] } });
  });
  let connected = 0;
  await page.route("**/api/sources/list", route => {
    expect(route.request().postDataJSON()).toEqual({ kind: "s3", location: "s3://imagery-test/approved/subfolder/", folder: "" });
    connected++;
    return route.fulfill({ json: { location: "s3://imagery-test/approved/subfolder/", files: [
      { path: "area.tif", size: 4, modified: 0, etag: '"v1"' }
    ], folder: "", folders: [], otherFiles: [], nextCursor: null,
    skippedCount: 0, assetBase: "https://imagery-test.s3.eu-west-1.amazonaws.com/approved/subfolder/" } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await expect(page.locator("#source-root")).toBeVisible();
  await page.locator("#source-root").click();
  await expect(page.getByRole("option", { name: "Imagery service", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("s3-service-picker.png") });
  await expect(page.locator('#source-root calcite-combobox-item[value="s3://second-test/approved/"]')).toBeInViewport();
  await page.locator("#source-root input").press("Escape");
  await expect(page.locator("#source-root input")).toBeFocused();
  await page.locator("#source-root").click();
  await page.locator('#source-root calcite-combobox-item[value="s3://imagery-test/approved/"]').click();
  await page.locator("#source-root input").press("Escape");
  await expect(page.locator("#source-root-status")).toContainText("No access key");
  await expect(page.locator("#source-key-fields")).toBeHidden();
  await expect(page.locator("#source-key-toggle")).toBeHidden();
  await page.getByRole("button", { name: "S3 bucket or folder path", exact: true }).click();
  await page.locator("#source-location input").fill("s3://imagery-test/approved/subfolder/");
  await page.locator("#create-source").click();
  await expect(page.locator("#source-library")).toContainText("Imagery service");
  expect(connected).toBe(1);
  await page.locator("#save-workspace").click();
  await page.reload();
  await expect(page.locator("#source-library")).toContainText("Imagery service");
  await expectNoPanelOverflow(page);
});

test("S3 tree loads one level on expansion and preserves branches, selections and drafts", async ({ page }, info) => {
  const location = "s3://imagery-test/large/";
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local Geoportal", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  let failNext = true, refreshed = false;
  const requests: { folder: string; cursor?: string }[] = [];
  const file = (path: string) => ({ path, size: 4, modified: 0, etag: '"v1"' });
  await page.route("**/api/sources/list", route => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({ kind: "s3", location, folder: body.folder, ...(body.cursor ? { cursor: body.cursor } : {}) });
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    requests.push({ folder: body.folder, ...(body.cursor ? { cursor: body.cursor } : {}) });
    if (body.folder === "aerial" && failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { error: "Storage temporarily unavailable. Retry this folder." } });
    }
    const root = !body.folder, nested = body.folder === "aerial/2026";
    if (body.folder === "empty") return route.fulfill({ json: {
      location, folder: "empty", files: [], folders: [], otherFiles: [], skippedCount: 0,
      assetBase: "https://imagery.example.test/large/", nextCursor: null
    } });
    return route.fulfill({ json: { location, assetBase: "https://imagery.example.test/large/",
      folder: body.folder, folders: root ? ["aerial", "empty"] : nested ? [] : ["aerial/2026"],
      files: root ? [file(refreshed ? "new.jpg" : "root.jpg")]
        : nested ? [file("aerial/2026/deep.jpg")] : [file(body.cursor ? "aerial/second.jpg" : "aerial/first.jpg")],
      otherFiles: root ? ["readme.txt"] : [], skippedCount: root ? 1 : 0,
      nextCursor: root || nested || body.cursor ? null : "more-aerial"
    } });
  });
  await page.route("**/api/sources/extract", route => {
    expect(route.request().postDataJSON()).toEqual({ kind: "s3", location, ...file("root.jpg") });
    return route.fulfill({ json: {
      version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
      properties: { datetime: "2024-06-19T10:23:21.000Z" },
      asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 },
      extensions: ["https://stac-extensions.github.io/file/v2.1.0/schema.json"],
      facts: [], warnings: [], missing: []
    } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-name input").fill("Large S3 source");
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  const tree = page.locator("#inventory-list");
  const aerial = tree.locator('calcite-tree-item[data-path="aerial"]');
  const rootFile = tree.locator('calcite-tree-item[data-path="root.jpg"]');
  await expect(aerial).toBeVisible();
  await expect(tree.locator('calcite-tree-item[data-path="empty"]')).toBeVisible();
  await expect(tree.locator('calcite-tree-item[data-path="readme.txt"]')).toHaveJSProperty("disabled", true);
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  expect(requests).toEqual([{ folder: "" }]);
  await rootFile.click();
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await aerial.focus();
  await aerial.press("ArrowRight");
  await expect(aerial).toContainText("Storage temporarily unavailable");
  await aerial.getByRole("button", { name: "Retry aerial", exact: true }).click();
  await expect(aerial).toContainText("first.jpg");
  await expect(aerial.locator('calcite-tree-item[data-path="aerial/2026"]')).toBeVisible();
  await expect(tree.locator('calcite-tree-item[data-path="aerial/2026/deep.jpg"]')).toHaveCount(0);
  await expect(rootFile).toHaveJSProperty("selected", true);
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await aerial.getByRole("button", { name: "Load more in aerial", exact: true }).click();
  await expect(aerial).toContainText("second.jpg");
  await expect(aerial).toContainText("first.jpg");
  await expect(rootFile).toBeVisible();
  const nested = tree.locator('calcite-tree-item[data-path="aerial/2026"]');
  await nested.focus(); await nested.press("ArrowRight");
  await expect(nested).toContainText("deep.jpg");
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await nested.press("ArrowLeft");
  await expect(nested).toHaveJSProperty("expanded", false);
  const empty = tree.locator('calcite-tree-item[data-path="empty"]');
  await empty.click();
  await expect(empty).toContainText("This folder is empty.");
  await expect(aerial).toHaveJSProperty("expanded", true);
  await expect(page.locator("#source-tree-guidance")).toHaveCount(0);
  await tree.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("lazy-s3-tree.png"), animations: "disabled" });
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#stac-workspace")).toBeVisible();
  await expect(page.locator("#extraction-result")).toBeVisible();
  await expect(page.locator("#extraction-result")).toHaveJSProperty("kind", "success");
  await page.locator("#workspace-imagery").click();
  await expect(rootFile).toContainText("Already in draft");
  await expect(aerial).toHaveJSProperty("expanded", true);
  await expect(nested).toHaveJSProperty("expanded", false);
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  const expectedRequests = [
    { folder: "" }, { folder: "aerial" }, { folder: "aerial" },
    { folder: "aerial", cursor: "more-aerial" }, { folder: "aerial/2026" }, { folder: "empty" }
  ];
  expect(requests).toEqual(expectedRequests);
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-imagery").click();
  await expect(tree).toContainText("root.jpg");
  await expect(page.locator("#source-tree-guidance")).toHaveCount(0);
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  await expect(tree.locator('calcite-tree-item[data-path="aerial/first.jpg"]')).toContainText("Refresh this source to verify storage access");
  refreshed = true;
  await page.locator("#refresh-blob").click();
  await expect(tree.locator('calcite-tree-item[data-path="new.jpg"]')).toBeVisible();
  await expect(rootFile).toHaveCount(0);
  await expect(aerial).toHaveJSProperty("expanded", false);
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  expect(requests).toEqual([...expectedRequests, { folder: "" }]);
  await expectNoPanelOverflow(page);
});

test("a wide cloud folder appends entries without replacing the tree or selecting new files", async ({ page }) => {
  const location = "s3://imagery-test/wide/";
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "local", sourceExtraction: { enabled: true, maxBytes: 536870912 },
    targets: [{ id: "local", label: "Local Geoportal", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/list", route => {
    const body = route.request().postDataJSON();
    expect(body.folder).toBe("");
    const start = body.cursor ? 500 : 0, count = body.cursor ? 2 : 500;
    return route.fulfill({ json: {
      location, folder: "", folders: [], otherFiles: [], assetBase: "https://imagery.example.test/wide/", skippedCount: 0,
      files: Array.from({ length: count }, (_, index) => ({
        path: `${start + index}.tif`, size: 4, modified: 0, etag: '"v1"'
      })), nextCursor: body.cursor ? null : "more"
    } });
  });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await page.locator("#source-name input").fill("Wide source");
  await page.locator("#source-location input").fill(location);
  await page.locator("#create-source").click();
  const first = page.locator('#inventory-list calcite-tree-item[data-path="0.tif"]');
  await first.click();
  await page.getByRole("button", { name: "Load more in source root", exact: true }).click();
  await expect(page.locator("#inventory-summary")).toHaveCount(0);
  await expect(first).toHaveJSProperty("selected", true);
  await expect(page.locator('#inventory-list calcite-tree-item[data-path="501.tif"]')).toHaveJSProperty("selected", false);
  await expect(page.locator('#inventory-list calcite-tree-item[data-path="99.tif"]')).toBeFocused();
  await expect(page.locator("#imagery-selection-status")).toHaveText("1 selected.");
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-imagery").click();
  await expect(page.locator("#inventory-summary")).toHaveCount(0);
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
});

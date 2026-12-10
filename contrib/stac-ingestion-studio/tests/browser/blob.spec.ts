import { test, expect, studioAccount } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";

for (const kind of ["azure", "s3"] as const) test(`${kind} path-only storage connects without cloud or Geoportal sign-in`, async ({ page }, info) => {
  const location = kind === "azure"
    ? "https://testaccount.blob.core.windows.net/imagery/coastal/"
    : "s3://imagery-test/coastal/";
  const calls: string[] = [];
  const credentials: unknown[] = [];
  const key = kind === "azure" ? { key: "sv=2024-11-04&sp=rl&sig=fixture" }
    : { accessKeyId: "AKIAFIXTURE000001", secretAccessKey: "fIxTuRe/Secret+with=Case" };
  let denied = true, offline = true;
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false } }));
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, sourceExtraction: { enabled: true, maxBytes: 536870912 },
    defaultTarget: "local", targets: [{ id: "local", label: "Local", target: "https://geoportal.example.test/geoportal",
      authentication: { method: "basic" } }]
  } }));
  await page.route("**/api/sources/**", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1)!;
    if (operation === "registry") return route.fallback();
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    if (operation === "connections") return route.fulfill({ json: { connections: [] } });
    calls.push(operation);
    const input = route.request().postDataJSON();
    expect(input.kind).toBe(kind);
    expect(input.location.replace(/\/$/, "")).toBe(location.replace(/\/$/, ""));
    expect(input).not.toHaveProperty("personalBlob");
    credentials.push(input.credential ?? null);
    if (offline) { offline = false; return route.abort("failed"); }
    if (input.credential) denied = false;
    if (denied) return route.fulfill({ status: 403, json: {
      error: "This storage is private or the path does not exist. Add its read access key below to connect.", needsKey: true
    } });
    if (operation === "list") return route.fulfill({ json: {
      location, files: [{ path: "photo.jpg", size: 4, modified: 0, etag: '"fixture"' }],
      folder: "", folders: [], otherFiles: [], nextCursor: null,
      skippedCount: 0, assetBase: "https://imagery.example.test/coastal/"
    } });
    expect(operation).toBe("extract");
    expect(input.etag).toBe('"fixture"');
    return route.fulfill({ json: {
      version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
      properties: { datetime: "2024-06-19T10:23:21.000Z" },
      asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 },
      extensions: ["https://stac-extensions.github.io/file/v2.1.0/schema.json"],
      facts: ["Fixture metadata"], warnings: [], missing: ["license and providers"]
    } });
  });
  page.on("popup", () => { throw new Error("Storage must not open another sign-in."); });
  await page.goto("/");
  await page.locator("#source-kind").click();
  await page.locator(`#source-kind calcite-combobox-item[value="${kind}"]`).click();
  await expect(page.locator("#source-location input")).toBeVisible();
  await expect(page.locator("#source-location input")).toBeInViewport();
  await expect(page.locator("#source-access-step")).toBeHidden();
  await expect(page.locator("#approved-source-roots")).toBeHidden();
  await expect(page.locator("#blob-tenant, #blob-client, #blob-sign-in, #blob-mode")).toHaveCount(0);
  await expect(page.locator("#source-name-label")).toHaveText("Source name (optional)");
  await page.locator("#source-location input").fill(location);
  await page.screenshot({ path: info.outputPath(`${kind}-path-only.png`), fullPage: true });
  await expectNoPanelOverflow(page);
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("Studio could not be reached while connecting storage");
  await expect(page.locator("#workspace-message")).toBeInViewport();
  await expect(page.locator("#create-source")).toBeEnabled();
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("Add its read access key");
  await expect(page.locator("#source-location input")).toHaveValue(location);
  await expect(page.locator("#source-library")).toBeEmpty();
  await expect(page.locator("#source-key-fields")).toBeVisible();
  await expect(page.locator("#source-key-toggle")).toBeHidden();
  if (kind === "azure") {
    await expect(page.locator("#source-azure-key input")).toBeFocused();
    await expect(page.locator("#source-azure-key input")).toHaveAttribute("type", "password");
    await expect(page.locator("#source-s3-key-id-label")).toBeHidden();
    await page.locator("#source-azure-key input").fill((key as { key: string }).key);
  } else {
    await expect(page.locator("#source-s3-key-id input")).toBeFocused();
    await expect(page.locator("#source-s3-key-id input")).toHaveAttribute("spellcheck", "false");
    await expect(page.locator("#source-s3-secret input")).toHaveAttribute("spellcheck", "false");
    await expect(page.locator("#source-key-fields")).toHaveAttribute("autocapitalize", "off");
    await expect(page.locator("#source-azure-key-label")).toBeHidden();
    const s3 = key as { accessKeyId: string; secretAccessKey: string };
    await page.locator("#source-s3-key-id input").fill(s3.accessKeyId);
    await page.locator("#source-s3-secret input").fill(s3.secretAccessKey);
  }
  await expect(page.locator("#source-key-fields")).toBeInViewport();
  await page.screenshot({ path: info.outputPath(`${kind}-private-key.png`), fullPage: true });
  await expectNoPanelOverflow(page);
  await page.locator("#create-source").click();
  await expect(page.locator("#imagery-source-status")).toContainText("Inventory listed");
  await expect(page.locator("#inventory-list")).toContainText("photo.jpg");
  await expect(page.locator("#imagery-selection-status")).toHaveText("0 selected.");
  const savedSource = await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1")!));
  expect(savedSource.sources).toHaveLength(1);
  expect(savedSource.sources[0].registeredId).toBeTruthy();
  expect(savedSource.drafts).toHaveLength(0);
  await page.locator('#inventory-list calcite-tree-item[data-path="photo.jpg"]').click();
  await page.locator("#inventory-to-stac").click();
  await expect(page.locator("#href input")).toHaveValue("https://imagery.example.test/coastal/photo.jpg");
  await page.locator("#save-workspace").click();
  await page.reload();
  await expect(page.locator("#source-library")).toContainText("coastal");
  await page.locator("#source-library").getByRole("button", { name: "Use source" }).click();
  await page.locator("#refresh-blob").click();
  await expect(page.locator("#imagery-source-status")).toContainText("Inventory listed");
  expect(calls).toEqual(["list", "list", "list", "extract", "list"]);
  expect(credentials).toEqual([null, null, key, null, null]);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(kind === "azure" ? "sig=fixture" : "fIxTuRe/Secret+with=Case");
});

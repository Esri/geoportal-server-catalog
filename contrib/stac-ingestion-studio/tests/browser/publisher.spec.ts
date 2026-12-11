import { openStudioSection, test, expect, studioAccount, openGeoportalAccount, type Page, type Route } from "./fixtures.ts";
import { buildItem, isObject, manualDraft } from "../../src/domain.ts";
import { expectNoPanelOverflow, expectReadableText } from "./layout.ts";
import { fakeJobs } from "./jobs.ts";

const target = "https://geoportal.example.test/geoportal";
const azureTarget = "https://azure.example.test/geoportal";
const planId = "11111111-1111-4111-8111-111111111111";
test("an import review conflict clears after correction without submitting publication", async ({ page }) => {
  await page.addInitScript(drafts => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
    version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
  })), [0, 1].map(index => ({ ...manualDraft(), id: `real-image-${index}`, title: `Real image ${index}`,
    datetime: "2024-06-08T10:46:31Z", bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif` })));
  let signedIn = false;
  await page.route("**/api/geoportal/local/session", route => route.fulfill({
    json: signedIn ? { signedIn: true, username: "fixture-user", csrf: "fixture-csrf" } : { signedIn: false }
  }));
  await page.route("**/api/geoportal/local/login", route => {
    signedIn = true;
    return route.fulfill({ json: { username: "fixture-user", csrf: "fixture-csrf" } });
  });
  let reviews = 0;
  await page.route("**/api/geoportal/local/plan", route => {
    reviews++;
    if (route.request().postDataJSON().collectionId === "corrected-batch")
      return route.fulfill({ json: { id: planId, mode: "create", collectionId: "corrected-batch", itemCount: 2,
        username: "fixture-user", target } });
    return route.fulfill({ status: 409, json: {
      error: "That collection ID already exists with different metadata. Studio will not change its definition."
    } });
  });
  let publications = 0;
  await page.route("**/api/geoportal/local/publish", route => { publications++; return route.fulfill({ status: 500, json: { error: "Unexpected publication" } }); });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await signIn(page);
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-message")).toContainText("collection ID already exists with different metadata");
  await expect(page.locator("#publisher-status")).toBeVisible();
  await expect(page.locator("#publisher-status")).toBeInViewport();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await page.locator("#collection input").fill("corrected-batch");
  await expect(page.locator("#publisher-status")).toBeHidden();
  expect(reviews).toBe(1);
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toContainText("2 items in corrected-batch");
  expect(reviews).toBe(2);
  expect(publications).toBe(0);
});
type AuthenticationFixture = { method: string; clientId?: string; portalUrl?: string; callbackUrl?: string };
async function fixture(page: Page, state = "completed", denyLogin = false, completeExisting = false,
  initialSession?: (route: Route) => Promise<void>, technical = false, manageDestinations = false,
  authentication?: AuthenticationFixture, configurationFailures = 0, sourceExtraction = false, preloaded = false, fromPublish = false) {
  const mutations: string[] = [];
  const startsWithoutConfiguration = configurationFailures > 0;
  let signedIn = false, signedInTarget = "";
  const targets = [{ id: "local", label: "Local Geoportal", target },
    { id: "azure", label: "Azure Geoportal", target: azureTarget, ...(authentication ? { authentication } : {}) }];
  const job = { id: planId, target, collectionId: "satellite-poc", state: state === "rejected" ? "partial" : state === "xml-unverified" ? "unverified" : state, collectionCreated: true,
    collectionVerified: state === "completed", assetAccessVerified: false,
    ...(state === "partial" ? { error: "Geoportal response was interrupted. Check the result before retrying." } : {}),
    ...(state === "rejected" ? { error: "Geoportal rejected POST /stac/collections/satellite-poc/items (HTTP 400). Missing required field. No automatic write retry was made." } : {}),
    ...(state === "unverified" ? { error: "Stored item metadata matches, but Geoportal's STAC search changes reviewed fields: datetime. No writes were retried; do not reimport these items." } : {}),
    ...(state === "xml-unverified" ? { error: "Geoportal XML/HTML views are missing or different. No writes were retried." } : {}),
    items: [0, 1].map(index => ({ id: `real-image-${index}`, created: state !== "rejected" && (index === 0 || state === "completed" || state === "unverified"),
      submitted: true, verified: state === "completed" || state === "unverified" || state === "xml-unverified", searchable: state === "completed" || state === "unverified" || state === "xml-unverified",
      ...(state === "xml-unverified" ? { metadataViewsRequired: true, xmlVerified: false, htmlVerified: false } : {}),
      ...(state === "unverified" ? { searchDifferences: ["datetime"] } : {}) })) };
  await page.route("**/api/geoportal/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname.split("/").at(-1);
    const targetId = new URL(request.url()).pathname.split("/").at(-2);
    const selectedTarget = targetId === "azure" ? azureTarget : target;
    if (request.method() === "POST") mutations.push(path!);
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path === "config") {
      if (configurationFailures-- > 0) return send({ error: "Synthetic temporary configuration outage" }, 503);
      return send({ enabled: true, defaultTarget: "local", targets,
        ...(sourceExtraction ? { sourceExtraction: { enabled: true, maxBytes: 536870912 } } : {}) });
    }
    if (path === "session" && initialSession) return initialSession(route);
    if (path === "session") return send(signedIn && signedInTarget === targetId
      ? { signedIn: true, username: "fixture-user", csrf: "fixture-csrf", canManageDestinations: manageDestinations } : { signedIn: false });
    if (path === "destinations") {
      expect(manageDestinations).toBe(true);
      expect(request.headers()["x-studio-csrf"]).toBe("studio-csrf");
      expect(request.postDataJSON()).toEqual({ label: "Saved Geoportal", target: "https://saved.example.test/geoportal", confirm: true,
        authentication: { method: "basic" } });
      targets.push({ id: "saved-fixture", label: "Saved Geoportal", target: "https://saved.example.test/geoportal" });
      return send({ targets, added: "saved-fixture" }, 201);
    }
    if (path === "login") {
      expect(request.postDataJSON()).toEqual({ username: "fixture-user", password: "fixture-password" });
      if (denyLogin) return send({ error: "Geoportal rejected the sign-in. Sign in again." }, 401);
      signedIn = true;
      signedInTarget = targetId!;
      return send({ username: "fixture-user", csrf: "fixture-csrf", canManageDestinations: manageDestinations });
    }
    if (path === "logout") { signedIn = false; return send({ signedOut: true }); }
    if (path === "plan") {
      expect(request.postDataJSON().items).toHaveLength(2);
      expect(request.postDataJSON().assignOwner).toBe(true);
      return send({ id: planId, mode: completeExisting ? "complete-empty" : "create",
        assignOwner: true,
        workflow: "direct",
        collectionId: "satellite-poc", itemCount: 2, username: "fixture-user", target: selectedTarget });
    }
    if (path === "publish") {
      expect(request.postDataJSON()).toEqual({ planId, confirm: true });
      return send({ ...job, state: "running" }, 202);
    }
    if (path === "job") return send(job);
    if (path === "jobs") return send({ jobs: [{ id: planId, collectionId: "satellite-poc", state: job.state,
      startedAt: "2024-06-08T10:46:31Z", itemCount: 2 }], nextOffset: null });
    if (path === "reconcile") {
      job.state = "completed";
      job.items.forEach(item => { item.verified = true; item.searchable = true; });
      return send(job);
    }
    throw new Error(`Unexpected publisher request: ${path}`);
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  if (preloaded) return mutations;
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  const items = [0, 1].map(index => buildItem({
    ...manualDraft(), id: `real-image-${index}`, title: `Real image ${index}`, datetime: "2024-06-08T10:46:31Z",
    bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif`
  }, "old-collection", "https://old.example.test/stac"));
  if (technical) for (const item of items) {
    if (!isObject(item.properties)) throw new Error("Fixture STAC properties must be an object.");
    item.properties["proj:code"] = "EPSG:4326";
    item.properties["proj:shape"] = [512, 512];
  }
  await page.locator("#files input[type=file]").setInputFiles({
    name: "reviewed-imagery.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ type: "FeatureCollection", features: items }))
  });
  await expect(page.locator("#readiness")).toHaveText("2 of 2 items ready for publication review");
  if (startsWithoutConfiguration) return mutations;
  if (fromPublish || initialSession) await page.locator("#publish-open").click();
  else await openGeoportalAccount(page);
  await expect(page.locator("#catalog input")).toHaveValue(target + "/stac");
  if (!initialSession) await expect(page.locator("#publisher-username input")).toBeFocused();
  return mutations;
}
async function signIn(page: Page) {
  if (await page.locator("#geoportal-connection").getAttribute("open") === null) await openGeoportalAccount(page);
  await page.locator("#publisher-username input").fill("fixture-user");
  await page.locator("#publisher-password input").fill("fixture-password");
  await page.locator("#publisher-signin").click();
}
test("changing a draft invalidates its open approval and the next check uses the edited item ID", async ({ page }) => {
  const ids: string[][] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/geoportal/local/plan")
      ids.push(request.postDataJSON().items.map((item: { id: string }) => item.id));
  });
  const mutations = await fixture(page);
  await signIn(page);
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event("studioDraftChanged")));
  await expect(page.locator("#publisher-approval").getByRole("dialog")).toBeHidden();
  await page.locator("#item-id input").fill("reviewed-scene");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  expect(ids).toEqual([["real-image-0", "real-image-1"], ["reviewed-scene", "real-image-1"]]);
  expect(mutations).not.toContain("publish");
});
test("Publish to STAC validates automatically and publishes with one agreement click", async ({ page }, info) => {
  await page.addInitScript(drafts => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
    version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
  })), [0, 1].map(index => ({ ...manualDraft(), id: `real-image-${index}`, title: `Real image ${index}`,
    datetime: "2024-06-08T10:46:31Z", bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif` })));
  const mutations = await fixture(page, "completed", false, false, undefined, false, false, undefined, 0, false, true);
  await signIn(page);
  await expect(page.locator("#ack").getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("#publish-open")).toHaveJSProperty("disabled", false);
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toContainText("2 items");
  await expect(page.locator("#publisher-plan")).toBeFocused();
  await expect(page.locator("#publisher-plan")).toContainText("fixture-user");
  await expect(page.locator("#publisher-plan")).toContainText("Local Geoportal");
  await expect(page.locator("#publisher-source-thumbnail-consent")).toBeHidden();
  await expect(page.locator("#publisher-confirmation")).toContainText("Metadata, links and previews may be public. Assets keep their original links");
  expect(mutations.filter(path => path === "publish")).toHaveLength(0);
  await expectNoPanelOverflow(page);
  const approval = page.getByRole("dialog", { name: "Confirm publication" });
  const confirm = page.locator("#publisher-approval").getByRole("button", { name: "Publish 2 items", exact: true });
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 640 });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await expectReadableText(confirm);
  }
  await approval.screenshot({ path: info.outputPath("publication-confirmation.png"), animations: "disabled" });
  await page.locator("#publisher-cancel").click();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await expect(page.locator("#publish-open").getByRole("button")).toBeFocused();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toBeInViewport();
  await expect(page.locator("#publisher-publish")).toHaveJSProperty("disabled", false);
  expect(mutations.filter(path => path === "plan")).toHaveLength(2);
  expect(mutations.filter(path => path === "publish")).toHaveLength(0);
  await confirm.dblclick();
  await expect(page.locator("#publisher-message")).toContainText("verified");
  await expect(page.locator("#publisher-outcome")).toBeVisible();
  await expect(page.locator("#publisher-outcome")).toBeInViewport();
  await expect(page.locator("#publisher-outcome")).toHaveAttribute("kind", "success");
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication complete");
  await expect(page.locator("#publisher-outcome-message")).toContainText("2 of 2 imagery items verified");
  await expect(page.locator("#publisher-open-catalog")).toBeVisible();
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
  await expect(page.locator("#batch-count")).toHaveText("2");
});
async function editCatalog(page: Page, value: string) {
  if (await page.locator("#geoportal-connection").getAttribute("open") !== null) {
    await page.locator("#geoportal-connection").getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator("#geoportal-connection").getByRole("dialog")).not.toBeVisible();
  }
  if (await page.locator("#publisher-details").getAttribute("expanded") === null)
    await page.getByRole("button", { name: "Import details", exact: true }).click();
  await page.locator("#catalog input").fill(value);
}
test("a created collection with rejected items shows an incomplete publication result", async ({ page }) => {
  await page.addInitScript(drafts => localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
    version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
  })), [0, 1].map(index => ({ ...manualDraft(), id: `real-image-${index}`, title: `Real image ${index}`,
    datetime: "2024-06-08T10:46:31Z", bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif` })));
  const mutations = await fixture(page, "rejected", false, false, undefined, false, false, undefined, 0, false, true);
  await signIn(page);
  await expect(page.locator("#publisher-account")).toContainText("fixture-user");
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toContainText("2 items");
  await expect(page.locator("#publisher-publish")).toBeVisible();
  await expect(page.locator("#publisher-publish")).toBeEnabled();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#publisher-outcome")).toBeVisible();
  await expect(page.locator("#publisher-outcome")).toBeInViewport();
  await expect(page.locator("#publisher-outcome")).toHaveAttribute("kind", "warning");
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication incomplete");
  await expect(page.locator("#publisher-outcome-message")).toContainText("Collection created. 0 of 2 accepted, 0 verified");
  await expect(page.locator("#publisher-open-catalog")).toBeHidden();
  await expect(page.locator("#batch-count")).toHaveText("2");
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
});
test("Publish resumes after sign-in and offers one cancellable append approval", async ({ page }) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, false, undefined, 0, false, false, true);
  const actions: string[] = [];
  await page.route("**/api/geoportal/local/plan", route => {
    const body = route.request().postDataJSON();
    actions.push(body.collectionAction || "standard");
    expect(body.individual).toBe(true);
    if (body.collectionAction === "detect")
      return route.fulfill({ status: 409, json: { code: "collection_exists", error: "Collection exists." } });
    expect(body.collectionAction).toBe("append");
    return route.fulfill({ json: { id: planId, mode: "append", username: "fixture-user", target, itemCount: 2, collectionId: body.collectionId } });
  });
  await signIn(page);
  const approval = page.getByRole("dialog", { name: "Append to existing collection?" });
  await expect(approval).toBeVisible();
  await expect(page.locator("#publisher-plan")).toContainText("Append to the existing collection");
  await expect(page.locator("#publisher-plan")).toContainText("fixture-user → Local Geoportal (requested by Studio account studio-owner)");
  await expect(page.locator("#publisher-plan-details")).toContainText(`Geoportal account: fixture-user on ${target}`);
  await expect(page.locator("#publisher-plan-details")).toContainText("Requested by Studio account: studio-owner");
  await expect(page.locator("#publisher-plan")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  expect(mutations.filter(path => path === "publish")).toHaveLength(0);
  await page.locator("#publish-open").click();
  await page.getByRole("button", { name: "Append 2 items", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication complete");
  expect(actions).toEqual(["detect", "append", "detect", "append"]);
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
});
test("incomplete drafts stay in Review while complete items can be published", async ({ page }) => {
  const mutations = await fixture(page);
  await signIn(page);
  await page.locator("#datetime input").fill("");
  await expect(page.locator("#readiness")).toHaveText("1 of 2 items ready for publication review");
  await page.route("**/local/plan", route => {
    const body = route.request().postDataJSON();
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(["real-image-1"]);
    return route.fulfill({ json: { id: planId, mode: "create", username: "fixture-user", target, itemCount: 1, collectionId: body.collectionId } });
  });
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-plan")).toContainText("1 incomplete draft stays in Review");
  await expect(page.locator("#publisher-exception-list")).toContainText("real-image-0: Enter a valid acquisition time");
  await expect(page.locator("#publisher-publish")).toHaveJSProperty("disabled", false);
  await expect(page.locator("#download-catalog")).toHaveJSProperty("disabled", true);
  expect(mutations).not.toContain("publish");
});
test("overwrite is opt-in per ID and mixed receipts list only unresolved items", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  await page.route("**/local/plan", route => route.fulfill({ json: { id: planId, mode: "append",
    username: "fixture-user", target, itemCount: 2, collectionId: "satellite-poc",
    exceptions: [{ id: "real-image-0", error: "Already exists.", canOverwrite: true },
      { id: "real-image-1", error: "Different owner.", canOverwrite: false }] } }));
  await page.route("**/local/plan", route => route.request().postDataJSON().collectionAction === "detect"
    ? route.fulfill({ status: 409, json: { code: "collection_exists", error: "Collection exists." } }) : route.fallback());
  await page.route("**/local/publish", route => {
    expect(route.request().postDataJSON()).toEqual({ planId, confirm: true, overwriteIds: ["real-image-0"] });
    return route.fulfill({ json: { id: planId, target, collectionId: "satellite-poc", state: "partial", collectionReused: true,
      items: [{ id: "real-image-0", updated: true, verified: true, searchable: true },
        { id: "real-image-1", submitted: false, error: "Different owner." }] } });
  });
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-publish")).toHaveJSProperty("disabled", true);
  await expect(page.locator("#publisher-exception-list calcite-checkbox")).toHaveCount(1);
  await page.locator("#publisher-exception-list calcite-checkbox").click();
  await page.getByRole("button", { name: "Append 1 item", exact: true }).click();
  await expect(page.locator("#publisher-results li")).toHaveText(["real-image-1: Different owner."]);
  await expect(page.locator("#publisher-outcome-message")).toContainText("1 of 2 accepted, 1 verified");
});
const widening = { itemIds: ["real-image-1"],
  from: { bbox: [4, 52, 5, 53], interval: ["2024-06-08T10:46:31Z", "2024-06-09T00:00:00Z"] },
  to: { bbox: [-125, 52, 5, 53], interval: ["2024-06-08T10:46:31Z", "2024-07-01T12:00:00.000Z"] } };
const extentException = { id: "real-image-1", kind: "extent", widenable: true,
  error: "Item \"real-image-1\" is outside the existing collection extent or time interval." };
// The reviewed batch: one item in the collection's extent and one outside it. An own item that already exists there can also be replaced.
async function reviewWithWidening(page: Page, canOverwrite = false) {
  const plans: string[] = [];
  await page.route("**/local/plan", route => {
    const body = route.request().postDataJSON();
    plans.push(body.collectionAction);
    if (body.collectionAction === "detect")
      return route.fulfill({ status: 409, json: { code: "collection_exists", error: "Collection exists." } });
    return route.fulfill({ json: { id: planId, mode: "append", username: "fixture-user", target, itemCount: 2, collectionId: "satellite-poc",
      widening, exceptions: [{ ...extentException, canOverwrite }] } });
  });
  return plans;
}
const publishedJob = (extra: Record<string, unknown> = {}) => ({ id: planId, target, collectionId: "satellite-poc", state: "completed",
  collectionCreated: false, collectionReused: true, collectionVerified: true, assetAccessVerified: false,
  items: [0, 1].map(index => ({ id: `real-image-${index}`, created: true, submitted: true, verified: true, searchable: true })), ...extra });
// Records every publish body; the page must send exactly one request per approval.
async function answerPublish(page: Page, job: Record<string, unknown>) {
  const bodies: unknown[] = [];
  await page.route("**/local/publish", route => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: job });
  });
  return bodies;
}
test("an item outside the collection extent is published in one approval by ticking the widening option", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  const plans = await reviewWithWidening(page);
  const bodies = await answerPublish(page, publishedJob({ widening: { state: "applied", ...widening } }));
  await page.locator("#publish-open").click();
  const approval = page.getByRole("dialog", { name: "Append to existing collection?" });
  await expect(approval).toBeVisible();
  await expect(page.locator("#publisher-exception-list")).toContainText(
    "real-image-1: Item \"real-image-1\" is outside the existing collection extent or time interval. Skipped unless you widen the collection below or correct the item.");
  const group = page.getByRole("group", { name: "Widen the collection's extent?" });
  await expect(group).toBeVisible();
  await expect(group).toContainText("1 item is outside the current area or dates of satellite-poc");
  await expect(group).toContainText("Area (west, south, east, north): 4, 52, 5, 53 → -125, 52, 5, 53");
  await expect(group).toContainText("Dates: 2024-06-08 10:46:31 UTC to 2024-06-09 00:00:00 UTC → 2024-06-08 10:46:31 UTC to 2024-07-01 12:00:00 UTC");
  await expect(page.getByRole("button", { name: "Append 1 item", exact: true })).toBeVisible();
  await expectNoPanelOverflow(page);
  const splitTimestamps = await page.locator("#publisher-widen-change").evaluate(change => {
    const split: string[] = [];
    const walker = document.createTreeWalker(change, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const found of (node.textContent ?? "").matchAll(/\d{4}-\d{2}-\d{2} [\d:.]+ UTC/g)) {
        const range = document.createRange();
        range.setStart(node, found.index ?? 0);
        range.setEnd(node, (found.index ?? 0) + found[0].length);
        if (new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size > 1) split.push(found[0]);
      }
    }
    return split;
  });
  expect(splitTimestamps, "a line break must never split a date").toEqual([]);
  const consent = page.locator("#publisher-widen-consent");
  await expect(consent).toHaveJSProperty("checked", false);
  await expect(group).toContainText("Widen satellite-poc to include 1 item");
  await consent.click();
  await expect(consent).toHaveJSProperty("checked", true);
  await expect(page.getByRole("button", { name: "Append 2 items", exact: true })).toBeEnabled();
  expect(bodies).toEqual([]);
  await page.getByRole("button", { name: "Append 2 items", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication complete");
  await expect(page.locator("#publisher-outcome-message")).toContainText(
    "satellite-poc was widened to include 1 item and verified in Geoportal. Area (west, south, east, north): 4, 52, 5, 53 → -125, 52, 5, 53.");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  expect(bodies).toEqual([{ planId, confirm: true, widenCollection: true }]);
  expect(plans).toEqual(["detect", "append"]);
  await openStudioSection(page, "Log");
  await expect(page.locator("#activity-log-list li").filter({ hasText: "satellite-poc was widened to include 1 item" })).toHaveCount(1);
});
test("publishing without the widening option never widens the collection, and each review starts unticked", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  const plans = await reviewWithWidening(page);
  const bodies = await answerPublish(page, publishedJob({ state: "partial", error: "One item was skipped.",
    items: [{ id: "real-image-0", created: true, submitted: true, verified: true, searchable: true },
      { id: "real-image-1", created: false, submitted: false, verified: false, searchable: false, error: "Not published." }] }));
  await page.locator("#publish-open").click();
  const consent = page.locator("#publisher-widen-consent");
  await consent.click();
  await expect(consent).toHaveJSProperty("checked", true);
  await expect(page.getByRole("button", { name: "Append 2 items", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await page.locator("#publish-open").click();
  await expect(page.getByRole("button", { name: "Append 1 item", exact: true })).toBeVisible();
  await expect(consent).toHaveJSProperty("checked", false);
  await page.getByRole("button", { name: "Append 1 item", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication incomplete");
  await expect(page.locator("#publisher-results li")).toHaveText(["real-image-1: Not published."]);
  expect(bodies).toEqual([{ planId, confirm: true }]);
  expect(plans).toEqual(["detect", "append", "detect", "append"]);
});
test("a refused widening still publishes the other items and the result gives the reason", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  await reviewWithWidening(page);
  const reason = "Geoportal did not give Studio this collection's stored record, so nothing was changed. Ask a Geoportal administrator to widen it in Geoportal's Collections panel, or publish these items to a new collection.";
  const bodies = await answerPublish(page, publishedJob({ state: "partial", error: "1 item was not published.",
    widening: { state: "refused", itemIds: widening.itemIds, code: "extent_unavailable", error: reason },
    items: [{ id: "real-image-0", created: true, submitted: true, verified: true, searchable: true },
      { id: "real-image-1", created: false, submitted: false, verified: false, searchable: false,
        error: `Not published: the collection's extent could not be widened. ${reason}` }] }));
  await page.locator("#publish-open").click();
  await page.locator("#publisher-widen-consent").click();
  await page.getByRole("button", { name: "Append 2 items", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication incomplete");
  await expect(page.locator("#publisher-outcome-message")).toContainText(`satellite-poc was not widened. ${reason}`);
  await expect(page.locator("#publisher-results li")).toHaveText([`real-image-1: Not published: the collection's extent could not be widened. ${reason}`]);
  expect(bodies).toEqual([{ planId, confirm: true, widenCollection: true }]);
  await openStudioSection(page, "Log");
  const warnings = page.locator('#activity-log-list li[data-level="warning"]');
  await expect(warnings.filter({ hasText: "satellite-poc was not widened." })).toHaveCount(1);
});
test("the activity log says a widening may have been applied only when Studio could not confirm it", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  await reviewWithWidening(page);
  await answerPublish(page, publishedJob({ state: "failed", collectionReused: true, collectionVerified: false,
    error: "Geoportal accepted the extent change but it is not visible yet. The collection may already be wider.",
    widening: { state: "unconfirmed", itemIds: widening.itemIds, from: widening.from, to: widening.to },
    items: [0, 1].map(index => ({ id: `real-image-${index}`, created: false, submitted: false, verified: false, searchable: false })) }));
  await page.locator("#publish-open").click();
  await page.locator("#publisher-widen-consent").click();
  await page.getByRole("button", { name: "Append 2 items", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication incomplete");
  await expect(page.locator("#publisher-outcome-message")).toContainText(
    "satellite-poc may have been widened, but Studio could not confirm it. Check the collection in Geoportal before trying again.");
  await expect(page.locator("#publisher-outcome-message")).not.toContainText("was not widened");
  await openStudioSection(page, "Log");
  await expect(page.locator("#activity-log-list li").filter({ hasText: "satellite-poc may have been widened" })).toHaveCount(1);
  await expect(page.locator("#activity-log-list li").filter({ hasText: "satellite-poc was not widened" })).toHaveCount(0);
});
test("an own item outside the extent needs both the overwrite and the widening option before it counts", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  await reviewWithWidening(page, true);
  const bodies = await answerPublish(page, publishedJob({ widening: { state: "applied", ...widening },
    items: [{ id: "real-image-0", created: true, submitted: true, verified: true, searchable: true },
      { id: "real-image-1", updated: true, overwrite: true, created: false, submitted: true, verified: true, searchable: true }] }));
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-exception-list")).toContainText(
    "Skipped unless you correct the item, or select it below and widen the collection.");
  const append = (count: number) => page.getByRole("button", { name: `Append ${count} item${count === 1 ? "" : "s"}`, exact: true });
  const overwrite = page.locator("#publisher-exception-list calcite-checkbox");
  const consent = page.locator("#publisher-widen-consent");
  await expect(consent).toHaveJSProperty("disabled", true);
  await expect(page.locator("#publisher-widen-consent-summary")).toHaveText("Widening is needed only for items you select for overwrite above");
  await overwrite.click();
  await expect(append(1)).toBeVisible();
  await expect(consent).toHaveJSProperty("disabled", false);
  await expect(page.locator("#publisher-widen-consent-summary")).toHaveText("Widen satellite-poc to include 1 item");
  await consent.click();
  await expect(append(2)).toBeVisible();
  await overwrite.click();
  await expect(append(1)).toBeVisible();
  await expect(consent).toHaveJSProperty("checked", false);
  await expect(consent).toHaveJSProperty("disabled", true);
  await overwrite.click();
  await consent.click();
  await append(2).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication complete");
  expect(bodies).toEqual([{ planId, confirm: true, overwriteIds: ["real-image-1"], widenCollection: true }]);
});
test("replacing an own item outside the extent is never sent without the widening it depends on", async ({ page }) => {
  await fixture(page);
  await signIn(page);
  await reviewWithWidening(page, true);
  const bodies = await answerPublish(page, publishedJob());
  await page.locator("#publish-open").click();
  await page.locator("#publisher-exception-list calcite-checkbox").click();
  await expect(page.getByRole("button", { name: "Append 1 item", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Append 1 item", exact: true }).click();
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Publication complete");
  expect(bodies).toEqual([{ planId, confirm: true }]);
});
test("uncertain collection POST offers a read-only check, preserves its HTTP diagnosis and the draft", async ({ page }) => {
  await fixture(page);
  const uncertain = { id: planId, target, collectionId: "satellite-poc", state: "partial",
    error: "Geoportal returned a non-JSON response to POST /stac/collections (HTTP 500). No automatic write retry was made.",
    collectionSubmitted: true, collectionCreated: false, collectionVerified: false,
    items: [0, 1].map(index => ({ id: `real-image-${index}`, created: false, submitted: false, verified: false, searchable: false })) };
  let published = 0, checks = 0;
  await page.route("**/api/geoportal/local/publish", route => { published++; return route.fulfill({ status: 202, json: uncertain }); });
  await page.route("**/api/geoportal/local/reconcile?*", route => {
    checks++;
    expect(new URL(route.request().url()).searchParams.get("id")).toBe(planId);
    return route.fulfill({ json: { ...uncertain, state: "unverified", collectionVerified: true,
      collectionCheck: { status: "matching", checkedAt: "2026-01-01T10:00:00Z",
        action: "A matching collection is visible. This does not prove which request created it. Review a new plan only after checking collection membership and item IDs." } } });
  });
  await signIn(page);
  await page.locator("#publish-open").click();
  await page.locator("#publisher-publish").click();
  const message = page.locator("#publisher-outcome-message");
  await expect(message).toContainText("Use Check result (no writes)");
  await expect(message).toContainText("HTTP 500");
  await page.locator("#item-title input").fill("Corrected imagery title");
  await expect(message).toContainText("Use Check result (no writes)");
  await page.locator("#publisher-check").click();
  await expect(message).toContainText("A matching collection is visible");
  await expect(message).not.toContainText("HTTP 500");
  await expect(page.locator("#publisher-outcome-title")).toHaveText("Collection check: satellite-poc");
  await expect(message).toContainText("0 of 2 accepted, 0 verified");
  await page.getByRole("button", { name: "Import receipt and item results" }).click();
  await expect(page.locator("#publisher-receipt-error")).toContainText("Original submission error:");
  await expect(page.locator("#publisher-receipt-error")).toContainText("HTTP 500");
  await expect(page.locator("#batch-count")).toHaveText("2");
  expect(checks).toBe(1); expect(published).toBe(1);
});
test("final collection review supports bulk removal and preserves remaining drafts after reload", async ({ page }) => {
  await page.addInitScript(drafts => {
    if (localStorage.getItem("stac-studio.workspace.v1")) return;
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [], drafts, collection: "satellite-poc", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
  }, [1, 2, 3].map(index => ({ ...manualDraft(), id: `bulk-${index}`, title: `Bulk image ${index}`,
    datetime: "2024-06-08T10:46:31Z", bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif` })));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("3");
  await page.locator("#batch-select-mode").click();
  await page.getByRole("checkbox", { name: "Select item 1: Bulk image 1", exact: true }).check();
  await page.getByRole("checkbox", { name: "Select item 2: Bulk image 2", exact: true }).check();
  await expect(page.locator("#batch-remove-selected")).toHaveText("Remove selected (2)");
  await page.locator("#batch-remove-selected").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await expect(page.locator("#item-list")).toContainText("Bulk image 3");
  await expect(page.locator("#message")).toContainText("Source images and published records are unchanged");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toHaveText("Workspace saved");
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await page.locator("#batch-select-mode").click();
  await page.locator("#batch-select-all").click();
  await page.locator("#batch-remove-selected").click();
  await page.locator("#draft-removal-confirm").click();
  await expect(page.locator("#review-panel")).toBeHidden();
  await expect(page.locator("#stac-empty-state")).toBeVisible();
});
test("matching Studio authentication reuses the account without a popup and preserves explicit Geoportal logout", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, false,
    { method: "arcgis-oauth", portalUrl: studioAccount.portalUrl, clientId: studioAccount.clientId,
      callbackUrl: studioAccount.geoportalCallbackUrl });
  let signedIn = false, signedOut = false, denied = false, popups = 0;
  page.on("popup", () => { popups++; });
  await page.route("**/api/geoportal/azure/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname.split("/").at(-1);
    if (request.method() === "POST") mutations.push(path!);
    const session = { signedIn: true, username: studioAccount.username, csrf: "receiver-csrf" };
    if (path === "session") return route.fulfill({ json: signedIn ? session : { signedIn: false, canReuseStudio: !signedOut } });
    if (path === "studio-session") {
      expect(request.postDataJSON()).toEqual({});
      expect(request.headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
      if (denied) return route.fulfill({ status: 403, json: { error: "This Geoportal account does not have publishing permission." } });
      signedIn = true;
      return route.fulfill({ json: session });
    }
    if (path === "logout") {
      expect(request.headers()["x-studio-csrf"]).toBe("receiver-csrf");
      signedIn = false; signedOut = true;
      return route.fulfill({ json: { signedOut: true } });
    }
    throw new Error(`Unexpected reuse request: ${path}`);
  });
  await editCatalog(page, azureTarget + "/stac");
  await expect(page.locator("#metadata-publisher")).toContainText(studioAccount.username);
  await expect(page.locator("#publisher-account")).toContainText(studioAccount.username);
  expect(mutations).toEqual(["studio-session"]);
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#publisher-browser-signin")).toHaveText("Connect with Studio account");
  await expect(page.locator("#publisher-callback")).toBeHidden();
  await expect(page.locator("#publisher-password")).toBeHidden();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("studio-account-reuse.png") });
  denied = true;
  await page.locator("#publisher-browser-signin").click();
  await expect(page.locator("#connection-status")).toContainText("does not have publishing permission");
  await expect(page.locator("#publisher-review")).toBeHidden();
  await expect(page.locator("#readiness")).toHaveText("2 of 2 items ready for publication review");
  expect(mutations).toEqual(["studio-session", "logout", "studio-session"]);
  expect(popups).toBe(0);
});
test("a delayed Studio account exchange cannot restore a destination after switching away", async ({ page }) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, false,
    { method: "arcgis-oauth", portalUrl: studioAccount.portalUrl, clientId: studioAccount.clientId });
  let held: Route | undefined;
  await page.route("**/api/geoportal/azure/**", async route => {
    if (route.request().url().endsWith("/session"))
      return route.fulfill({ json: { signedIn: false, canReuseStudio: true } });
    expect(route.request().url()).toMatch(/\/studio-session$/);
    mutations.push("studio-session");
    held = route;
  });
  await editCatalog(page, azureTarget + "/stac");
  await expect.poll(() => !!held).toBe(true);
  await editCatalog(page, target + "/stac");
  await openGeoportalAccount(page);
  if (!held) throw new Error("Studio exchange request was not intercepted.");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/studio-session"));
  await held.fulfill({ json: { signedIn: true, username: "previous-account", csrf: "stale-csrf" } });
  await finished;
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-account")).toHaveText("");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  expect(mutations).toEqual(["studio-session"]);
});
async function review(page: Page) {
  await signIn(page);
  await expect(page.locator("#publisher-account")).toContainText("fixture-user");
  await page.locator("#publisher-review").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  await expect(page.locator("#publisher-plan")).toContainText("Existing items are never reassigned");
}
async function browserFixture(page: Page, method = "arcgis-oauth") {
  const portalUrl = "https://organization.example.test/portal";
  const authentication = { method, clientId: "studio-fixture", portalUrl,
    callbackUrl: "https://studio.example.test/api/geoportal/oauth-callback" };
  const mutations = await fixture(page, "completed", false, false, undefined, false, false, authentication, 0, false, false, true);
  const state = { pending: false, ready: false, denied: false, signedIn: false, revoked: false, providerVisits: 0 };
  const requestId = "r".repeat(43);
  const authorizeEndpoint = method === "geoportal-oauth" ? `${azureTarget}/oauth2/authorize` : `${portalUrl}/sharing/rest/oauth2/authorize`;
  await page.context().route(`${authorizeEndpoint}**`, async route => {
    state.providerVisits++;
    expect(new URL(route.request().url()).searchParams.get("response_type")).toBe("code");
    await route.fulfill({ contentType: "text/html",
      body: "<!doctype html><html><title>Synthetic organization sign-in</title><body>Fixture only: no credentials requested.</body></html>" });
  });
  await page.route("**/api/geoportal/azure/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname.split("/").at(-1);
    if (request.method() === "POST") mutations.push(path!);
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path === "session") return send(state.signedIn && !state.revoked
      ? { signedIn: true, username: "organization-user", csrf: "fixture-csrf" }
      : { signedIn: false, ...(state.revoked ? { message: "This account no longer has publishing permission." } : {}) });
    if (path === "oauth-pending") return send({ pending: state.pending, ...(state.pending ? { requestId } : {}) });
    if (path === "oauth-start") {
      state.pending = true;
      return send({ requestId, authorizeUrl: `${authorizeEndpoint}?response_type=code&client_id=studio-fixture` });
    }
    if (path === "oauth-status") {
      expect(request.postDataJSON()).toEqual({ requestId });
      if (state.denied) return send({ error: "Geoportal account does not have publishing permission." }, 403);
      if (!state.ready) return send({ pending: true });
      state.signedIn = true; state.pending = false;
      return send({ signedIn: true, username: "organization-user", csrf: "fixture-csrf", canManageDestinations: false });
    }
    if (path === "oauth-cancel") { state.pending = false; return send({ cancelled: true }); }
    if (path === "logout") { state.signedIn = false; return send({ signedOut: true }); }
    throw new Error(`Unexpected browser authentication request: ${path}`);
  });
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="azure"]').click();
  await expect(page.locator("#publisher-destination")).toHaveText(azureTarget);
  await expect(page.locator("#publisher-login")).toBeHidden();
  return { state, mutations, authentication };
}
test("browser authentication uses a separate provider tab, preserves drafts and restores verified identity after reload", async ({ page }, info) => {
  const { state, mutations } = await browserFixture(page);
  await expect(page.locator("#publisher-browser-signin")).toHaveText("Continue with ArcGIS");
  await expect(page.locator("#publisher-auth-help")).toContainText("organization.example.test");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("browser-authentication.png") });
  const popupPromise = page.waitForEvent("popup");
  await page.locator("#publisher-browser-signin").click();
  const popup = await popupPromise;
  await expect(popup).toHaveTitle("Synthetic organization sign-in");
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  expect(state.providerVisits).toBe(1);
  await expect(page.locator("#publisher-browser-cancel")).toBeVisible();
  state.ready = true;
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as organization-user");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await expect(page.locator("#publish-open").getByRole("button")).toBeFocused();
  expect(mutations).not.toContain("login");
  expect(mutations).not.toContain("publish");
  expect(mutations).not.toContain("plan");
  await page.locator("#save-workspace").click();
  await page.reload();
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as organization-user");
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-signout")).toBeVisible();
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#connection-status")).toContainText("organization may still be signed in");
  await expect(page.locator("#publisher-browser-signin")).toBeVisible();
  await expect(page.locator("#publisher-login")).toBeHidden();
});
test("browser authentication cancellation and denied roles keep the draft and never fall back to passwords", async ({ page }) => {
  const { state, mutations } = await browserFixture(page);
  await page.locator("#publisher-browser-signin").click();
  await expect(page.locator("#publisher-browser-cancel")).toBeVisible();
  await page.locator("#publisher-browser-cancel").click();
  await expect(page.locator("#connection-status")).toContainText("sign-in cancelled");
  await expect(page.locator("#publisher-browser-signin").getByRole("button")).toBeEnabled();
  expect(state.pending).toBe(false);
  state.denied = true;
  await page.locator("#publisher-browser-signin").click();
  await expect(page.locator("#connection-status")).toContainText("publishing permission");
  await expect(page.locator("#connection-status")).toBeInViewport();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-review")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  expect(mutations.filter(path => path === "oauth-start")).toHaveLength(2);
  expect(mutations).not.toContain("login");
  expect(mutations).not.toContain("publish");
});
test("native browser authentication cancels on Escape and returns keyboard focus without changing the draft", async ({ page }) => {
  const { state, mutations } = await browserFixture(page, "geoportal-oauth");
  await expect(page.locator("#publisher-browser-signin")).toHaveText("Continue with Geoportal");
  await page.locator("#publisher-browser-signin").getByRole("button").press("Enter");
  await expect(page.locator("#publisher-browser-cancel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#publish-open").getByRole("button")).toBeFocused();
  await expect(page.locator("#publisher-message")).toContainText("sign-in cancelled");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  expect(state.pending).toBe(false);
  expect(mutations).not.toContain("login");
});
test("browser authentication resumes a pending same-browser sign-in after reload without another provider request", async ({ page }) => {
  const { state, mutations } = await browserFixture(page);
  await page.keyboard.press("Escape");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toHaveText("Workspace saved");
  state.pending = true;
  await page.reload();
  await expect(page.locator("#publisher-browser-cancel")).toBeVisible();
  state.ready = true;
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as organization-user");
  expect(mutations).not.toContain("oauth-start");
  expect(state.providerVisits).toBe(0);
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  state.revoked = true;
  await page.reload();
  await expect(page.locator("#publisher-message")).toContainText("no longer has publishing permission");
  await expect(page.locator("#metadata-publisher")).toBeEmpty();
  await expect(page.locator("#publisher-review")).toBeHidden();
});
test("browser authentication reports blocked popups and unsupported methods without sending credentials", async ({ page }, info) => {
  const { mutations } = await browserFixture(page);
  await page.evaluate(() => { window.open = () => null; });
  await page.locator("#publisher-browser-signin").click();
  await expect(page.locator("#connection-status")).toContainText("Allow a sign-in tab");
  expect(mutations).toEqual([]);
  await page.keyboard.press("Escape");
  await page.locator("#save-workspace").click();
  await expect(page.locator("#save-status")).toHaveText("Workspace saved");
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "azure", targets: [{ id: "azure", label: "Custom proxy", target: azureTarget,
      authentication: { method: "unsupported" } }]
  } }));
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-auth-help")).toContainText("Sign-in setup is required");
  await expect(page.locator("#publisher-browser-signin")).toBeHidden();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("unsupported-authentication.png") });
  expect(mutations).toEqual([]);
});
async function openConnections(page: Page) {
  const dialog = page.locator("#geoportal-connection").getByRole("dialog");
  if (await dialog.isVisible()) {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
  await openStudioSection(page, "Connections");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
}
test("connection setup shows the extra Studio redirect only for OAuth methods", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, true);
  await openConnections(page);
  await page.locator("#connection-add").click();
  const picker = page.locator("#destination-auth");
  const callback = page.locator("#destination-callback");
  await expect(callback).toBeHidden();
  for (const method of ["basic", "geoportal-oauth", "arcgis-oauth", "unsupported"]) {
    await picker.click();
    await picker.locator(`calcite-combobox-item[value="${method}"]`).click();
    await expect(picker).not.toHaveAttribute("open", "");
    if (method.endsWith("-oauth")) {
      await expect(callback).toBeVisible();
      await expect(callback).toHaveAttribute("read-only", "");
      await expect(callback.locator("input")).toHaveValue(studioAccount.geoportalCallbackUrl);
      await expect(page.locator("#destination-callback-help")).toContainText("Only a separate Geoportal OAuth sign-in");
      if (method === "arcgis-oauth") await expect(page.locator("#destination-portal-field")).toBeVisible();
      else await expect(page.locator("#destination-portal-field")).toBeHidden();
      await callback.scrollIntoViewIfNeeded();
      await expectNoPanelOverflow(page);
      await page.screenshot({ path: info.outputPath(`${method}-connection-setup.png`), fullPage: true });
    } else {
      await expect(callback).toBeHidden();
      await expect(page.locator("#destination-callback-help")).toBeHidden();
    }
  }
  await expect(page.locator("#destination-save").getByRole("button")).toBeDisabled();
  for (const help of await page.locator("#studio-connections p").allTextContents())
    expect(help.trim().split(/\s+/).length).toBeLessThanOrEqual(20);
  expect(mutations).toEqual([]);
});
test("ArcGIS Studio owner configures OAuth without any Geoportal administrator sign-in", async ({ page }, info) => {
  await fixture(page, "completed", false, false, undefined, false, true);
  await openConnections(page);
  await page.locator("#connection-add").click();
  await page.locator("#destination-name input").fill("Organization Geoportal");
  await page.locator("#destination-url input").fill("https://sso.example.test/geoportal");
  await page.locator("#destination-auth").click();
  await expect(page.locator('#destination-auth calcite-combobox-item[value="arcgis-oauth"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("authentication-method-picker.png") });
  await page.locator('#destination-auth calcite-combobox-item[value="arcgis-oauth"]').click();
  await expect(page.locator("#destination-oauth-fields")).toBeVisible();
  await page.locator("#destination-client-id input").fill("separate-studio-client");
  await page.locator("#destination-portal-url input").fill("https://organization.example.test/portal/");
  let saved = false;
  await page.route("**/api/geoportal/setup/destinations", async route => {
    expect(route.request().postDataJSON()).toEqual({ label: "Organization Geoportal", target: "https://sso.example.test/geoportal",
      confirm: true, authentication: { method: "arcgis-oauth", clientId: "separate-studio-client", portalUrl: "https://organization.example.test/portal" } });
    saved = true;
    await route.fulfill({ status: 201, json: { added: "sso", targets: [
      { id: "local", label: "Local Geoportal", target },
      { id: "sso", label: "Organization Geoportal", target: "https://sso.example.test/geoportal",
        authentication: { method: "arcgis-oauth", clientId: "separate-studio-client", portalUrl: "https://organization.example.test/portal",
          callbackUrl: "https://studio.example.test/api/geoportal/oauth-callback" } }
    ] } });
  });
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-status")).toContainText("Connection settings saved");
  expect(saved).toBe(true);
  await page.locator("#destination-test").click();
  await expect(page.locator("#publisher-browser-signin")).toBeVisible();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await page.getByRole("button", { name: "About this connection", exact: true }).click();
  await expect(page.locator("#publisher-callback")).toContainText("/api/geoportal/oauth-callback");
  await expectNoPanelOverflow(page);
});
test("dynamic destination discovery fills its provider, reuses a Studio client and clears stale settings when the URL changes", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, true);
  await openConnections(page);
  await page.locator("#connection-add").click();
  await page.locator("#destination-name input").fill("Another Geoportal");
  await page.locator("#destination-url input").fill("https://another.example.test/");
  await page.route("**/api/geoportal/setup/discovery", async route => {
    expect(route.request().postDataJSON()).toEqual({ target: "https://another.example.test", confirm: true });
    mutations.push("destination-discovery");
    await route.fulfill({ json: { authentication: { method: "arcgis-oauth", portalUrl: "https://organization.example.test/portal",
      clientId: "existing-studio-client" }, callbackUrl: "https://studio.example.test/api/geoportal/oauth-callback",
      message: "ArcGIS sign-in detected. Reusing this Studio's configured registration for the same provider; review before saving." } });
  });
  await page.locator("#destination-discover").click();
  await expect(page.locator("#setup-status")).toContainText("Reusing this Studio");
  await expect(page.locator("#setup-status")).toBeInViewport();
  await expect(page.locator("#destination-client-id input")).toHaveValue("existing-studio-client");
  await expect(page.locator("#destination-portal-url input")).toHaveValue("https://organization.example.test/portal");
  await expect(page.locator("#destination-callback input")).toHaveValue(studioAccount.geoportalCallbackUrl);
  await expect(page.locator("#destination-save").getByRole("button")).toBeDisabled();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("dynamic-provider-discovery.png") });
  await page.locator("#destination-url input").fill("https://different.example.test/geoportal");
  await expect(page.locator("#destination-oauth-fields")).toBeHidden();
  await expect(page.locator("#destination-client-id input")).toHaveValue("");
  expect(mutations).toEqual(["destination-discovery"]);
});
test("a fresh Studio operator can add the first Geoportal without seeded connections", async ({ page }, info) => {
  const targets: { id: string; label: string; target: string; authentication: { method: string } }[] = [];
  let saves = 0;
  await page.route("**/api/geoportal/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/config")) return route.fulfill({ json: { enabled: true, targets,
      ...(targets[0] ? { defaultTarget: targets[0].id } : {}) } });
    if (path.endsWith("/setup/destinations")) {
      expect(route.request().headers()["x-studio-csrf"]).toBe("studio-csrf");
      expect(route.request().postDataJSON()).toEqual({ label: "First Geoportal",
        target: "https://first.example.test/geoportal", authentication: { method: "basic" }, confirm: true });
      targets.push({ id: "saved-first", label: "First Geoportal", target: "https://first.example.test/geoportal",
        authentication: { method: "basic" } });
      saves++;
      return route.fulfill({ status: 201, json: { targets, added: "saved-first" } });
    }
    if (path.endsWith("/saved-first/session")) return route.fulfill({ json: { signedIn: false } });
    throw new Error(`Unexpected fresh-install request: ${path}`);
  });
  await page.goto("/");
  await openStudioSection(page, "Connections");
  await expect(page.locator("#connection-account")).toBeHidden();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#sidebar-back")).toBeFocused();
  await page.locator("#connection-add").click();
  await page.locator("#destination-name input").fill("First Geoportal");
  await page.locator("#destination-url input").fill("https://first.example.test/geoportal");
  await expect(page.locator("#destination-name input")).toHaveValue("First Geoportal");
  await expect(page.locator("#destination-url input")).toHaveValue("https://first.example.test/geoportal");
  await page.locator("#destination-auth").click();
  await page.locator('#destination-auth calcite-combobox-item[value="basic"]').click();
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-status")).toContainText("Connection settings saved");
  await expect(page.locator("#destination-auth")).toHaveJSProperty("value", "basic");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("first-geoportal.png") });
  await page.locator("#connection-settings").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-destination")).toHaveText("https://first.example.test/geoportal");
  await expect(page.locator("#publisher-login")).toBeVisible();
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-destination")).toHaveText("https://first.example.test/geoportal");
  expect(saves).toBe(1);
});
test("Studio owner saves with explicit trust and preserves Geoportal sessions and drafts across setup and reload", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, true);
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await openConnections(page);
  await page.locator("#connection-add").click();
  await expect(page.locator("#destination-form")).toBeVisible();
  await page.locator("#destination-name input").fill("Saved Geoportal");
  await page.locator("#destination-url input").fill("https://saved.example.test/geoportal/");
  await page.locator("#destination-auth").click();
  await page.locator('#destination-auth calcite-combobox-item[value="basic"]').click();
  await expect(page.locator("#destination-save").getByRole("button")).toBeDisabled();
  await page.locator("#destination-consent").click();
  const failSave = (route: Route) => route.fulfill({ status: 503, json: { error: "Destination storage is temporarily unavailable." } });
  await page.route("**/api/geoportal/setup/destinations", failSave);
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-status")).toContainText("storage is temporarily unavailable");
  await expect(page.locator("#setup-status")).toBeInViewport();
  await expect(page.locator("#destination-name input")).toHaveValue("Saved Geoportal");
  await expect(page.locator("#destination-save").getByRole("button")).toBeEnabled();
  await page.unroute("**/api/geoportal/setup/destinations", failSave);
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-status")).toContainText("Connection settings saved");
  await expect(page.locator("#setup-status")).toBeInViewport();
  await expect(page.locator("#account-label")).toContainText("fixture-user");
  await expect(page.locator("#destination-name input")).toHaveValue("Saved Geoportal");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("saved-destination.png") });
  await page.locator("#connection-settings").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  const picker = page.locator("#publisher-target");
  await picker.click();
  const saved = picker.locator('calcite-combobox-item[value="saved-fixture"]');
  await expect(saved).toBeInViewport();
  await page.screenshot({ path: info.outputPath("saved-destination-picker.png") });
  await saved.click();
  await expect(page.locator("#publisher-destination")).toHaveText("https://saved.example.test/geoportal");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await expect(page.locator("#catalog input")).toHaveValue("https://saved.example.test/geoportal/stac");
  await page.locator("#save-workspace").click();
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-destination")).toHaveText("https://saved.example.test/geoportal");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#destination-form")).toBeHidden();
  expect(mutations).toEqual(["login", "destinations", "logout"]);
});
test("Geoportal sign-in cannot grant Studio ownership to another ArcGIS member", async ({ page }) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "member", isOwner: false } }));
  const mutations = await fixture(page);
  await signIn(page);
  await expect(page.locator("#account-label")).toHaveText("Signed in as fixture-user");
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).toBeHidden();
  await openConnections(page);
  await expect(page.locator("#destination-form")).toBeHidden();
  await expect(page.locator("#destination-permission")).toContainText("Studio administrators");
  expect(mutations).toEqual(["login"]);
});
test("Studio owner repairs a pending Geoportal through the setup action without a Geoportal login", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, true, { method: "unsupported" });
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="azure"]').click();
  await page.locator("#publisher-setup").click();
  await expect(page.locator("#connection-settings").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#destination-url input")).toHaveValue(azureTarget);
  await expect(page.locator("#destination-url input")).toBeDisabled();
  await page.locator("#destination-auth").click();
  await page.locator('#destination-auth calcite-combobox-item[value="arcgis-oauth"]').click();
  await page.locator("#destination-use-studio").click();
  await expect(page.locator("#setup-status")).toContainText("Studio reuses your signed-in account");
  await expect(page.locator("#destination-client-id input")).toHaveValue(studioAccount.clientId);
  await expect(page.locator("#destination-portal-url input")).toHaveValue(studioAccount.portalUrl);
  let saved = false;
  await page.route("**/api/geoportal/setup/authentication", route => {
    const input = route.request().postDataJSON();
    expect(input.id).toBe("azure");
    expect(input.target).toBeUndefined();
    expect(input.authentication).toEqual({ method: "arcgis-oauth", clientId: studioAccount.clientId, portalUrl: studioAccount.portalUrl });
    saved = true;
    return route.fulfill({ json: { updated: "azure", targets: [
      { id: "local", label: "Local Geoportal", target },
      { id: "azure", label: "Azure Geoportal", target: azureTarget, authentication: input.authentication }
    ] } });
  });
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-status")).toContainText("Use this Geoportal");
  expect(saved).toBe(true);
  expect(mutations).toEqual([]);
  await page.screenshot({ path: info.outputPath("repaired-pending-connection.png") });
  await page.locator("#destination-test").click();
  await expect(page.locator("#publisher-browser-signin")).toBeVisible();
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-setup")).toBeHidden();
});
test("remembered Geoportal usernames are opt-in and scoped to the Studio user and destination, never passwords", async ({ page }, info) => {
  await fixture(page);
  await expect(page.locator("#publisher-username input")).toHaveAttribute("autocomplete", "username");
  await expect(page.locator("#publisher-password input")).toHaveAttribute("autocomplete", "current-password");
  await expect(page.locator("#publisher-remember-username")).toHaveJSProperty("checked", false);
  await page.locator("#publisher-remember-username").click();
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  const remembered = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("studio-geoportal-username:")));
  await expect.poll(remembered).toHaveLength(1);
  const entries = await remembered();
  expect(entries[0][1]).toBe("fixture-user");
  expect(entries[0][0]).toContain("studio-owner");
  expect(entries[0][0]).toContain(target);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("fixture-password");
  await page.reload();
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#publisher-username input")).toHaveValue("fixture-user");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#publisher-remember-username")).toHaveJSProperty("checked", true);
  await page.screenshot({ path: info.outputPath("remembered-geoportal-username.png") });
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="azure"]').click();
  await expect(page.locator("#publisher-username input")).toHaveValue("");
  await expect(page.locator("#publisher-remember-username")).toHaveJSProperty("checked", false);
  await page.locator("#publisher-target").click();
  await page.locator('#publisher-target calcite-combobox-item[value="local"]').click();
  await expect(page.locator("#publisher-username input")).toHaveValue("fixture-user");
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "another-studio-user" } }));
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-username input")).toHaveValue("");
  await expect(page.locator("#publisher-remember-username")).toHaveJSProperty("checked", false);
  await page.route("**/api/studio/session", route => route.fulfill({ json: studioAccount }));
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-username input")).toHaveValue("fixture-user");
  await page.locator("#publisher-remember-username").click();
  await expect.poll(remembered).toHaveLength(0);
  await page.reload();
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-username input")).toHaveValue("");
});
test("failed or unselected Geoportal sign-in never saves a username", async ({ page }) => {
  await fixture(page, "completed", true);
  await page.locator("#publisher-remember-username").click();
  await signIn(page);
  await expect(page.locator("#connection-status")).toContainText("rejected");
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("studio-geoportal-username:")))).toEqual([]);
  await page.route("**/api/geoportal/local/login", route => route.fulfill({ json: { username: "fixture-user", csrf: "fixture-csrf" } }));
  await page.locator("#publisher-remember-username").click();
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("studio-geoportal-username:")))).toEqual([]);
});
test("remembered username storage errors are visible without undoing a successful Geoportal sign-in", async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("studio-geoportal-username:")) throw new DOMException("Storage blocked", "SecurityError");
      return setItem.call(this, key, value);
    };
  });
  await fixture(page);
  await page.locator("#publisher-remember-username").click();
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#publisher-message")).toContainText("Signed in, but the username could not be saved");
  await expect(page.locator("#metadata-publisher")).toContainText("fixture-user");
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-signout")).toBeVisible();
});
test("remembered username read and removal failures remain actionable", async ({ page }) => {
  await fixture(page);
  await page.locator("#publisher-remember-username").click();
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await openGeoportalAccount(page);
  await page.locator("#publisher-signout").click();
  await page.evaluate(() => {
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function(key) {
      if (key.startsWith("studio-geoportal-username:")) throw new DOMException("Storage blocked", "SecurityError");
      return removeItem.call(this, key);
    };
  });
  await page.locator("#publisher-remember-username").click();
  await expect(page.locator("#publisher-remember-username")).toHaveJSProperty("checked", true);
  await expect(page.locator("#connection-status")).toContainText("could not be removed");
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await openGeoportalAccount(page);
  await page.evaluate(() => {
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key.startsWith("studio-geoportal-username:")) throw new DOMException("Storage blocked", "SecurityError");
      return getItem.call(this, key);
    };
  });
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#connection-status")).toContainText("Saved usernames are unavailable");
  await expect(page.locator("#publisher-username input")).toHaveValue("");
});
test("Connections account dialog returns focus, clears dismissed passwords and preserves the compact metadata review", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, false, undefined, false, false, undefined, 0, false, false, true);
  const dialog = page.getByRole("dialog", { name: "Geoportal sign in", exact: true });
  await expect(dialog).toBeVisible();
  await page.locator("#publisher-password input").fill("not-submitted");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(page.locator("#publish-open").getByRole("button")).toBeFocused();
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await expect(page.locator("#technical-details")).not.toHaveAttribute("expanded", "");
  await expect(page.locator("#preview-block")).not.toHaveAttribute("expanded", "");
  await expect(page.locator("#publisher-details")).not.toHaveAttribute("expanded", "");
  await expectNoPanelOverflow(page);
  await page.locator("#stac-heading").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("compact-stac.png"), animations: "disabled" });
  await page.locator("#connections-menu").getByRole("button").press("Enter");
  await page.locator("#sidebar-tab-connections").press("Enter");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#sidebar-back")).toBeFocused();
  await page.locator("#account-menu").getByRole("button").press("Enter");
  await expect(page.locator("#publisher-username input")).toBeFocused();
  await page.locator("#publisher-password input").fill("active-field");
  await page.locator("#studio-connections").dispatchEvent("calciteDialogClose");
  await page.locator("#geoportal-connection").dispatchEvent("calciteDialogOpen");
  await expect(page.locator("#publisher-password input")).toBeFocused();
  await expect(page.locator("#publisher-password input")).toHaveValue("active-field");
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as fixture-user");
  expect(mutations).toEqual(["login"]);
});
test("Enter submits the exact synthetic sign-in fields once and clears the password", async ({ page }) => {
  const mutations = await fixture(page);
  await page.locator("#publisher-username input").fill("fixture-user");
  await page.locator("#publisher-password input").fill("fixture-password");
  await page.locator("#publisher-password input").press("Enter");
  await expect(page.locator("#publisher-account")).toContainText("fixture-user");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  expect(mutations).toEqual(["login"]);
});
test.skip("whole collection import requires private sign-in, review and explicit consent; verifies every item", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const mutations = await fixture(page);
  expect(mutations).toEqual([]);
  await review(page);
  expect(mutations).toEqual(["login", "plan"]);
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#publisher-plan")).toContainText("2 imagery items");
  await expect(page.locator("#publisher-plan")).toContainText(target);
  await expect(page.locator("#publisher-metadata-warning")).toBeVisible();
  await expect(page.locator("#publisher-metadata-message")).toContainText("2 of 2 items");
  await expect(page.locator("#publisher-metadata-message")).toContainText("does not reread imagery");
  await expect(page.locator("#publisher-confirmation")).toContainText("publicly readable");
  await expect(page.locator("#publisher-publish").getByRole("button")).toBeDisabled();
  await expect(page.locator("#publisher-consent")).toBeInViewport();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("batch-publication-confirmation.png") });
  await page.locator("#publisher-consent").click();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#item-id input")).toBeDisabled();
  await expect(page.locator("#publisher-status")).toContainText("2 of 2 imagery items verified");
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
  await expect(page.locator("#publisher-open-catalog")).toBeVisible();
  await expect(page.locator("#publisher-status")).toContainText("file access was not checked");
  await expect(page.locator("#item-id input")).toHaveValue("real-image-0");
  await page.getByRole("button", { name: "Import receipt and item results", exact: true }).click();
  await expect(page.locator("#publisher-results li")).toHaveCount(2);
  await expect(page.locator("#publisher-results")).toContainText("verified and searchable");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("batch-publication-complete.png") });
  expect(errors).toEqual([]);
});
test.skip("review recognizes existing technical fields without claiming extraction completeness", async ({ page }) => {
  await fixture(page, "completed", false, false, undefined, true);
  await review(page);
  await expect(page.locator("#preflight-summary")).toContainText("0 of 2 items lack technical metadata");
  await expect(page.locator("#preflight-summary")).toContainText("have not been verified");
  await expect(page.locator("#publisher-metadata-warning")).toBeHidden();
  await expect(page.locator("#publisher-publish").getByRole("button")).toBeDisabled();
});
test.skip("import destination follows its URL and picker without changing portable exports; switching resets confirmation without logout", async ({ page }, info) => {
  const mutations = await fixture(page, "completed", false, true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "JSON preview", exact: true }).click();
  const portablePreview = await page.locator("#json-preview").innerText();
  const requests: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().includes("/api/geoportal/")) requests.push(new URL(request.url()).pathname);
  });
  const picker = page.locator("#publisher-target");
  const azureOption = picker.locator('calcite-combobox-item[value="azure"]');
  await openGeoportalAccount(page);
  await picker.click();
  await expect(azureOption).toBeVisible();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("geoportal-destination-picker.png") });
  await page.keyboard.press("Escape");
  await expect(picker).not.toHaveAttribute("open", "");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "20px";
    document.documentElement.classList.add("calcite-mode-dark");
  });
  await picker.click();
  await expect(azureOption).toBeInViewport();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("geoportal-destination-picker-dark-enlarged.png") });
  await azureOption.click();
  await expect(page.locator("#catalog input")).toHaveValue(azureTarget + "/stac");
  await expect(page.locator("#publisher-destination")).toHaveText(azureTarget);
  await expect(page.locator("#ack").getByRole("checkbox")).toBeChecked();
  await expect(page.locator("#json-preview")).toHaveText(portablePreview);
  await review(page);
  await expect(page.locator("#publisher-plan")).toContainText("matching empty collection");
  await expect(page.locator("#publisher-plan")).toContainText(azureTarget);
  await page.locator("#publisher-consent").click();
  await expect(picker).toHaveJSProperty("disabled", false);
  await editCatalog(page, target + "/stac");
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await expect(page.locator("#publisher-username input")).toHaveValue("");
  await expect(page.locator("#publisher-destination")).toHaveText(target);
  expect(requests).not.toContain("/api/geoportal/azure/logout");
  expect(requests).toContain("/api/geoportal/azure/login");
  expect(requests).toContain("/api/geoportal/azure/plan");
  expect(mutations).not.toContain("publish");
});
test.skip("a delayed session restore cannot sign into a changed destination", async ({ page }) => {
  let heldSession: Route | undefined;
  const mutations = await fixture(page, "completed", false, false, async route => {
    if (route.request().url().endsWith("/local/session")) heldSession = route;
    else await route.fulfill({ json: { signedIn: false } });
  });
  await expect.poll(() => !!heldSession).toBe(true);
  await editCatalog(page, azureTarget + "/stac");
  await openGeoportalAccount(page);
  await expect(page.locator("#publisher-destination")).toHaveText(azureTarget);
  if (!heldSession) throw new Error("Initial session request was not intercepted.");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/local/session"));
  await heldSession.fulfill({ json: { signedIn: true, username: "old-local-user", csrf: "stale-csrf" } });
  await finished;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(page.locator("#publisher-account")).toHaveText("");
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  expect(mutations).toEqual([]);
});
test.skip("a delayed default destination never replaces a Catalog URL being edited", async ({ page }) => {
  let heldConfig: Route | undefined;
  await page.route("**/api/geoportal/config", async route => { heldConfig = route; });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  await page.getByRole("button", { name: "Import into Geoportal", exact: true }).click();
  await editCatalog(page, "https://my-test");
  if (!heldConfig) throw new Error("Configuration request was not intercepted.");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/geoportal/config"));
  await heldConfig.fulfill({ json: { enabled: true, defaultTarget: "local",
    targets: [{ id: "local", label: "Local Geoportal", target }] } });
  await finished;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await expect(page.locator("#catalog input")).toHaveValue("https://my-test");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-recovery")).toBeVisible();
  await expect(page.locator("#publisher-recovery-message")).toContainText("does not match a configured Geoportal");
});
test.skip("unapproved Catalog URLs never fall back to Azure or receive credentials", async ({ page }) => {
  const mutations = await fixture(page);
  await page.locator("#publisher-password input").fill("fixture-password");
  await editCatalog(page, "https://unapproved.example.test/stac");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-recovery")).toBeVisible();
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#download").getByRole("button", { includeHidden: true })).toBeEnabled();
  await expect(page.locator("#download-collection").getByRole("button", { includeHidden: true })).toBeEnabled();
  await expect(page.locator("#definition-warning")).toContainText("creates no item records");
  expect(mutations).toEqual([]);
});
test.skip("unapproved Catalog URLs recover through an inline approved destination without publishing or losing drafts", async ({ page }, info) => {
  const mutations = await fixture(page);
  await editCatalog(page, "https://unapproved.example.test/stac");
  const picker = page.locator("#publisher-recovery-target");
  await expect(picker).toBeVisible();
  await picker.click();
  await expect(picker.getByRole("option", { name: "Azure Geoportal" })).toBeVisible();
  await expect(picker.locator('calcite-combobox-item[value="azure"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("publishing-destination-recovery.png"), animations: "disabled" });
  await picker.getByRole("combobox").press("Escape");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await picker.click();
  await picker.locator('calcite-combobox-item[value="azure"]').click();
  await expect(page.locator("#publisher-recovery")).toBeHidden();
  await expect(page.locator("#catalog input")).toHaveValue(azureTarget + "/stac");
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#publisher-status")).toContainText("sign in when you import");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  expect(mutations).toEqual([]);
  await page.locator("#save-workspace").click();
  await page.reload();
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Import into Geoportal", exact: true }).click();
  await expect(page.locator("#publisher-recovery")).toBeHidden();
  await expect(page.locator("#publisher-destination")).toHaveText(azureTarget);
  expect(mutations).toEqual([]);
});
for (const isOwner of [true, false]) test(`missing publishing destinations guide ${isOwner ? "administrators" : "members"} without showing sign-in`, async ({ page }) => {
  const unexpected: string[] = [];
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner } }));
  await page.route("**/api/geoportal/**", route => {
    if (new URL(route.request().url()).pathname.endsWith("/config"))
      return route.fulfill({ json: { enabled: true, targets: [], sourceExtraction: { enabled: false } } });
    unexpected.push(route.request().url());
    return route.fulfill({ status: 500, json: { error: "Unexpected Geoportal request." } });
  });
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await page.locator("#source-name input").fill("Unfinished source");
  await expect(page.locator("#publisher-recovery")).toBeVisible();
  await expect(page.locator("#publisher-recovery-target")).toBeHidden();
  await expect(page.locator("#publisher-recovery-message")).toContainText(isOwner ? "Add a Geoportal connection" : "administrator needs to add");
  await page.locator("#publisher-recovery-connections").click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#account-menu")).toBeHidden();
  if (isOwner) await expect(page.locator("#connection-add")).toBeVisible();
  else await expect(page.locator("#connection-add")).toBeHidden();
  await expect(page.locator("#sidebar-back")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#publisher-recovery-connections").getByRole("button")).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished source");
  expect(unexpected).toEqual([]);
});
test.skip("partial imports preserve the draft and receipt across reload; check result never retries writes", async ({ page }) => {
  const mutations = await fixture(page, "partial");
  await page.keyboard.press("Escape");
  await page.locator("#save-workspace").click();
  await review(page);
  await page.locator("#publisher-consent").click();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#publisher-status")).toContainText("1 of 2 accepted, 0 verified");
  await expect(page.locator("#publisher-status")).toContainText("Collection created.");
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await page.reload();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#publisher-status")).toContainText("1 of 2 accepted, 0 verified");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await page.locator("#publisher-check").click();
  await expect(page.locator("#publisher-status")).toContainText("2 of 2 imagery items verified");
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
  expect(mutations.filter(path => path === "reconcile")).toHaveLength(1);
});

test("saved import history recovers results without a browser receipt or a batch", async ({ page }, info) => {
  const mutations = await fixture(page);
  await signIn(page);
  await page.evaluate(() => { sessionStorage.clear(); localStorage.removeItem("stac-studio.workspace.v1"); });
  await page.reload();
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#batch-count")).toHaveText("0");
  await openStudioSection(page, "Connections");
  await page.locator("#connections-import-history").click();
  await expect(page.locator("#publisher-history-refresh").getByRole("button")).toBeFocused();
  await page.locator("#publisher-history-refresh").click();
  await expect(page.locator("#publisher-history-message")).toContainText("1 saved imports loaded");
  await page.getByRole("button", { name: "Check saved result (no writes)", exact: true }).click();
  await expect(page.locator("#publisher-outcome")).toContainText("2 of 2 imagery items verified");
  await expect(page.locator("#publisher-result")).toBeVisible();
  await expectNoPanelOverflow(page);
  await page.locator("#publisher-history-refresh").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("saved-import-history.png"), animations: "disabled" });
  expect(mutations.filter(path => path === "publish" || path === "plan")).toEqual([]);
  expect(mutations.filter(path => path === "reconcile")).toHaveLength(1);
});

test("an interrupted import listed in the Log opens the saved import history without writing", async ({ page }) => {
  const jobs = await fakeJobs(page);
  const title = "Publish 2 item(s) to satellite-poc";
  const job = jobs.add({ kind: "publish", title, link: { receipt: planId } });
  jobs.finish(job, "interrupted", "Studio restarted while this import was running. Sign in to Geoportal and use Check result to confirm what was imported.");
  const mutations = await fixture(page);
  await signIn(page);
  await expect(page.locator("#account-label")).toHaveText("Signed in as fixture-user");
  await openStudioSection(page, "Log");
  const card = page.locator("#background-jobs li").filter({ hasText: title });
  await expect(card).toHaveAttribute("data-state", "interrupted");
  await card.getByRole("button", { name: `Open import history: ${title}` }).click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#publisher-history-refresh").getByRole("button")).toBeFocused();
  await page.locator("#publisher-history-refresh").click();
  await expect(page.locator("#publisher-history-message")).toContainText("1 saved imports loaded");
  expect(jobs.calls.dismiss).toEqual([]);
  expect(mutations.filter(path => path === "publish" || path === "plan")).toEqual([]);
});

test.skip("configuration can be retried explicitly without reloading or changing a draft", async ({ page }) => {
  await fixture(page, "completed", false, false, undefined, false, false, undefined, 1, true);
  await page.keyboard.press("Escape");
  await page.locator("#item-title input").fill("Preserved during configuration retry");
  await page.locator("#workspace-sources").click();
  await expect(page.locator("#source-extraction")).toBeHidden();
  await expect(page.locator("#publisher-config-retry")).toBeVisible();
  await page.locator("#publisher-config-retry").click();
  await expect(page.locator("#publisher-config-retry")).toBeHidden();
  await expect(page.locator("#source-extraction")).toBeVisible();
  await expect(page.locator("#studio-identity-status")).toBeHidden();
  await expect(page.locator("#source-type-guidance")).toContainText("temporary-upload consent");
  await expect(page.locator('#source-kind calcite-combobox-item[value="server"]')).toHaveAttribute("description", "Read-only access to approved storage");
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-title input")).toHaveValue("Preserved during configuration retry");
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-username input")).toBeFocused();
});

test.skip("S3 without an extraction worker explains runtime setup instead of opening unrelated settings", async ({ page }) => {
  await fixture(page);
  await page.keyboard.press("Escape");
  await page.locator("#workspace-sources").click();
  await page.locator("#source-kind").click();
  await page.locator('#source-kind calcite-combobox-item[value="s3"]').click();
  await expect(page.locator("#source-type-guidance")).toContainText("access key ID and secret");
  await expect(page.locator("#source-access-step")).toBeHidden();
  await page.locator("#source-location input").fill("s3://imagery-test/coastal/");
  await page.locator("#create-source").click();
  await expect(page.locator("#workspace-message")).toContainText("storage connection is not configured");
  await expect(page.locator("#workspace-message")).toBeInViewport();
  await expect(page.locator("#source-library")).toBeEmpty();
  await expect(page.locator("#studio-connections")).toBeHidden();
  await expect(page.locator("#source-storage-open")).toBeHidden();
});
test.skip("Import STAC Collection runs the review automatically and still waits for confirmation", async ({ page }) => {
  const mutations = await fixture(page);
  await signIn(page);
  await expect(page.locator("#publisher-account")).toContainText("fixture-user");
  if (await page.locator("#geoportal-connection").getAttribute("open") !== null) {
    await page.locator("#geoportal-connection").getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator("#geoportal-connection").getByRole("dialog")).not.toBeVisible();
  }
  await page.locator("#publish-open").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  await expect(page.locator("#publisher-plan")).toContainText("imagery items");
  await expect(page.locator("#publisher-publish").getByRole("button")).toBeDisabled();
  expect(mutations.filter(path => path === "plan")).toHaveLength(1);
  expect(mutations.filter(path => path === "publish")).toHaveLength(0);
});
test.skip("item rejection shows the created collection separately from zero accepted items", async ({ page }, info) => {
  const mutations = await fixture(page, "rejected");
  await review(page);
  await page.locator("#publisher-consent").click();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#publisher-status")).toContainText("Collection created. 0 of 2 accepted");
  await expect(page.locator("#publisher-status")).toContainText("Missing required field");
  await expect(page.locator("#publisher-status")).toContainText("POST /stac/collections/");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("collection-created-item-rejected.png") });
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
});
test.skip("stored items whose search shows Geoportal's index date are reported as a short success", async ({ page }) => {
  const mutations = await fixture(page, "unverified");
  await review(page);
  await page.locator("#publisher-consent").click();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#publisher-status")).toContainText("Imported 2 items into satellite-poc. Geoportal search shows its own index date");
  await page.getByRole("button", { name: "Import receipt and item results", exact: true }).click();
  await expect(page.locator("#publisher-results")).toContainText("stored and searchable; search differs: datetime");
  await expect(page.locator("#publisher-status")).toHaveAttribute("kind", "success");
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
});
test.skip("missing XML and HTML views never look like a verified import", async ({ page }) => {
  const mutations = await fixture(page, "xml-unverified");
  await review(page);
  await expect(page.locator("#publisher-plan")).toContainText("ISO 19139 XML");
  await page.locator("#publisher-consent").click();
  await page.locator("#publisher-publish").click();
  await expect(page.locator("#publisher-status")).toContainText("1 of 2 accepted, 0 verified");
  await page.getByRole("button", { name: "Import receipt and item results", exact: true }).click();
  await expect(page.locator("#publisher-results")).toContainText("XML unverified, HTML unverified");
  expect(mutations.filter(path => path === "publish")).toHaveLength(1);
});
test.skip("editing a reviewed batch invalidates publication consent without losing metadata", async ({ page }) => {
  const mutations = await fixture(page);
  await review(page);
  await page.locator("#publisher-consent").click();
  await page.locator("#item-title input").fill("Revised before publication");
  await expect(page.locator("#publisher-confirmation")).toBeHidden();
  await expect(page.locator("#publisher-status")).toContainText("Review the batch again");
  await expect(page.locator("#publisher-review").getByRole("button")).toBeDisabled();
  await page.locator("#ack").click();
  await page.locator("#publisher-review").click();
  await expect(page.locator("#publisher-confirmation")).toBeVisible();
  await expect(page.locator("#publisher-consent")).not.toHaveAttribute("checked", "");
  expect(mutations.filter(path => path === "publish")).toHaveLength(0);
});
test("rejected Geoportal sign-in clears the password but leaves the Studio session and draft intact", async ({ page }) => {
  const mutations = await fixture(page, "completed", true);
  await signIn(page);
  await expect(page.locator("#connection-status")).toContainText("rejected the sign-in");
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#studio-gate")).toBeHidden();
  await expect(page.locator("#batch-count")).toHaveText("2");
  await expect(page.locator("#item-title input")).toHaveValue("Real image 0");
  expect(mutations).toEqual(["login"]);
});

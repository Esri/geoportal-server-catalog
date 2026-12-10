import { openStudioSection, test, expect, studioAccount, type Page, type Route } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";

async function connectionFixture(page: Page, path = "/") {
  const targets = [
    { id: "alpha", label: "Alpha catalog", target: "https://alpha.example.test/geoportal", authentication: { method: "basic" } },
    { id: "beta", label: "Beta catalog", target: "https://beta.example.test/geoportal", authentication: { method: "basic" } }
  ];
  const state = { targets, users: new Map([["alpha", "alice"], ["beta", "bob"]]), calls: [] as string[],
    holdBeta: false, held: undefined as Route | undefined, failBeta: false };
  await page.route("**/api/geoportal/**", async route => {
    const request = route.request();
    const segments = new URL(request.url()).pathname.split("/");
    const action = segments.at(-1)!, id = segments.at(-2)!;
    state.calls.push(`${request.method()} ${id}/${action}`);
    if (action === "config") return route.fulfill({ json: { enabled: true, defaultTarget: "alpha", targets } });
    if (action === "session") {
      if (id === "beta" && state.holdBeta) { state.held = route; return; }
      if (id === "beta" && state.failBeta) return route.fulfill({ status: 503, json: { error: "Beta session could not be checked. Retry." } });
      const username = state.users.get(id);
      return route.fulfill({ json: username ? { signedIn: true, username, csrf: `csrf-${id}` } : { signedIn: false } });
    }
    if (action === "logout") {
      expect(request.headers()["x-studio-csrf"]).toBe(`csrf-${id}`);
      state.users.delete(id); return route.fulfill({ json: { signedOut: true } });
    }
    if (action === "destinations") {
      expect(request.headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
      expect(request.postDataJSON()).toEqual({ label: "Gamma catalog", target: "https://gamma.example.test/geoportal",
        confirm: true, authentication: { method: "basic" } });
      targets.push({ id: "gamma", label: "Gamma catalog", target: "https://gamma.example.test/geoportal", authentication: { method: "basic" } });
      return route.fulfill({ json: { targets, added: "gamma" } });
    }
    throw new Error(`Unexpected connection operation: ${id}/${action}`);
  });
  await page.goto(path);
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as alice");
  await page.locator("#source-name input").fill("Unfinished imagery source");
  return state;
}
async function select(page: Page, picker: string, id: string) {
  await page.locator(`#${picker}`).click();
  await page.locator(`#${picker} calcite-combobox-item[value="${id}"]`).click();
}

test("a proxy-mounted Studio keeps sign-in, connection setup and target checks on its own API path", async ({ page }) => {
  test.skip(!!process.env.STUDIO_TEST_URL, "Requires the isolated local application and synthetic identity.");
  const paths: string[] = [];
  page.on("request", req => { const path = new URL(req.url()).pathname; if (path.includes("/api/")) paths.push(path); });
  await page.route("**/studio/", async route => route.fulfill({ response: await page.request.get("/") }));
  await page.route("**/studio/api/studio/session", route => route.fulfill({ json: studioAccount,
    headers: { "Set-Cookie": "__Host-studio-arcgis=synthetic-session; Path=/; HttpOnly; Secure; SameSite=Strict" } }));
  await connectionFixture(page, "/studio/");
  await openStudioSection(page, "Connections");
  await page.locator("#connection-add").click();
  await page.locator("#destination-name input").fill("Gamma catalog");
  await page.locator("#destination-url input").fill("https://gamma.example.test/geoportal");
  await select(page, "destination-auth", "basic");
  await page.locator("#destination-consent").click();
  const saved = page.waitForRequest("**/studio/api/geoportal/setup/destinations");
  await page.locator("#destination-save").click();
  expect(await (await saved).headerValue("cookie")).toContain("__Host-studio-arcgis=synthetic-session");
  await expect(page.locator("#setup-message")).toContainText("Connection settings saved");
  await page.locator("#destination-test").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  expect(paths).toContain("/studio/api/geoportal/gamma/session");
  expect(paths.filter(path => !path.startsWith("/studio/api/"))).toEqual([]);
});

test("a lost Studio session during setup reopens Studio sign-in without retrying the mutation or losing the imagery draft", async ({ page }) => {
  test.skip(!!process.env.STUDIO_TEST_URL, "Exercise only the isolated local gateway.");
  await connectionFixture(page);
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#manual").click();
  await page.locator("#item-id input").fill("unfinished-scene");
  let submissions = 0;
  await page.route("**/api/geoportal/setup/destinations", async route => {
    submissions++;
    // The local backend has no synthetic browser session: exercise its real outer authorization gate.
    const response = await route.fetch({ postData: {} });
    expect(response.status()).toBe(401);
    expect(response.headers()["x-studio-sign-in"]).toBe("required");
    await route.fulfill({ response });
  });
  await openStudioSection(page, "Connections");
  await page.locator("#connection-add").click();
  await page.locator("#destination-name input").fill("Gamma catalog");
  await page.locator("#destination-url input").fill("https://gamma.example.test/geoportal");
  await select(page, "destination-auth", "basic");
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#studio-signin")).toBeVisible();
  await expect(page.locator("#studio-identity-message")).toContainText("imagery draft is unchanged");
  await expect(page.locator("#connection-settings").getByRole("dialog")).toBeHidden();
  await page.locator("#studio-check-setup").click();
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#item-id input")).toBeVisible();
  await expect(page.locator("#item-id input")).toHaveValue("unfinished-scene");
  expect(submissions).toBe(1);
});

test("connection hub switches verified accounts without signing either destination out", async ({ page }, info) => {
  const state = await connectionFixture(page);
  await openStudioSection(page, "Connections");
  await expect(page.locator("#sidebar-back")).toBeFocused();
  await expect(page.locator("#account-label")).toHaveText("Signed in as alice");
  await expect(page.locator("#destination-form")).toBeHidden();
  await page.locator("#connection-active").click();
  await expect(page.locator('#connection-active calcite-combobox-item[value="beta"]')).toBeInViewport();
  await page.screenshot({ path: info.outputPath("active-geoportal-picker.png"), animations: "disabled" });
  await page.locator("#connection-active").getByRole("combobox").press("Escape");
  await expect(page.locator("#connection-active").getByRole("combobox")).toBeFocused();
  await select(page, "connection-active", "beta");
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#account-label")).toHaveText("Signed in as bob");
  await expect(page.locator("#connection-active").getByRole("combobox")).toBeFocused();
  await page.locator("#account-menu").click();
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as bob");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-target").getByRole("combobox")).toBeEnabled();
  await select(page, "publisher-target", "alpha");
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as alice");
  await page.keyboard.press("Escape");
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished imagery source");
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  await openStudioSection(page, "Connections");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("connection-hub.png"), animations: "disabled" });
});

test("switching to a signed-out Geoportal shows sign-in and sign-out only revokes the active session", async ({ page }) => {
  const state = await connectionFixture(page);
  state.users.delete("beta");
  await openStudioSection(page, "Connections");
  await select(page, "connection-active", "beta");
  await expect(page.locator("#account-label")).toHaveText("Sign in to Geoportal");
  await page.locator("#account-menu").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-username input")).toBeFocused();
  await expect(page.locator("#publisher-account")).toHaveText("");
  await select(page, "publisher-target", "alpha");
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as alice");
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual(["POST alpha/logout"]);
});

test("delayed and failed session checks never impersonate the current Geoportal", async ({ page }) => {
  const state = await connectionFixture(page);
  state.holdBeta = true;
  await openStudioSection(page, "Connections");
  await select(page, "connection-active", "beta");
  await expect(page.locator("#connection-account-status")).toContainText("Checking");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-account")).toHaveText("");
  await expect.poll(() => !!state.held).toBe(true);
  await select(page, "connection-active", "alpha");
  await expect(page.locator("#account-label")).toHaveText("Signed in as alice");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/beta/session"));
  if (!state.held) throw new Error("Missing held session request");
  await state.held.fulfill({ json: { signedIn: true, username: "stale-bob", csrf: "stale-beta" } });
  await finished;
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as alice");
  state.holdBeta = false; state.failBeta = true;
  await select(page, "connection-active", "beta");
  await expect(page.locator("#connection-account-status")).toContainText("could not be checked");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#publisher-account")).toHaveText("");
  state.failBeta = false;
  await page.locator("#account-menu").click();
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as bob");
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  await page.locator("#publisher-signout").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual(["POST beta/logout"]);
});

test("adding a connection has a separate editor, retains drafts, and needs an explicit Use action", async ({ page }, info) => {
  const state = await connectionFixture(page);
  await openStudioSection(page, "Connections");
  await page.locator("#connection-add").click();
  await expect(page.locator("#connection-settings").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#destination-name input")).toBeFocused();
  await page.locator("#destination-name input").fill("Gamma catalog");
  await page.locator("#destination-url input").fill("https://gamma.example.test/geoportal");
  await select(page, "destination-auth", "basic");
  await page.locator("#connection-settings-back").click();
  await expect(page.locator("#sidebar-back")).toBeFocused();
  await expect(page.locator("#account-label")).toHaveText("Signed in as alice");
  await page.locator("#connection-add").click();
  await expect(page.locator("#destination-name input")).toHaveValue("Gamma catalog");
  await expect(page.locator("#destination-form h3").first()).toBeInViewport();
  await expect(page.locator("#destination-auth")).toHaveJSProperty("value", "basic");
  await expect(page.locator("#destination-consent")).toHaveJSProperty("checked", false);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("add-geoportal.png"), animations: "disabled" });
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-message")).toContainText("Connection settings saved");
  await expect(page.locator("#metadata-publisher")).toHaveText("Publishing as alice");
  await page.locator("#destination-test").click();
  await expect(page.locator("#connection-settings").getByRole("dialog")).toBeHidden();
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-destination")).toHaveText("https://gamma.example.test/geoportal");
  await expect(page.locator("#publisher-username input")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#source-name input")).toHaveValue("Unfinished imagery source");
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual(["POST setup/destinations"]);
});

test("members can switch connections but cannot open the connection editor", async ({ page }) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false } }));
  await connectionFixture(page);
  await openStudioSection(page, "Connections");
  await expect(page.locator("#connection-add")).toBeHidden();
  await expect(page.locator("#connection-edit")).toBeHidden();
  let requested = false;
  await page.route("**/api/geoportal/setup/request", route => {
    expect(route.request().postDataJSON()).toEqual({ label: "Imagery team", target: "https://team.example.test/geoportal" });
    requested = true; return route.fulfill({ status: 201, json: { pending: true } });
  });
  await page.getByRole("button", { name: "Request a Geoportal" }).click();
  await page.locator("#proposal-name input").fill("Imagery team");
  await page.locator("#proposal-url input").fill("https://team.example.test/geoportal");
  await page.locator("#proposal-send").click();
  await expect(page.locator("#connection-request-status")).toContainText("Sent for administrator review");
  expect(requested).toBe(true);
  await expect(page.locator("#connection-storage-open")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Administrator settings", exact: true })).toHaveCount(0);
  await select(page, "connection-active", "beta");
  await expect(page.locator("#publisher-account")).toHaveText("Signed in as bob");
});

test("saving active connection settings cancels a pending session check without leaving the hub stuck", async ({ page }) => {
  const state = await connectionFixture(page);
  state.holdBeta = true;
  await page.route("**/api/geoportal/setup/authentication", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    expect(route.request().postDataJSON()).toEqual({ id: "beta", label: "Beta catalog",
      authentication: { method: "basic" }, confirm: true });
    state.users.delete("beta");
    return route.fulfill({ json: { updated: "beta", targets: state.targets } });
  });
  await openStudioSection(page, "Connections");
  await select(page, "connection-active", "beta");
  await expect.poll(() => !!state.held).toBe(true);
  await page.locator("#connection-edit").click();
  await page.locator("#destination-consent").click();
  await page.locator("#destination-save").click();
  await expect(page.locator("#setup-message")).toContainText("Connection settings saved");
  await expect(page.locator("#account-label")).toHaveText("Sign in to Geoportal");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/beta/session"));
  if (!state.held) throw new Error("Missing held session request");
  await state.held.fulfill({ json: { signedIn: true, username: "stale-bob", csrf: "stale-beta" } });
  await finished;
  await expect(page.locator("#publisher-account")).toBeEmpty();
  state.holdBeta = false;
  await page.locator("#destination-test").click();
  await expect(page.locator("#publisher-login")).toBeVisible();
  await expect(page.locator("#publisher-username input")).toBeFocused();
});

test("an expired session cannot be restored by an older in-flight check", async ({ page }) => {
  const state = await connectionFixture(page);
  state.holdBeta = true;
  await openStudioSection(page, "Connections");
  await select(page, "connection-active", "beta");
  await expect.poll(() => !!state.held).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("studioGeoportalSessionExpired", { detail: "beta" })));
  await expect(page.locator("#account-label")).toHaveText("Sign in to Geoportal");
  const finished = page.waitForEvent("requestfinished", request => request.url().endsWith("/beta/session"));
  if (!state.held) throw new Error("Missing held session request");
  await state.held.fulfill({ json: { signedIn: true, username: "stale-bob", csrf: "stale-beta" } });
  await finished;
  await expect(page.locator("#publisher-account")).toBeEmpty();
  await expect(page.locator("#account-label")).toHaveText("Sign in to Geoportal");
  expect(state.calls.filter(call => call.startsWith("POST"))).toEqual([]);
});

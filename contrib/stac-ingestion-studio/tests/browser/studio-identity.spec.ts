import { test, expect, studioAccount, type Page } from "./fixtures.ts";
import { expectNoPanelOverflow } from "./layout.ts";
import type { StudioSession } from "../../src/studio-identity.ts";

test("centered sign-in card keeps the organization, primary action and errors together", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, signedIn: false } }));
  await page.route("**/api/studio/oauth-pending", route => route.fulfill({ json: { pending: false } }));
  await page.route("**/api/studio/oauth-start", route => route.fulfill({ status: 503, json: { error: "Sign-in is temporarily unavailable. Try again." } }));
  await page.goto("/");
  const card = page.locator(".signin-card");
  const signIn = page.locator("#studio-signin").getByRole("button");
  await expect(signIn).toBeEnabled();
  await expect(page.locator("#studio-gate-title")).toHaveText("Sign in to Studio");
  await expect(page.locator("#studio-header")).toBeHidden();
  await expect(page.getByRole("img", { name: "STAC logo", exact: true })).toBeVisible();
  await expect(page.locator("#studio-organization")).toHaveText(studioAccount.portalUrl);
  await expect(page.locator("#studio-setup-unlock")).toBeHidden();
  await expect(signIn).toBeInViewport();
  await expect.poll(async () => {
    const bounds = await card.boundingBox();
    const viewport = page.viewportSize()!;
    return bounds ? Math.max(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2),
      Math.abs(bounds.y + bounds.height / 2 - viewport.height / 2)) : Infinity;
  }).toBeLessThan(3);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("centered-signin.png"), animations: "disabled" });
  await page.keyboard.press("Tab");
  await expect(signIn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.locator("#studio-identity-status")).toContainText("temporarily unavailable");
  await expect(signIn).toBeEnabled();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-identity-status")).toBeInViewport();
  await page.screenshot({ path: info.outputPath("signin-retry.png"), animations: "disabled" });
  await page.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
  await expectNoPanelOverflow(page);
  await expect(signIn).toBeInViewport();
  expect(errors).toEqual([]);
});

async function setupVerificationFixture(page: Page, state: StudioSession) {
  const control = { failure: "", pending: false, cancelled: false, providerVisits: 0 };
  await page.context().route("https://organization.example.test/**", route => {
    control.providerVisits++;
    return route.fulfill({ contentType: "text/html", body: "<p>Synthetic ArcGIS verification</p>" });
  });
  await page.route("**/api/studio/setup-oauth-pending", route => route.fulfill({
    json: { pending: control.pending, requestId: "v".repeat(43) }
  }));
  await page.route("**/api/studio/setup-oauth-start", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe("setup-csrf");
    const input = route.request().postDataJSON();
    expect(Object.keys(input).sort()).toEqual(["clientId", "confirm", "portalUrl"]);
    state.setupCandidate = { portalUrl: input.portalUrl, clientId: input.clientId };
    state.setupVerification = undefined;
    return route.fulfill({ json: { requestId: "v".repeat(43),
      authorizeUrl: "https://organization.example.test/portal/sharing/rest/oauth2/authorize?fixture=setup" } });
  });
  await page.route("**/api/studio/setup-oauth-status", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe("setup-csrf");
    if (control.failure) return route.fulfill({ status: 403, json: { error: control.failure } });
    if (!control.pending && control.providerVisits) state.setupVerification = {
      username: "verified-installer", orgId: "verified-org", expiresAt: new Date(Date.now() + 600000).toISOString()
    };
    return route.fulfill({ json: state });
  });
  await page.route("**/api/studio/setup-oauth-cancel", route => {
    control.cancelled = true; control.pending = false; state.setupVerification = undefined;
    return route.fulfill({ json: state });
  });
  return control;
}

test("live Studio entry shows the official icon and real ArcGIS gate without provider mocks", async ({ page, request }, info) => {
  test.skip(!process.env.STUDIO_TEST_URL, "Requires an explicitly selected live Studio.");
  const failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("requestfailed", request => failures.push(new URL(request.url()).pathname));
  const response = await request.get("/api/studio/session");
  expect(response.status()).toBe(200);
  const session = await response.json();
  expect(session.signedIn).toBe(false);
  const entry = new URL(process.env.STUDIO_TEST_URL!);
  expect(session.callbackUrl).toBe(`${session.publicOrigin}/api/studio/oauth-callback`);
  await page.goto("/");
  await page.locator("calcite-shell").evaluate(async (shell: HTMLElementTagNameMap["calcite-shell"]) => {
    await shell.componentOnReady();
    await document.fonts.ready;
  });
  await expect(page.getByRole("img", { name: "STAC logo", exact: true })).toBeVisible();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator(".masthead #account-menu")).toHaveCount(0);
  await expect(page.locator("#studio-connections #account-menu")).toHaveCount(1);
  if (entry.origin !== session.publicOrigin) {
    await expect(page.locator("#studio-provider")).toContainText(`This page is on ${entry.origin}.`);
    await expect(page.locator("#studio-provider")).toContainText(session.publicOrigin);
    await expect(page.locator("#studio-setup-unlock")).toBeHidden();
    await expect(page.locator("#studio-signin")).toBeHidden();
  } else if (session.configured) await expect(page.locator("#studio-signin")).toBeVisible();
  else {
    await expect(page.locator("#studio-setup-unlock")).toBeVisible();
    await expect(page.locator("#studio-registration")).toBeHidden();
    await expect(page.locator("#studio-owner-username")).toHaveCount(0);
    await expect(page.locator("#studio-setup-verify")).toHaveText("Verify with ArcGIS");
    await expect(page.locator("#studio-registration-submit")).toHaveText("Finish setup");
    await expect(page.locator("#studio-geoportal-callback")).toHaveCount(0);
    await expect(page.locator("#studio-client-help")).toHaveCount(0);
    await expect(page.locator("#studio-setup-code input")).toHaveValue("");
    await expect(page.locator("#studio-setup-code input")).toHaveAttribute("type", "password");
    expect(session.setupReady).toBe(true);
    await expect(page.locator("#studio-setup-continue").getByRole("button")).toBeEnabled();
  }
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("live-arcgis-entry.png"), fullPage: true });
  expect(failures).toEqual([]);
});

test("the real application gateway rejects private APIs before Studio ArcGIS sign-in", async ({ request }) => {
  for (const path of ["/api/geoportal/config", "/api/geoportal/local/session", "/api/blob/config"]) {
    const response = await request.get(path);
    expect(response.status()).toBe(401);
    expect(await response.json()).toHaveProperty("error");
  }
  const setup = await request.get("/api/studio/session");
  expect(setup.status()).toBe(200);
  expect((await setup.json()).signedIn).toBe(false);
});

test("wrong browser origin shows both origins instead of collecting a setup code or starting sign-in", async ({ page, baseURL }) => {
  const current = new URL(baseURL!).origin;
  const expected = current.startsWith("http:") ? current.replace(/^http:/, "https:") : "https://other-studio.example.test";
  let configured = false;
  await page.route("**/api/studio/session", route => route.fulfill({ json: {
    configured, signedIn: false, publicOrigin: expected, setupReady: true
  } }));
  await page.goto("/");
  const provider = page.locator("#studio-provider");
  await expect(provider).toContainText(`This page is on ${current}.`);
  await expect(provider).toContainText(`HTTPS proxy at ${expected}.`);
  await expect(page.locator("#studio-setup-unlock")).toBeHidden();
  await expect(page.locator("#studio-registration")).toBeHidden();
  configured = true;
  await page.getByRole("button", { name: "Check status" }).click();
  await expect(page.locator("#studio-gate-title")).toHaveText("Sign in to Studio");
  await expect(page.locator("#studio-signin")).toBeHidden();
  await expect(provider).toBeInViewport();
  await expectNoPanelOverflow(page);
});

test("first setup verifies ArcGIS before saving and opens Studio without a typed operator", async ({ page }, info) => {
  const requests: string[] = [];
  page.on("request", request => { if (request.url().includes("/api/")) requests.push(new URL(request.url()).pathname); });
  const state: StudioSession = { ...studioAccount, configured: false, signedIn: false, setupReady: true, setupUnlocked: false,
    setupCsrf: "setup-csrf", setupExpiresAt: new Date(Date.now() + 900000).toISOString(), operatorSetupRequired: false };
  const provider = await setupVerificationFixture(page, state);
  await page.route("**/api/studio/session", route => route.fulfill({ json: state }));
  await page.route("**/api/studio/setup-unlock", route => {
    expect(route.request().postDataJSON()).toEqual({ code: "synthetic-deployment-code" });
    state.setupUnlocked = true;
    return route.fulfill({ json: state });
  });
  await page.route("**/api/studio/setup-complete", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe("setup-csrf");
    expect(route.request().postDataJSON()).toEqual({ portalUrl: "https://organization.example.test/portal",
      clientId: "new-studio-client", confirm: true });
    expect(state.setupVerification?.username).toBe("verified-installer");
    state.configured = true; state.setupUnlocked = false; state.signedIn = true; state.username = "verified-installer";
    return route.fulfill({ status: 201, json: state });
  });
  await page.goto("/");
  await expect(page.locator("#studio-setup-unlock")).toBeVisible();
  await expect(page.locator("#studio-registration")).toBeHidden();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-setup-code input")).toBeVisible();
  await page.locator("calcite-shell").evaluate(async (shell: HTMLElementTagNameMap["calcite-shell"]) => {
    await shell.componentOnReady();
    await document.fonts.ready;
  });
  await page.screenshot({ path: info.outputPath("installation-code.png"), fullPage: true });
  await page.locator("#studio-setup-code input").fill("synthetic-deployment-code");
  await page.locator("#studio-setup-continue").click();
  await expect(page.locator("#studio-registration")).toBeVisible();
  await expect(page.locator("#studio-setup-code input")).toHaveValue("");
  await expect(page.locator("#studio-portal input")).toBeFocused();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-registration input[type=password]")).toHaveCount(0);
  await page.locator("#studio-portal input").fill("https://organization.example.test/portal");
  await expect(page.locator("#studio-register-link")).toHaveAttribute("href", "https://organization.example.test/portal/home/content.html");
  await expect(page.locator("#studio-callback input")).toHaveValue(studioAccount.callbackUrl);
  await expect(page.locator("#studio-geoportal-callback")).toHaveCount(0);
  await expect(page.locator("#studio-registration")).not.toContainText("public OAuth client ID");
  await expect(page.locator("#studio-client-help")).toHaveCount(0);
  await expect(page.locator("#studio-client")).not.toHaveAttribute("aria-describedby", "studio-client-help");
  await expect(page.locator("#studio-registration")).not.toContainText("approval");
  await expect(page.locator("#studio-registration-submit")).toHaveText("Finish setup");
  for (const help of await page.locator("#studio-registration > p").allTextContents())
    expect(help.trim().split(/\s+/).length).toBeLessThanOrEqual(20);
  await page.locator("#studio-client input").fill("new-studio-client");
  await expect(page.locator("#studio-owner-username")).toHaveCount(0);
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  await page.locator("#studio-registration-consent").click();
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  await page.locator("#studio-setup-verify").click();
  await expect(page.locator("#studio-setup-verified")).toContainText("verified-installer");
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeFocused();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await page.reload();
  await expect(page.locator("#studio-client input")).toHaveValue("new-studio-client");
  await expect(page.locator("#studio-setup-verified")).toContainText("verified-installer");
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  await page.locator("#studio-registration-consent").click();
  await page.screenshot({ path: info.outputPath("installation-arcgis-settings.png"), fullPage: true });
  await page.locator("#studio-registration-submit").click();
  await expect(page.locator("#studio-request-id")).toHaveCount(0);
  await expect(page.locator("#studio-registration")).toBeHidden();
  await expect(page.locator("#studio-workspace")).toBeVisible();
  await expect(page.locator("#sources-heading")).toBeFocused();
  expect(provider.providerVisits).toBe(1);
  expect(requests).not.toContain("/api/studio/request-setup");
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("synthetic-deployment-code");
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("arcgis-first-setup.png"), fullPage: true });
});
test("setup rejects invalid codes, restores its grant, and preserves fields after expiry or a save failure", async ({ page }, info) => {
  let failSave = true;
  const state: StudioSession = { ...studioAccount, configured: false, signedIn: false, setupReady: true,
    setupUnlocked: false, setupCsrf: "setup-csrf" };
  await setupVerificationFixture(page, state);
  await page.route("**/api/studio/session", route => route.fulfill({ json: state }));
  await page.route("**/api/studio/setup-unlock", route => {
    if (route.request().postDataJSON().code !== "synthetic-code")
      return route.fulfill({ status: 403, json: { error: "The setup code is invalid or expired." } });
    state.setupUnlocked = true; state.setupVerification = undefined;
    return route.fulfill({ json: state });
  });
  await page.route("**/api/studio/setup-complete", route => route.fulfill({
    status: failSave ? 503 : 401, json: { error: failSave ? "Setup storage is unavailable." : "Unlock installation setup with its current deployment code." }
  }));
  await page.route("**/api/studio/setup-lock", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe("setup-csrf");
    state.setupUnlocked = false;
    return route.fulfill({ json: state });
  });
  await page.goto("/");
  await page.locator("#studio-setup-code input").fill("incorrect-code");
  await page.locator("#studio-setup-continue").click();
  await expect(page.locator("#studio-identity-status")).toContainText("invalid or expired");
  await expect(page.locator("#studio-code-help")).toHaveJSProperty("expanded", true);
  await expect(page.locator("#studio-code-help")).toContainText("running installation, not an old installation or backup");
  await expect(page.locator("#studio-code-help .setup-command")).toHaveText([
    "node scripts/studio-identity.mjs setup", "node /app/scripts/studio-identity.mjs setup"
  ]);
  await expect(page.locator("#studio-code-help")).toContainText("rotate-setup-code");
  await expect(page.locator("#studio-setup-code input")).toHaveValue("");
  await expect(page.locator("#studio-registration")).toBeHidden();
  await page.locator("#studio-setup-code input").fill("synthetic-code");
  await page.locator("#studio-setup-continue").click();
  await expect(page.locator("#studio-registration")).toBeVisible();
  await page.reload();
  await expect(page.locator("#studio-registration")).toBeVisible();
  await page.locator("#studio-portal input").fill(studioAccount.portalUrl);
  await page.locator("#studio-client input").fill("retained-client");
  await page.locator("#studio-registration-consent").click();
  await page.locator("#studio-setup-verify").click();
  await expect(page.locator("#studio-setup-verified")).toBeVisible();
  await page.locator("#studio-registration-submit").click();
  await expect(page.locator("#studio-identity-status")).toContainText("storage is unavailable");
  await expect(page.locator("#studio-registration")).toBeVisible();
  await expect(page.locator("#studio-client input")).toHaveValue("retained-client");
  failSave = false; state.setupUnlocked = false;
  await page.locator("#studio-registration-submit").click();
  await expect(page.locator("#studio-setup-unlock")).toBeVisible();
  await expect(page.locator("#studio-setup-code input")).toBeFocused();
  await page.locator("#studio-setup-code input").fill("synthetic-code");
  await page.locator("#studio-setup-continue").click();
  await expect(page.locator("#studio-client input")).toHaveValue("retained-client");
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  await page.locator("#studio-lock-setup").click();
  await expect(page.locator("#studio-setup-code input")).toBeFocused();
  await expect(page.locator("#studio-registration")).toBeHidden();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("installation-locked.png"), fullPage: true });
});
test("setup verification failures, edits and cancellation preserve settings and never unlock workflows", async ({ page }, info) => {
  const state: StudioSession = { ...studioAccount, configured: false, signedIn: false, setupReady: true,
    setupUnlocked: true, setupCsrf: "setup-csrf" };
  const control = await setupVerificationFixture(page, state);
  await page.route("**/api/studio/session", route => route.fulfill({ json: state }));
  await page.goto("/");
  await page.locator("#studio-portal input").fill(studioAccount.portalUrl);
  await page.locator("#studio-client input").fill("fixture-client");
  await page.locator("#studio-registration-consent").click();
  control.failure = "ArcGIS must verify an active account and organization ID before setup can finish.";
  await page.locator("#studio-setup-verify").click();
  await expect(page.locator("#studio-identity-status")).toContainText("active account and organization ID");
  await expect(page.locator("#studio-client input")).toBeEnabled();
  await expect(page.locator("#studio-client input")).toHaveValue("fixture-client");
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  control.failure = "";
  await page.locator("#studio-setup-verify").click();
  await expect(page.locator("#studio-setup-verified")).toBeVisible();
  await page.locator("#studio-client input").fill("changed-client");
  await expect(page.locator("#studio-setup-verified")).toBeHidden();
  await expect(page.locator("#studio-registration-submit").getByRole("button")).toBeDisabled();
  await page.locator("#studio-registration-consent").click();
  control.pending = true;
  await page.locator("#studio-setup-verify").click();
  await expect(page.locator("#studio-cancel")).toBeVisible();
  await page.reload();
  await expect(page.locator("#studio-client input")).toHaveValue("changed-client");
  await expect(page.locator("#studio-cancel")).toBeVisible();
  await page.locator("#studio-cancel").click();
  await expect(page.locator("#studio-cancel")).toBeHidden();
  expect(control.cancelled).toBe(true);
  await expect(page.locator("#studio-client input")).toBeEnabled();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("editable-verified-setup.png"), fullPage: true });
});
test("ArcGIS sign-in unlocks Studio and local sign-out/re-sign-in preserves the in-tab imagery draft", async ({ page }, info) => {
  let signedIn = false, claims = 0;
  await page.context().route("https://organization.example.test/**", route => route.fulfill({ contentType: "text/html", body: "<p>Synthetic ArcGIS provider</p>" }));
  await page.route("**/api/studio/**", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "session") return route.fulfill({ json: { ...studioAccount, signedIn } });
    if (action === "oauth-pending") return route.fulfill({ json: { pending: false } });
    if (action === "oauth-start") return route.fulfill({ json: { requestId: "r".repeat(43),
      authorizeUrl: "https://organization.example.test/portal/sharing/rest/oauth2/authorize?fixture=true" } });
    if (action === "oauth-status") {
      claims++; signedIn = true; return route.fulfill({ json: studioAccount });
    }
    if (action === "logout") {
      expect(route.request().headers()["x-studio-csrf"]).toBe("studio-csrf");
      signedIn = false; return route.fulfill({ json: { ...studioAccount, signedIn: false, csrf: undefined } });
    }
    throw new Error(`Unexpected fixture identity action: ${action}`);
  });
  await page.goto("/");
  await expect(page.locator("#studio-signin")).toBeVisible();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await page.locator("#studio-signin").click();
  await expect(page.locator("#studio-workspace")).toBeVisible();
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-title input").fill("Preserved ArcGIS workspace");
  await page.locator("#studio-signout").click();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-identity-status")).toContainText("not your ArcGIS organization");
  await page.locator("#studio-signin").click();
  await expect(page.locator("#studio-workspace")).toBeVisible();
  await expect(page.locator("#item-title input")).toHaveValue("Preserved ArcGIS workspace");
  expect(claims).toBe(2);
  await expectNoPanelOverflow(page);
  await page.screenshot({ path: info.outputPath("arcgis-signed-in-studio.png") });
});
test("pending ArcGIS sign-in resumes after reload without another popup and can be cancelled", async ({ page }) => {
  let cancelled = false;
  await page.route("**/api/studio/**", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "session") return route.fulfill({ json: { ...studioAccount, signedIn: false } });
    if (action === "oauth-pending") return route.fulfill({ json: { pending: true, requestId: "p".repeat(43) } });
    if (action === "oauth-status") return route.fulfill({ json: { pending: true } });
    if (action === "oauth-cancel") { cancelled = true; return route.fulfill({ json: { cancelled: true } }); }
    throw new Error(`Unexpected identity action: ${action}`);
  });
  await page.goto("/");
  await expect(page.locator("#studio-cancel")).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);
  await page.locator("#studio-cancel").click();
  await expect(page.locator("#studio-cancel")).toBeHidden();
  expect(cancelled).toBe(true);
  await expect(page.locator("#studio-signin").getByRole("button")).toBeEnabled();
  await expect(page.locator("#studio-workspace")).toBeHidden();
});

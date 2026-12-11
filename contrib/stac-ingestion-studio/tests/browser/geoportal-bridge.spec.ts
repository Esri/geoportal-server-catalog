import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

const origin = "https://geoportal-bridge.test";
const prefix = "/geoportal/studio-assets/";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQiJoGAAGWAQl3aPEZAAAAAElFTkSuQmCC", "base64");
const fixture = `
window.bridgeSignedIn = true;
window.bridgeLoggedOut = false;
function FixtureUser() {}
FixtureUser.prototype.whenAppStarted = function() { return Promise.resolve(); };
FixtureUser.prototype.isSignedIn = function() { return window.bridgeSignedIn; };
FixtureUser.prototype.signOut = function() { window.bridgeLoggedOut = true; };
window.AppContext = { appUser: new FixtureUser(),
  geoportal: { arcgisOAuth: { portalUrl: "https://portal.test/portal" } } };
window.define = function(dependencies, factory) {
  window.bridge = factory(FixtureUser, {
    findCredential: function() { return { token: "synthetic-portal-token" }; }
  }, { subscribe: function() {} }, { SignedIn: "signed-in" },
  { uri: "${origin}/geoportal/custom/studio-assets.js" });
};
URL.createObjectURL = function() { throw new Error("Whole-file Blob buffering is prohibited"); };
`;

test("Geoportal bridge restores private previews and downloads originals without a Studio page", async ({ page, context }) => {
  const methods: string[] = [];
  await context.route(origin + "/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === prefix + "session") {
      methods.push(route.request().method());
      if (route.request().method() === "POST")
        expect(route.request().headers().authorization).toBe("Bearer synthetic-portal-token");
      await route.fulfill({ json: { expiresIn: 300 } });
    } else if (url.pathname.endsWith("preview.png")) {
      await route.fulfill({ contentType: "image/png", body: png });
    } else if (url.pathname.endsWith("scene.tif")) {
      await route.fulfill({ contentType: "application/octet-stream", body: "original-data",
        headers: { "Content-Disposition": 'attachment; filename="scene.tif"' } });
    } else {
      await route.fulfill({ contentType: "text/html", body:
        `<h1>Geoportal fixture</h1><img alt="Private preview" src="${prefix}imagery/signed/preview.png">
        <a href="${prefix}imagery/signed/scene.tif?download=1">Download original</a>
        <a target="_blank" href="${prefix}imagery/signed/preview.png">Open preview</a>` });
    }
  });
  await page.goto(origin + "/geoportal/");
  await page.clock.install();
  await page.addScriptTag({ content: fixture });
  await page.addScriptTag({ content: await readFile("integrations/geoportal/studio-assets.js", "utf8") });
  await page.evaluate("window.AppContext.appUser.whenAppStarted()");
  await expect(page.getByAltText("Private preview")).toHaveJSProperty("naturalWidth", 1);
  await page.clock.fastForward(286000);
  await expect.poll(() => methods.length).toBe(2);
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download original" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("scene.tif");
  expect(await download.failure()).toBeNull();
  expect(page.url()).toBe(origin + "/geoportal/");
  const opening = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open preview" }).click();
  const popup = await opening;
  await expect(popup).toHaveURL(origin + prefix + "imagery/signed/preview.png");
  await expect(popup.locator("img")).toHaveJSProperty("naturalWidth", 1);
  await popup.close();
  await page.evaluate("window.AppContext.appUser.signOut()");
  expect(await page.evaluate("window.bridgeLoggedOut")).toBe(true);
  await expect(page.getByAltText("Private preview")).not.toHaveAttribute("src");
  expect(methods).toEqual(["POST", "POST", "POST", "POST", "DELETE"]);
});

test("Geoportal bridge reports missing sign-in without opening Studio or attempting asset access", async ({ page }) => {
  let assetReads = 0;
  await page.route(origin + "/**", route => {
    if (route.request().url().includes("studio-assets")) assetReads++;
    return route.fulfill({ contentType: "text/html",
      body: `<a href="${prefix}imagery/signed/scene.tif?download=1">Download original</a>` });
  });
  await page.goto(origin + "/geoportal/");
  await page.addScriptTag({ content: fixture + "\nwindow.bridgeSignedIn = false;" });
  await page.addScriptTag({ content: await readFile("integrations/geoportal/studio-assets.js", "utf8") });
  const dialog = page.waitForEvent("dialog");
  const clicking = page.getByRole("link", { name: "Download original" }).click({ noWaitAfter: true });
  const message = await dialog;
  expect(message.message()).toContain("Sign in through Geoportal");
  await message.accept();
  await clicking;
  expect(assetReads).toBe(0);
  expect(page.url()).toBe(origin + "/geoportal/");
});

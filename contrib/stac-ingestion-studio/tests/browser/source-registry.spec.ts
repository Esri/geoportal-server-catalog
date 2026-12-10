import { test, expect, studioAccount } from "./fixtures.ts";
import { manualDraft } from "../../src/domain.ts";

test("account sources load in a fresh browser, migrate automatically, and preserve local drafts through refresh and deletion", async ({ page }) => {
  const local = { id: "local-s3", name: "Desktop source", kind: "s3", location: "s3://imagery-test/desktop/",
    assetBase: "https://example.test/desktop/", inventory: [] };
  const device = { id: "device", name: "Device files", kind: "device", location: "Selected files", assetBase: "", inventory: [] };
  const remote = { id: "phone-source", name: "Account source", kind: "s3", location: "s3://imagery-test/phone/",
    assetBase: "https://example.test/phone/" };
  let registrations = [remote];
  await page.route("**/api/sources/registry", route => {
    expect(route.request().headers()["x-studio-csrf"]).toBe(studioAccount.csrf);
    const input = route.request().postDataJSON();
    if (input.operation === "upsert") {
      expect(input.source).not.toHaveProperty("inventory");
      expect(input.source).not.toHaveProperty("credential");
      registrations.push(input.source);
    } else if (input.operation === "delete") registrations = registrations.filter(source => source.id !== input.id);
    return route.fulfill({ json: { sources: registrations } });
  });

  await page.addInitScript(({ local, device, draft }) => {
    if (!sessionStorage.getItem("registry-seeded")) localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: [local, device], drafts: [draft], collection: "test", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
    sessionStorage.setItem("registry-seeded", "yes");
  }, { local, device, draft: manualDraft() });
  await page.goto("/");
  await expect(page.locator("#source-library")).toContainText("Account source");
  await expect(page.locator("#source-library")).toContainText("Desktop source");
  await expect(page.locator("#source-registry-status")).toContainText("2 sources saved to your account");
  await expect(page.locator("#source-registry-import")).toHaveCount(0);
  expect(registrations).toHaveLength(2);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1")!));
  expect(saved.sources.find((source: { id: string }) => source.id === local.id).registeredId).toBe(local.id);
  expect(saved.drafts).toHaveLength(1);
  registrations = [remote];
  await page.locator("#source-registry-refresh").click();
  await expect(page.locator("#source-library")).not.toContainText("Desktop source");
  await expect(page.locator("#source-library")).toContainText("Device files");
  await page.reload();
  await expect(page.locator("#source-registry-status")).toContainText("1 source saved to your account");
  await expect(page.locator("#source-library")).not.toContainText("Desktop source");
  expect(registrations).toHaveLength(1);
  await page.locator("#workspace-stac").click();
  await expect(page.locator("#batch-count")).toHaveText("1");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator("#source-library")).toContainText("Account source");
  await expect(page.locator("#source-library")).not.toContainText("Device files");
  await page.locator("#source-library").getByRole("button", { name: "Delete source" }).click();
  await page.locator("#delete-source-confirm").click();
  await expect(page.locator("#sources-empty")).toBeVisible();
  expect(registrations).toHaveLength(0);
});

test("automatic registration retains partial progress and retries without recreating a remotely deleted source", async ({ page }) => {
  const locals = ["first", "second"].map(id => ({
    id, name: id, kind: "s3", location: `s3://imagery-test/${id}/`, assetBase: "", inventory: []
  }));
  let registrations: typeof locals = [];
  let failSecond = true;
  const upserts: string[] = [];
  await page.route("**/api/sources/registry", route => {
    const input = route.request().postDataJSON();
    if (input.operation === "upsert") {
      upserts.push(input.source.id);
      if (input.source.id === "second" && failSecond)
        return route.fulfill({ status: 503, json: { error: "Synthetic account storage unavailable." } });
      registrations.push(input.source);
    }
    return route.fulfill({ json: { sources: registrations } });
  });
  await page.addInitScript(locals => {
    if (sessionStorage.getItem("partial-registry-seeded")) return;
    localStorage.setItem("stac-studio.workspace.v1", JSON.stringify({
      version: 1, sources: locals, drafts: [], collection: "test", catalog: "https://geoportal.example.test/geoportal/stac"
    }));
    sessionStorage.setItem("partial-registry-seeded", "yes");
  }, locals);
  await page.goto("/");
  await expect(page.locator("#source-registry-status")).toContainText("could not be loaded or saved");
  await expect(page.locator("#workspace-message")).toContainText("Synthetic account storage unavailable");
  await expect(page.locator("#source-library")).toContainText("second");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("stac-studio.workspace.v1")!));
  expect(saved.sources[0].registeredId).toBe("first");
  expect(saved.sources[1].registeredId).toBeUndefined();
  registrations = [];
  failSecond = false;
  await page.reload();
  await expect(page.locator("#source-registry-status")).toContainText("1 source saved to your account");
  await expect(page.locator("#source-library")).not.toContainText("first");
  await expect(page.locator("#source-library")).toContainText("second");
  expect(upserts).toEqual(["first", "second", "second"]);
});

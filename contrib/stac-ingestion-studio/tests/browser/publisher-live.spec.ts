import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { expandBlock, expectNoPanelOverflow } from "./layout.ts";

test.skip("live publisher shows the configured destination without signing in or publishing", async ({ page }, info) => {
  test.skip(!process.env.STUDIO_TEST_URL, "Requires the explicitly selected deployed Studio.");
  const mutations: string[] = [], failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("requestfailed", request => failures.push(request.url()));
  page.on("request", request => {
    if (request.url().includes("/api/geoportal/") && request.method() !== "GET") mutations.push(request.url());
  });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T10:36:29Z");
  await page.locator("#ack").click();
  await page.locator("#publish-open").click();
  const response = await page.request.get("/api/geoportal/config");
  expect(response.ok()).toBe(true);
  const config = await response.json() as { defaultTarget: string; targets: {
    id: string; label: string; target: string; authentication?: { method: string }
  }[] };
  const defaultDestination = config.targets.find(entry => entry.id === config.defaultTarget);
  expect(defaultDestination).toBeDefined();
  await expect(page.locator("#catalog input")).toHaveValue(defaultDestination!.target + "/stac");
  const catalog = await page.locator("#catalog input").inputValue();
  await expect(page.locator("#publisher-destination")).toHaveText(catalog.replace(/\/stac\/?$/, ""));
  await expect(page.locator("#publisher-password input")).toHaveValue("");
  if (!defaultDestination!.authentication || defaultDestination!.authentication.method === "basic") {
    await expect(page.locator("#publisher-username input")).toBeFocused();
    await expect(page.locator("#publisher-signin")).toBeVisible();
  } else {
    await expect(page.locator("#publisher-login")).toBeHidden();
  }
  const picker = page.locator("#publisher-target");
  await picker.click();
  for (const destination of config.targets)
    await expect(picker.locator(`calcite-combobox-item[value="${destination.id}"]`)).toBeVisible();
  await page.screenshot({ path: info.outputPath("live-destination-picker.png") });
  const alternate = config.targets.find(entry => entry.id !== config.defaultTarget);
  if (alternate) {
    await picker.locator(`calcite-combobox-item[value="${alternate.id}"]`).click();
    await expect(page.locator("#catalog input")).toHaveValue(alternate.target + "/stac");
    await expect(page.locator("#publisher-destination")).toHaveText(alternate.target);
    await expect(page.locator("#publisher-password input")).toHaveValue("");
    if (alternate.authentication?.method === "unsupported") {
      await expect(page.locator("#publisher-login")).toBeHidden();
      await expect(page.locator("#publisher-browser-signin")).toBeHidden();
      await expect(page.locator("#publisher-auth-help")).toContainText("Sign-in setup is required");
    } else if (alternate.authentication?.method.endsWith("-oauth")) {
      await expect(page.locator("#publisher-login")).toBeHidden();
      await expect(page.locator("#publisher-browser-signin")).toBeVisible();
    }
  }
  await expectNoPanelOverflow(page);
  expect(mutations).toEqual([]);
  expect(failures).toEqual([]);
});

test.skip("live portable downloads have no portal links and work with the import URL cleared", async ({ page }, info) => {
  test.skip(!process.env.STUDIO_TEST_URL, "Requires the explicitly selected deployed Studio.");
  const mutations: string[] = [], failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("requestfailed", request => failures.push(request.url()));
  page.on("request", request => { if (request.method() !== "GET") mutations.push(request.url()); });
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-list calcite-button").nth(1).click();
  await page.locator("#datetime input").fill("2024-06-10T10:36:29Z");
  await expect(page.locator("#catalog input")).toBeHidden();
  await page.locator("#ack").click();
  await expandBlock(page, "more-downloads");
  await page.locator("#download-collection").evaluate(element => element.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: info.outputPath("live-portable-export.png") });
  await page.locator("#publish-open").click();
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expandBlock(page, "publisher-details");
  await page.locator("#catalog input").fill("");
  await expect(page.locator("#publisher-login")).toBeHidden();
  await expect(page.locator("#ack").getByRole("checkbox")).toBeChecked();
  const pendingCollection = page.waitForEvent("download");
  await page.locator("#download-collection").click();
  const collectionFile = await pendingCollection;
  const collection = JSON.parse(await readFile((await collectionFile.path())!, "utf8"));
  expect(collection.links).toEqual([]);
  expect(collection.id).toBe("satellite-poc");
  const pendingItems = page.waitForEvent("download");
  await page.locator("#download").click();
  const itemsFile = await pendingItems;
  const items = JSON.parse(await readFile((await itemsFile.path())!, "utf8"));
  expect(items.features).toHaveLength(2);
  for (const item of items.features)
    expect(item.links).toEqual([{ rel: "collection", href: "./" + collectionFile.suggestedFilename(), type: "application/json" }]);
  await expectNoPanelOverflow(page);
  expect(mutations).toEqual([]);
  expect(failures).toEqual([]);
});

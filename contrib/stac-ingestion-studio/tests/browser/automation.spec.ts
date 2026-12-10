import { test, expect } from "./fixtures.ts";
import { expandBlock, expectNoPanelOverflow } from "./layout.ts";

test("automatic source consent, activity and pause remain usable on phone and survive reload", async ({ page }, info) => {
  let enabled = false, failPause = true;
  const writes: unknown[] = [];
  await page.route("**/api/geoportal/**", async route => {
    const request = route.request(), operation = new URL(request.url()).pathname.split("/").at(-1);
    if (operation === "config") return route.fulfill({ json: { enabled: true, automationEnabled: true,
      targets: [{ id: "local", label: "Local fixture", target: "https://geoportal.example.test/addon-test" }], defaultTarget: "local" } });
    if (operation === "session") return route.fulfill({ json: { signedIn: true, username: "tester", csrf: "fixture" } });
    if (operation === "job") {
      expect(request.method()).toBe("GET");
      expect(new URL(request.url()).searchParams.get("id")).toBe("receipt-fixture");
      return route.fulfill({ json: { state: "verified" } });
    }
    if (operation !== "automation") throw new Error(`Unexpected operation ${operation}`);
    if (request.method() === "POST") {
      expect(request.headers()["x-studio-csrf"]).toBe("fixture");
      const body = request.postDataJSON();
      expect(body.id).toBe("sentinel-pilot");
      if (body.enabled) expect(body.confirm).toBe(true);
      if (!body.enabled && failPause) {
        failPause = false;
        return route.fulfill({ status: 503, json: { error: "Pause could not be saved. Source remains enabled." } });
      }
      enabled = body.enabled; writes.push(body);
    }
    return route.fulfill({ json: { workflows: [{ id: "sentinel-pilot", label: "Sentinel-2 pilot",
      source: "stac", mode: "stac", collectionId: "sentinel-pilot", intervalMinutes: 15,
      enabled, running: false, credentialReady: true, lastScan: 1793635200000, nextRun: 1793636100000,
      error: null, policy: "New records only; no automatic deletion. Generated previews become public.",
      diagnostics: [], lastReceipt: "receipt-fixture", counts: [{ state: "published", count: failPause ? 5 : 6 }],
      attention: [{ key: "revised-scene", state: "review", message: "Previously submitted source changed.", receipt: null }]
    }] } });
  });
  await page.goto("/");
  const block = page.locator("#automatic-sources");
  await expect(block).toBeVisible();
  await expandBlock(page, "automatic-sources");
  await expect(page.getByRole("button", { name: "Enable automatic updates", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Enable automatic updates", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Enable automatic updates?", exact: true });
  await expect(dialog).toBeVisible();
  const enable = page.locator("#automatic-enable").getByRole("button");
  await expect(enable).toBeDisabled();
  expect(writes).toHaveLength(0);
  await page.locator("#automatic-consent").click();
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(dialog).toBeHidden();
  await expect(block).toContainText("Enabled");
  await expect(block).toContainText("5 published");
  await page.reload();
  await expandBlock(page, "automatic-sources");
  await expect(page.getByRole("button", { name: "Pause automatic updates" })).toBeVisible();
  await page.getByRole("button", { name: "Pause automatic updates" }).click();
  await expect(block).toContainText("6 published");
  await expect(page.locator("#automatic-source-status")).toHaveText("Pause could not be saved. Source remains enabled.");
  await expect(block).toContainText("Enabled");
  await page.getByRole("button", { name: "Pause automatic updates" }).click();
  await expect(block).toContainText("Paused");
  expect(writes).toHaveLength(2);
  await page.getByRole("button", { name: "View latest import result" }).click();
  await expect(block).toContainText("Import ")
  await expectNoPanelOverflow(page);
  await block.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("automatic-sources.png"), animations: "disabled" });
});

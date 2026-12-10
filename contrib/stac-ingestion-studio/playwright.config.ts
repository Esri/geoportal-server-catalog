import { defineConfig, devices } from "@playwright/test";
const port = Number(process.env.STUDIO_TEST_PORT || 5183);
const deployedUrl = process.env.STUDIO_TEST_URL;
export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  use: { baseURL: deployedUrl || `http://127.0.0.1:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } } },
    { name: "phone", use: { ...devices["iPhone 13"], defaultBrowserType: "chromium" } }
  ],
  webServer: deployedUrl ? undefined : {
    command: "node tests/browser-server.mjs", port, reuseExistingServer: false, timeout: 20000,
    env: { PORT: String(port), STUDIO_DIST: process.env.STUDIO_DIST || ".validation-dist", STUDIO_GEOPORTAL_CONFIG: "tests/fixtures/geoportal.json" }
  }
});

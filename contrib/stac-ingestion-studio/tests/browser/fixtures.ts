import { test as base, expect, type Page } from "@playwright/test";
export { expect } from "@playwright/test";
export type { Page, Route } from "@playwright/test";

export async function openStudioSection(page: Page, name: "Connections" | "Settings" | "Log") {
  await page.getByRole("button", { name: "Studio menu", exact: true }).click();
  await page.getByRole("navigation", { name: "Studio tools" }).getByRole("button", { name: new RegExp(`^${name}(?:,|$)`) }).click();
}

export async function openGeoportalAccount(page: Page) {
  await openStudioSection(page, "Connections");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
  await page.locator("#account-menu").click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).toBeVisible();
}

export const studioAccount = {
  configured: true, signedIn: true, username: "studio-owner", isOwner: true, csrf: "studio-csrf",
  portalUrl: "https://organization.example.test/portal", clientId: "studio-client",
  callbackUrl: "https://studio.example.test/api/studio/oauth-callback",
  geoportalCallbackUrl: "https://studio.example.test/api/geoportal/oauth-callback",
  apiExplorerUrl: "/api-explorer.html"
};
export const test = base.extend<{ studioIdentityFixture: void }>({
  studioIdentityFixture: [async ({ page }, use) => {
    if (!process.env.STUDIO_TEST_URL) {
      await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
        enabled: true, defaultTarget: "local", automationEnabled: false,
        sourceExtraction: { enabled: false }, targets: [
          { id: "local", label: "Local Geoportal", target: "https://geoportal.example.test/geoportal", authentication: { method: "basic" } },
          { id: "azure", label: "Azure Geoportal", target: "https://azure.example.test/geoportal", authentication: { method: "basic" } }
        ]
      } }));
      await page.route("**/api/geoportal/*/session", route => route.fulfill({ json: { signedIn: false } }));
      await page.route("**/api/blob/config", route => route.fulfill({ json: { enabled: false } }));
      await page.route("**/api/jobs/poll", route => route.fulfill({ json: { jobs: [] } }));
      await page.route("**/api/sources/connections", route => route.fulfill({ json: { connections: [] } }));
      let registrations: { id: string; kind: string; location: string }[] = [];
      await page.route("**/api/sources/registry", route => {
        const input = route.request().postDataJSON();
        if (input.operation === "upsert") {
          registrations = registrations.filter(source => source.id !== input.source.id);
          registrations.push(input.source);
        } else if (input.operation === "delete") registrations = registrations.filter(source => source.id !== input.id);
        return route.fulfill({ json: { sources: registrations } });
      });
      await page.route("**/api/studio/**", route => {
      if (new URL(route.request().url()).pathname === "/api/studio/session")
        return route.fulfill({ json: studioAccount });
      throw new Error(`Unexpected Studio identity fixture request: ${new URL(route.request().url()).pathname}`);
      });
    }
    await use();
  }, { auto: true }]
});

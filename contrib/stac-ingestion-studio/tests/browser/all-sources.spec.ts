import { openStudioSection, test, expect, studioAccount, type Page } from "./fixtures.ts";
import { expectNoPanelOverflow, expandBlock } from "./layout.ts";

const operator = { ...studioAccount, role: "operator" };
const administrator = { ...studioAccount, username: "delegate", isOwner: false, isAdmin: true, role: "administrator" };
const publisher = { ...studioAccount, username: "member", isOwner: false, role: "publisher" };
type Entry = { name: string; kind: string; location: string; owner: string | null; mine: boolean; addedAt?: string; updatedAt?: string };
const entries: Entry[] = [
  { name: "Aerial imagery", kind: "s3", location: "s3://aerial-imagery/2026/", owner: "delegate", mine: false,
    addedAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-05T12:00:00.000Z" },
  { name: "Drone survey", kind: "azure", location: "https://account.blob.core.windows.net/drone", owner: "studio-owner", mine: true,
    addedAt: "2026-12-02T12:00:00.000Z", updatedAt: "2026-12-02T12:00:00.000Z" },
  { name: "Old catalog", kind: "stac", location: "https://stac.example.test/catalog.json", owner: null, mine: false }
];

async function fixture(page: Page, account: object, reply: unknown = { sources: entries, unreadable: 0 }) {
  const state = { requests: [] as { body: unknown; csrf: string | undefined }[], reply, status: 200 };
  await page.route("**/api/studio/session", route => route.fulfill({ json: account }));
  await page.route("**/api/sources/registry", route => {
    const body = route.request().postDataJSON();
    if (body.operation !== "list-all") return route.fallback();
    state.requests.push({ body, csrf: route.request().headers()["x-studio-csrf"] });
    return route.fulfill({ status: state.status, json: state.reply });
  });
  await page.goto("/");
  return state;
}
async function openConnections(page: Page) {
  await openStudioSection(page, "Connections");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
}
const block = (page: Page) => page.locator("#connection-sources");
const status = (page: Page) => page.locator("#all-sources-status");
const rows = (page: Page) => page.locator("#all-sources-list li");

test("administrators see who owns every saved source, loaded only when the block is opened", async ({ page }, info) => {
  const state = await fixture(page, operator);
  await openConnections(page);
  await expect(block(page)).toBeVisible();
  await expect(block(page)).toHaveAttribute("heading", "All sources");
  expect(state.requests).toEqual([]);
  await expandBlock(page, "connection-sources");
  await expect(status(page)).toHaveText("3 sources saved across Studio accounts.");
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).nth(0)).toContainText("Aerial imagery");
  await expect(rows(page).nth(0)).toContainText("s3://aerial-imagery/2026/");
  await expect(rows(page).nth(0)).toContainText("Amazon S3 · Owner: delegate · Updated");
  await expect(rows(page).nth(0)).toContainText("2026");
  await expect(rows(page).nth(1)).toContainText("Azure Blob Storage · Owner: you");
  await expect(rows(page).nth(2)).toContainText("STAC catalog · Owner: not recorded yet");
  await expect(rows(page).nth(2)).not.toContainText("Updated");
  expect(state.requests).toEqual([{ body: { operation: "list-all" }, csrf: studioAccount.csrf }]);
  await block(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("all-sources.png"), animations: "disabled" });
  await page.locator("#studio-connections").getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await openConnections(page);
  expect(state.requests).toHaveLength(1);
  state.reply = { sources: entries.slice(0, 1), unreadable: 0 };
  await page.locator("#all-sources-refresh").click();
  await expect(status(page)).toHaveText("1 source saved across Studio accounts.");
  await expect(rows(page)).toHaveCount(1);
  expect(state.requests).toHaveLength(2);
});

test("lists Studio could not read are reported instead of silently hiding other accounts", async ({ page }) => {
  const state = await fixture(page, administrator, { sources: [], unreadable: 1 });
  await openConnections(page);
  await expandBlock(page, "connection-sources");
  await expect(status(page)).toHaveText("No Studio account has saved a source yet. 1 account list was unreadable and is not shown.");
  await expect(rows(page)).toHaveCount(0);
  state.reply = { sources: entries.slice(0, 1), unreadable: 2 };
  await page.locator("#all-sources-refresh").click();
  await expect(status(page)).toHaveText("1 source saved across Studio accounts. 2 account lists were unreadable and are not shown.");
});

test("publishers never see the all-sources block and Studio is never asked for it", async ({ page }) => {
  const state = await fixture(page, publisher);
  await openConnections(page);
  await expect(block(page)).toBeHidden();
  await expect(block(page)).toHaveJSProperty("hidden", true);
  expect(state.requests).toEqual([]);
});

test("a refusal or an invalid list is shown without listing anything", async ({ page }) => {
  const state = await fixture(page, operator, { error: "Only Studio administrators can see every account's registered sources." });
  state.status = 403;
  await openConnections(page);
  await expandBlock(page, "connection-sources");
  await expect(status(page)).toHaveText("Only Studio administrators can see every account's registered sources.");
  await expect(rows(page)).toHaveCount(0);
  state.status = 200;
  state.reply = { sources: [{ ...entries[0], id: "must-not-be-sent" }], unreadable: 0 };
  await page.locator("#all-sources-refresh").click();
  await expect(status(page)).toHaveText("Studio returned an invalid source list.");
  await expect(rows(page)).toHaveCount(0);
  state.reply = { sources: entries, unreadable: 0 };
  await page.locator("#all-sources-refresh").click();
  await expect(status(page)).toHaveText("3 sources saved across Studio accounts.");
  await expect(rows(page)).toHaveCount(3);
});

test("signing out hides the list and forgets it", async ({ page }) => {
  await page.route("**/api/studio/logout", route => route.fulfill({ json: { ...studioAccount, signedIn: false, isOwner: false, csrf: undefined } }));
  const state = await fixture(page, operator);
  await openConnections(page);
  await expandBlock(page, "connection-sources");
  await expect(rows(page)).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await page.locator("#studio-signout").click();
  await expect(page.getByRole("heading", { name: "Sign in to Studio", exact: true })).toBeVisible();
  await expect(block(page)).toHaveJSProperty("hidden", true);
  await expect(block(page)).toHaveJSProperty("expanded", false);
  await expect(rows(page)).toHaveCount(0);
  await expect(status(page)).toHaveText("");
  expect(state.requests).toHaveLength(1);
});

test("each connection says who saved it and that everyone can use it", async ({ page }) => {
  const basic = { method: "basic" };
  const targets = [
    { id: "deployed", label: "Deployed catalog", target: "https://deployed.example.test/geoportal", authentication: basic, configured: true },
    { id: "saved-1", label: "Team catalog", target: "https://team.example.test/geoportal", authentication: basic,
      addedBy: "delegate", addedAt: "2026-12-10T12:00:00.000Z" },
    { id: "saved-2", label: "Older catalog", target: "https://older.example.test/geoportal", authentication: basic }
  ];
  await page.route("**/api/geoportal/config", route => route.fulfill({ json: {
    enabled: true, defaultTarget: "deployed", automationEnabled: false, sourceExtraction: { enabled: false }, targets } }));
  await page.goto("/");
  await openConnections(page);
  const owner = page.locator("#connection-account-owner");
  const shared = "Shared with everyone who can sign in to Studio.";
  await expect(owner).toHaveText(`Set up in this Studio deployment's configuration. ${shared}`);
  for (const [id, text] of [["saved-1", /^Added by delegate on .*2026\. Shared with everyone who can sign in to Studio\.$/],
    ["saved-2", new RegExp(`^Added before Studio recorded who adds connections\\. ${shared.replace(/\./g, "\\.")}$`)]] as const) {
    await page.locator("#connection-active").click();
    await page.locator(`#connection-active calcite-combobox-item[value="${id}"]`).click();
    await expect(owner).toHaveText(text);
  }
});

test("the all-sources block stays inside the dialog on a phone with long names and locations", async ({ page }, info) => {
  const long = "x".repeat(180);
  await fixture(page, operator, { sources: [
    { name: `Quarterly national imagery ${long}`, kind: "server", location: `/mnt/imagery/${long}`, owner: `a.very.long.username.${long}`, mine: false,
      addedAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-05T12:00:00.000Z" },
    { name: "Second", kind: "s3", location: `s3://bucket/${long}`, owner: "short", mine: false }], unreadable: 0 });
  await openConnections(page);
  await expandBlock(page, "connection-sources");
  await expect(rows(page)).toHaveCount(2);
  await page.locator("#all-sources-refresh").scrollIntoViewIfNeeded();
  await expectNoPanelOverflow(page);
  const clipped = await page.evaluate(() => ["all-sources-list", "all-sources-refresh", "all-sources-status"]
    .filter(id => {
      const box = document.getElementById(id)!.getBoundingClientRect();
      return box.width === 0 || box.left < 0 || box.right > window.innerWidth;
    }));
  expect(clipped).toEqual([]);
  const wide = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("#all-sources-list li")]
    .filter(row => row.scrollWidth > row.clientWidth + 1).length);
  expect(wide).toBe(0);
  await page.screenshot({ path: info.outputPath("all-sources-small.png"), animations: "disabled" });
});

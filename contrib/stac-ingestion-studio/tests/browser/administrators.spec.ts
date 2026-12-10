import { openStudioSection, test, expect, studioAccount, type Page } from "./fixtures.ts";
import { expectNoPanelOverflow, expandBlock } from "./layout.ts";

const group = (letter: string) => letter.repeat(32);
const groups = [{ id: group("a"), title: "Imagery admins" }, { id: group("b"), title: "GIS team" }];
type Saved = { usernames: string[]; group: { id: string; title: string } | null };

async function ownerFixture(page: Page, initial: Saved = { usernames: ["delegate"], group: null }) {
  const state = { saved: initial, gets: 0, posts: [] as Record<string, unknown>[], csrf: [] as (string | undefined)[],
    fail: undefined as { status: number; error: string } | undefined };
  await page.route("**/api/studio/administrators", async route => {
    const request = route.request();
    if (request.method() === "GET") {
      state.gets++;
      return route.fulfill({ json: { ...state.saved, limit: 100, groups } });
    }
    state.posts.push(request.postDataJSON());
    state.csrf.push(request.headers()["x-studio-csrf"]);
    if (state.fail) return route.fulfill({ status: state.fail.status, json: { error: state.fail.error } });
    const body = request.postDataJSON() as { usernames: string[]; groupId: string | null };
    state.saved = { usernames: body.usernames, group: groups.find(entry => entry.id === body.groupId) || null };
    return route.fulfill({ json: state.saved });
  });
  await page.goto("/");
  return state;
}
async function openConnections(page: Page) {
  await openStudioSection(page, "Connections");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
}
const block = (page: Page) => page.locator("#connection-administrators");
const status = (page: Page) => page.locator("#administrators-status");
const save = (page: Page) => page.locator("#administrators-save");
const people = (page: Page) => page.locator("#administrators-usernames textarea");
const consent = (page: Page) => page.locator("#administrators-consent");
async function chooseGroup(page: Page, id: string) {
  await page.locator("#administrators-group").click();
  await page.locator(`#administrators-group calcite-combobox-item[value="${id}"]`).click();
}
async function expectSaveEnabled(page: Page, enabled: boolean) {
  await expect(save(page)).toHaveJSProperty("disabled", !enabled);
}

test("the operator sees who may add connections and loads the list only when asked", async ({ page }, info) => {
  const state = await ownerFixture(page);
  await openConnections(page);
  await expect(block(page)).toBeVisible();
  await expect(block(page)).toContainText("Administrators");
  expect(state.gets).toBe(0);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText("Besides you, 1 person can add and edit connections.");
  expect(state.gets).toBe(1);
  await expect(people(page)).toHaveValue("delegate");
  await expect(page.locator("#administrators-group")).toHaveJSProperty("value", "none");
  await expectSaveEnabled(page, false);
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectNoPanelOverflow(page);
  await page.locator("#administrators-save").scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("administrators.png"), animations: "disabled" });
  await page.locator("#studio-connections").getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await openConnections(page);
  expect(state.gets).toBe(1);
});

test("naming people needs consent, saves once with the Studio CSRF token and is logged", async ({ page }) => {
  const state = await ownerFixture(page);
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toContainText("1 person");
  await people(page).fill("delegate, Second.Person;\nthird  delegate");
  await expectSaveEnabled(page, false);
  await consent(page).click();
  await expectSaveEnabled(page, true);
  await people(page).fill("delegate, Second.Person, third");
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectSaveEnabled(page, false);
  await consent(page).click();
  await save(page).click();
  await expect(status(page)).toHaveText("Besides you, 3 people can add and edit connections.");
  expect(state.posts).toEqual([{ usernames: ["delegate", "Second.Person", "third"], groupId: null, confirm: true }]);
  expect(state.csrf).toEqual([studioAccount.csrf]);
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectSaveEnabled(page, false);
  await expect(people(page)).toHaveValue("delegate\nSecond.Person\nthird");
  await page.keyboard.press("Escape");
  await openStudioSection(page, "Log");
  await expect(page.locator("#activity-log-list li").first()).toContainText("Administrators");
  await expect(page.locator("#activity-log-list li").first()).toContainText("Besides you, 3 people can add and edit connections.");
  await expect(page.locator("#activity-log-list li").first()).toHaveAttribute("data-level", "success");
});

test("a group is chosen from the operator's groups, warns who it empowers and can be removed again", async ({ page }) => {
  const state = await ownerFixture(page, { usernames: [], group: null });
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText("Only you can add and edit connections.");
  await expect(block(page)).toContainText("Everyone in this group becomes an administrator.");
  await page.locator("#administrators-group").click();
  await expect(page.locator("#administrators-group calcite-combobox-item")).toHaveCount(3);
  await expect(page.locator('#administrators-group calcite-combobox-item[value="none"]')).toHaveJSProperty("heading", "No group");
  await page.locator(`#administrators-group calcite-combobox-item[value="${group("a")}"]`).click();
  await expectSaveEnabled(page, false);
  await consent(page).click();
  await expectSaveEnabled(page, true);
  await save(page).click();
  await expect(status(page)).toHaveText('Besides you, the group "Imagery admins" can add and edit connections.');
  expect(state.posts).toEqual([{ usernames: [], groupId: group("a"), confirm: true }]);
  await expectSaveEnabled(page, false);

  await chooseGroup(page, "none");
  await expectSaveEnabled(page, true);
  await save(page).click();
  await expect(status(page)).toHaveText("Only you can add and edit connections.");
  expect(state.posts.at(-1)).toEqual({ usernames: [], groupId: null, confirm: false });
});

test("removing everyone needs no confirmation and refusals are shown and logged without losing the form", async ({ page }) => {
  const state = await ownerFixture(page, { usernames: ["delegate", "other"], group: groups[1] });
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText('Besides you, 2 people and the group "GIS team" can add and edit connections.');
  await people(page).fill("");
  await chooseGroup(page, "none");
  await expectSaveEnabled(page, true);
  state.fail = { status: 403, error: "Only the Studio operator can change administrators." };
  await save(page).click();
  await expect(status(page)).toHaveText("Only the Studio operator can change administrators.");
  await expectSaveEnabled(page, true);
  state.fail = undefined;
  await save(page).click();
  await expect(status(page)).toHaveText("Only you can add and edit connections.");
  expect(state.posts).toEqual([
    { usernames: [], groupId: null, confirm: false }, { usernames: [], groupId: null, confirm: false }]);
  await page.keyboard.press("Escape");
  await openStudioSection(page, "Log");
  await expect(page.locator('#activity-log-list li[data-level="error"]')).toContainText("Only the Studio operator can change administrators.");
});

test("a saved group the operator has since left stays visible and unchanged", async ({ page }) => {
  const state = await ownerFixture(page, { usernames: [], group: { id: group("c"), title: "Former team" } });
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText('Besides you, the group "Former team" can add and edit connections.');
  await page.locator("#administrators-group").click();
  await expect(page.locator(`#administrators-group calcite-combobox-item[value="${group("c")}"]`)).toHaveJSProperty("heading", "Former team (saved)");
  await expect(page.locator(`#administrators-group calcite-combobox-item[value="${group("c")}"]`)).toHaveJSProperty("selected", true);
  await expectSaveEnabled(page, false);
  expect(state.posts).toEqual([]);
});

test("an invalid settings response is refused instead of being shown as the current list", async ({ page }) => {
  await page.route("**/api/studio/administrators", route => route.fulfill({ json: { usernames: [7], group: null, groups: [] } }));
  await page.goto("/");
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText("Studio returned invalid administrator settings.");
  await expectSaveEnabled(page, false);
  await expect(page.locator("#administrators-usernames")).toHaveJSProperty("disabled", true);
});

test("a failed load can be retried by collapsing and reopening the block", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/studio/administrators", route => ++attempts === 1
    ? route.fulfill({ status: 500, json: { error: "Administrator settings could not be read." } })
    : route.fulfill({ json: { usernames: [], group: null, limit: 100, groups } }));
  await page.goto("/");
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toHaveText("Administrator settings could not be read.");
  await block(page).getByRole("button", { name: "Administrators", exact: true }).click();
  await block(page).getByRole("button", { name: "Administrators", exact: true }).click();
  await expect(status(page)).toHaveText("Only you can add and edit connections.");
  expect(attempts).toBe(2);
});

test("a delegated administrator manages connections but not the administrator list", async ({ page }) => {
  let asked = false;
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "delegate", isOwner: false, isAdmin: true } }));
  await page.route("**/api/studio/administrators", route => { asked = true; return route.fulfill({ status: 403, json: { error: "no" } }); });
  await page.goto("/");
  await openConnections(page);
  await expect(page.locator("#connection-add")).toBeVisible();
  await expect(page.locator("#connection-edit")).toBeVisible();
  await expect(page.locator("#connection-requests")).toBeVisible();
  await expect(page.locator("#connection-proposal")).toBeHidden();
  await expect(block(page)).toBeHidden();
  expect(asked).toBe(false);
});

test("a delegated administrator can open the add connection form", async ({ page }) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "delegate", isOwner: false, isAdmin: true } }));
  await page.goto("/");
  await openConnections(page);
  await page.locator("#connection-add").click();
  await expect(page.locator("#connection-settings").getByRole("dialog")).toBeVisible();
  await expect(page.locator("#destination-form")).toBeVisible();
  await expect(page.locator("#destination-permission")).toBeHidden();
});

test("an ordinary member can only propose a connection and never sees administrator controls", async ({ page }) => {
  let asked = false;
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "member", isOwner: false } }));
  await page.route("**/api/studio/administrators", route => { asked = true; return route.fulfill({ status: 403, json: { error: "no" } }); });
  await page.goto("/");
  await openConnections(page);
  await expect(page.locator("#connection-add")).toBeHidden();
  await expect(page.locator("#connection-proposal")).toBeVisible();
  await expect(page.locator("#destination-permission")).toContainText("Studio administrators");
  await expect(block(page)).toBeHidden();
  expect(asked).toBe(false);
});

test("signing out hides the administrator controls", async ({ page }) => {
  await page.route("**/api/studio/logout", route => route.fulfill({ json: { ...studioAccount, signedIn: false, isOwner: false, csrf: undefined } }));
  const state = await ownerFixture(page);
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(people(page)).toHaveValue("delegate");
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await page.locator("#studio-signout").click();
  await expect(page.getByRole("heading", { name: "Sign in to Studio", exact: true })).toBeVisible();
  await expect(block(page)).toHaveJSProperty("hidden", true);
  await expect(block(page)).toHaveJSProperty("expanded", false);
  await expect(people(page)).toHaveValue("");
  await expect(status(page)).toHaveText("");
  expect(state.gets).toBe(1);
});

test("administrator settings stay inside the dialog on a phone", async ({ page }, info) => {
  await ownerFixture(page, { usernames: ["a.very.long.arcgis.username.for.layout", "second.person"], group: groups[0] });
  await openConnections(page);
  await expandBlock(page, "connection-administrators");
  await expect(status(page)).toContainText("Besides you, 2 people and the group");
  await save(page).scrollIntoViewIfNeeded();
  await expectNoPanelOverflow(page);
  const clipped = await page.evaluate(() => ["administrators-group", "administrators-usernames", "administrators-save", "administrators-status"]
    .filter(id => {
      const box = document.getElementById(id)!.getBoundingClientRect();
      return box.width === 0 || box.left < 0 || box.right > window.innerWidth;
    }));
  expect(clipped).toEqual([]);
  await page.screenshot({ path: info.outputPath("administrators-small.png"), animations: "disabled" });
});

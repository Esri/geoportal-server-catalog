import { openStudioSection, test, expect, studioAccount, type Page } from "./fixtures.ts";
import { expectNoPanelOverflow, expandBlock } from "./layout.ts";

const group = (letter: string) => letter.repeat(32);
const groups = [{ id: group("a"), title: "Imagery publishers" }, { id: group("b"), title: "GIS team" }];
type Saved = { group: { id: string; title: string } | null };
const noGroup = "No publisher group is chosen, so only you and the administrators can sign in to Studio.";
const operator = { ...studioAccount, role: "operator" };

async function operatorFixture(page: Page, initial: Saved = { group: null }) {
  const state = { saved: initial, gets: 0, posts: [] as Record<string, unknown>[], csrf: [] as (string | undefined)[],
    fail: undefined as { status: number; error: string } | undefined };
  await page.route("**/api/studio/session", route => route.fulfill({ json: operator }));
  await page.route("**/api/studio/publishers", route => {
    const request = route.request();
    if (request.method() === "GET") {
      state.gets++;
      return route.fulfill({ json: { ...state.saved, groups } });
    }
    state.posts.push(request.postDataJSON());
    state.csrf.push(request.headers()["x-studio-csrf"]);
    if (state.fail) return route.fulfill({ status: state.fail.status, json: { error: state.fail.error } });
    const body = request.postDataJSON() as { groupId: string | null };
    state.saved = { group: groups.find(entry => entry.id === body.groupId) || null };
    return route.fulfill({ json: state.saved });
  });
  await page.goto("/");
  return state;
}
async function openConnections(page: Page) {
  await openStudioSection(page, "Connections");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeVisible();
}
const block = (page: Page) => page.locator("#connection-publishers");
const status = (page: Page) => page.locator("#publishers-status");
const save = (page: Page) => page.locator("#publishers-save");
const consent = (page: Page) => page.locator("#publishers-consent");
async function chooseGroup(page: Page, id: string) {
  await page.locator("#publishers-group").click();
  await page.locator(`#publishers-group calcite-combobox-item[value="${id}"]`).click();
}
async function expectSaveEnabled(page: Page, enabled: boolean) {
  await expect(save(page)).toHaveJSProperty("disabled", !enabled);
}

test("the operator sees who may sign in and loads the group list only when asked", async ({ page }, info) => {
  const state = await operatorFixture(page);
  await expect(page.locator("#studio-signout")).toHaveAttribute("title", "Signed in to ArcGIS as studio-owner (operator)");
  await openConnections(page);
  await expect(block(page)).toBeVisible();
  await expect(block(page)).toContainText("Publishers");
  expect(state.gets).toBe(0);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText(noGroup);
  expect(state.gets).toBe(1);
  await expect(page.locator("#publishers-group")).toHaveJSProperty("value", "none");
  await expectSaveEnabled(page, false);
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectNoPanelOverflow(page);
  await save(page).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("publishers.png"), animations: "disabled" });
  await page.locator("#studio-connections").getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await openConnections(page);
  expect(state.gets).toBe(1);
});

test("choosing a group needs consent, saves once with the Studio CSRF token and is logged", async ({ page }) => {
  const state = await operatorFixture(page);
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText(noGroup);
  await page.locator("#publishers-group").click();
  await expect(page.locator("#publishers-group calcite-combobox-item")).toHaveCount(3);
  await expect(page.locator('#publishers-group calcite-combobox-item[value="none"]')).toHaveJSProperty("heading", "No group");
  await page.locator(`#publishers-group calcite-combobox-item[value="${group("a")}"]`).click();
  await expectSaveEnabled(page, false);
  await consent(page).click();
  await expectSaveEnabled(page, true);
  await chooseGroup(page, group("b"));
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectSaveEnabled(page, false);
  await chooseGroup(page, group("a"));
  await consent(page).click();
  await save(page).click();
  await expect(status(page)).toHaveText('Members of the group "Imagery publishers", the administrators and you can sign in to Studio.');
  expect(state.posts).toEqual([{ groupId: group("a"), confirm: true }]);
  expect(state.csrf).toEqual([studioAccount.csrf]);
  await expect(consent(page)).toHaveJSProperty("checked", false);
  await expectSaveEnabled(page, false);
  await page.keyboard.press("Escape");
  await openStudioSection(page, "Log");
  const entry = page.locator("#activity-log-list li").first();
  await expect(entry).toContainText("Publishers");
  await expect(entry).toContainText('Members of the group "Imagery publishers"');
  await expect(entry).toHaveAttribute("data-level", "success");
});

test("removing the group needs no confirmation and returns Studio to operators and administrators", async ({ page }) => {
  const state = await operatorFixture(page, { group: groups[0] });
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText('Members of the group "Imagery publishers", the administrators and you can sign in to Studio.');
  await expect(page.locator("#publishers-group")).toHaveJSProperty("value", group("a"));
  await expectSaveEnabled(page, false);
  await chooseGroup(page, "none");
  await expectSaveEnabled(page, true);
  await save(page).click();
  await expect(status(page)).toHaveText(noGroup);
  expect(state.posts).toEqual([{ groupId: null, confirm: false }]);
});

test("refusals are shown and logged without losing the choice", async ({ page }) => {
  const state = await operatorFixture(page);
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText(noGroup);
  await chooseGroup(page, group("b"));
  await consent(page).click();
  state.fail = { status: 403, error: "Choose a group you currently belong to, so you keep control of who can sign in." };
  await save(page).click();
  await expect(status(page)).toHaveText("Choose a group you currently belong to, so you keep control of who can sign in.");
  await expectSaveEnabled(page, true);
  state.fail = undefined;
  await save(page).click();
  await expect(status(page)).toHaveText('Members of the group "GIS team", the administrators and you can sign in to Studio.');
  expect(state.posts).toEqual([{ groupId: group("b"), confirm: true }, { groupId: group("b"), confirm: true }]);
  await page.keyboard.press("Escape");
  await openStudioSection(page, "Log");
  await expect(page.locator('#activity-log-list li[data-level="error"]')).toContainText("Choose a group you currently belong to");
});

test("a saved group the operator has since left stays visible and unchanged", async ({ page }) => {
  const state = await operatorFixture(page, { group: { id: group("c"), title: "Former team" } });
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText('Members of the group "Former team", the administrators and you can sign in to Studio.');
  await page.locator("#publishers-group").click();
  const saved = page.locator(`#publishers-group calcite-combobox-item[value="${group("c")}"]`);
  await expect(saved).toHaveJSProperty("heading", "Former team (saved)");
  await expect(saved).toHaveJSProperty("selected", true);
  await expectSaveEnabled(page, false);
  expect(state.posts).toEqual([]);
});

test("an invalid settings response is refused instead of being shown as the current group", async ({ page }) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: operator }));
  await page.route("**/api/studio/publishers", route => route.fulfill({ json: { group: { id: "short", title: "Bad" }, groups: [] } }));
  await page.goto("/");
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toHaveText("Studio returned an invalid publisher group.");
  await expectSaveEnabled(page, false);
  await expect(page.locator("#publishers-group")).toHaveJSProperty("disabled", true);
});

test("administrators and publishers never see the publisher controls", async ({ page }) => {
  let asked = false;
  await page.route("**/api/studio/publishers", route => { asked = true; return route.fulfill({ status: 403, json: { error: "no" } }); });
  for (const account of [
    { ...studioAccount, username: "delegate", isOwner: false, isAdmin: true, role: "administrator" },
    { ...studioAccount, username: "member", isOwner: false, role: "publisher" }]) {
    await page.route("**/api/studio/session", route => route.fulfill({ json: account }));
    await page.goto("/");
    await expect(page.locator("#studio-signout")).toHaveAttribute("title", `Signed in to ArcGIS as ${account.username} (${account.role})`);
    await openConnections(page);
    await expect(block(page)).toBeHidden();
    await page.keyboard.press("Escape");
  }
  expect(asked).toBe(false);
});

test("signing out hides the publisher controls", async ({ page }) => {
  await page.route("**/api/studio/logout", route => route.fulfill({ json: { ...studioAccount, signedIn: false, isOwner: false, csrf: undefined } }));
  const state = await operatorFixture(page, { group: groups[1] });
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toContainText("GIS team");
  await page.keyboard.press("Escape");
  await expect(page.locator("#studio-connections").getByRole("dialog")).toBeHidden();
  await page.locator("#studio-signout").click();
  await expect(page.getByRole("heading", { name: "Sign in to Studio", exact: true })).toBeVisible();
  await expect(block(page)).toHaveJSProperty("hidden", true);
  await expect(block(page)).toHaveJSProperty("expanded", false);
  await expect(status(page)).toHaveText("");
  expect(state.gets).toBe(1);
});

test("a member removed from the publisher group is told why and keeps the in-tab draft", async ({ page }) => {
  const reason = "Studio is limited to members of its publisher group, and member is not one. Ask the Studio operator (studio-owner) to add this account to the group.";
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, username: "member", isOwner: false, role: "publisher" } }));
  await page.route("**/api/workspace/draft", route => route.fulfill({ status: 401, headers: { "X-Studio-Sign-In": "required" }, json: { error: reason } }));
  await page.goto("/");
  await page.locator("#workspace-stac").click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await page.locator("#item-title input").fill("Kept after removal");
  await page.locator("#workspace-sources").click();
  await page.getByRole("button", { name: "Account workspace backup" }).click();
  await page.locator("#account-draft-save").click();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-identity-status")).toContainText(reason);
  await expect(page.locator("#studio-identity-status")).toContainText("Your in-tab imagery draft is unchanged.");
  await expect(page.locator("#studio-signin").getByRole("button")).toBeFocused();
  await expect(page.locator("#item-title input")).toHaveValue("Kept after removal");
});

test("an ordinary expired sign-in keeps the standard wording", async ({ page }) => {
  await page.route("**/api/workspace/draft", route => route.fulfill({ status: 401, headers: { "X-Studio-Sign-In": "required" }, json: { error: "Sign in to Studio with ArcGIS." } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Account workspace backup" }).click();
  await page.locator("#account-draft-save").click();
  await expect(page.locator("#studio-workspace")).toBeHidden();
  await expect(page.locator("#studio-identity-status")).toContainText("Your Studio sign-in is no longer active.");
  await expect(page.locator("#studio-identity-status")).not.toContainText("publisher group");
});

test("publisher group settings stay inside the dialog on a phone", async ({ page }, info) => {
  await operatorFixture(page, { group: { id: group("d"), title: "A very long publisher group title for the layout check" } });
  await openConnections(page);
  await expandBlock(page, "connection-publishers");
  await expect(status(page)).toContainText("A very long publisher group title");
  await save(page).scrollIntoViewIfNeeded();
  await expectNoPanelOverflow(page);
  const clipped = await page.evaluate(() => ["publishers-group", "publishers-save", "publishers-status"]
    .filter(id => {
      const box = document.getElementById(id)!.getBoundingClientRect();
      return box.width === 0 || box.left < 0 || box.right > window.innerWidth;
    }));
  expect(clipped).toEqual([]);
  await page.screenshot({ path: info.outputPath("publishers-small.png"), animations: "disabled" });
});

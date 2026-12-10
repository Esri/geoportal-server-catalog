import { openStudioSection, test, expect, studioAccount } from "./fixtures.ts";
import { createHash } from "node:crypto";
import { expectReadableText } from "./layout.ts";

test("collection items aligns with the metadata editor and stacks naturally on phones", async ({ page }, info) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "Workflows" }).getByRole("button", { name: "Review & publish", exact: true }).click();
  await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
  await page.locator("#load-sample").click();
  await expect(page.locator("#item-list .item-button")).toHaveCount(2);
  const checkLayout = async () => {
    await expect.poll(() => page.locator(".review-grid").evaluate((grid, phone) => {
      const items = grid.querySelector(".batch-panel")!.getBoundingClientRect();
      const editor = grid.querySelector(".editor")!.getBoundingClientRect();
      return phone
        ? editor.top >= items.bottom && Math.abs(items.left - editor.left) < 1 && Math.abs(items.width - editor.width) < 1
        : Math.abs(items.top - editor.top) < 1 && Math.abs(items.bottom - editor.bottom) < 1;
    }, info.project.name === "phone")).toBe(true);
  };
  await checkLayout();
  await page.getByRole("button", { name: "Description, rights and discovery", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Description", exact: true })).toBeVisible();
  await checkLayout();
});

test("dark mode primary and outline actions meet text contrast requirements", async ({ page }, info) => {
  await page.goto("/");
  await page.evaluate(() => document.documentElement.classList.add("calcite-mode-dark"));
  for (const id of ["create-source", "source-next-step"])
    await expectReadableText(page.locator(`#${id}`).getByRole("button"));
  await page.locator("#sources-workspace").screenshot({ path: info.outputPath("source-actions-dark.png") });
});

test("Connections keeps long verified account names readable and accessible", async ({ page }, info) => {
  const username = "imagery-administrator-with-a-long-organization-name";
  await page.route("**/api/geoportal/*/session", route => route.fulfill({ json: { signedIn: true, username, csrf: "fixture" } }));
  await page.goto("/");
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 780 });
  await openStudioSection(page, "Connections");
  const account = page.locator("#account-menu");
  await expect(account.getByRole("button")).toHaveAccessibleName(`Geoportal account: ${username}`);
  await expect(page.locator("#account-label")).toHaveText(`Signed in as ${username}`);
  await expect.poll(() => page.locator("#account-label").evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
  await account.click();
  await expect(page.locator("#publisher-account")).toHaveText(`Signed in as ${username}`);
});

test("workflow labels fit their stages and identify the active page", async ({ page }, info) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Workflows" });
  const width = info.project.name === "phone" ? 320 : 1280;
  await page.setViewportSize({ width, height: 780 });
  for (const [label, heading] of [["Sources", "Imagery sources"], ["Choose imagery", "Choose imagery"], ["Review & publish", "Review & publish"]]) {
    const stage = nav.getByRole("button", { name: label, exact: true });
    await stage.press("Enter");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(nav.locator('[aria-current="page"]').getByRole("button")).toHaveAccessibleName(label);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeFocused();
  }
  await expect.poll(() => nav.locator(".workflow-label").evaluateAll(labels => labels.every(label => {
    const button = label.closest("calcite-button")!.getBoundingClientRect();
    const text = label.getBoundingClientRect();
    return text.left >= button.left && text.right <= button.right
      && text.top >= button.top && text.bottom <= button.bottom;
  }))).toBe(true);
  if (info.project.name === "phone") {
    await page.getByRole("button", { name: "Other ways to add items", exact: true }).click();
    await page.locator("#load-sample").click();
    await expect(page.locator("#review-filter")).toBeVisible();
    await expect.poll(async () => {
      const search = (await page.locator("#review-search").boundingBox())!;
      const filter = (await page.locator("#review-filter").boundingBox())!;
      return filter.y - search.y - search.height;
    }).toBeLessThanOrEqual(12);
  }
});

test("API explorer shows endpoint values without overflowing its panel", async ({ page }, info) => {
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 780 });
  const mcpUrl = "https://studio.example.test/a/long/installation/path/mcp";
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, mcpUrl } }));
  await page.goto("/api-explorer.html");
  await expect(page.getByRole("heading", { level: 1, name: "Studio API & MCP" })).toBeVisible();
  const panel = page.getByRole("region", { name: "Endpoints" });
  await expect(panel.getByRole("textbox", { name: "MCP endpoint URL" })).toHaveValue(mcpUrl);
  await expect.poll(() => panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("header controls align consistently and Geoportal account belongs in Connections for members", async ({ page }, info) => {
  await page.route("**/api/studio/session", route => route.fulfill({ json: { ...studioAccount, isOwner: false } }));
  await page.route("**/api/geoportal/*/session", route => route.fulfill({ json: {
    signedIn: true, username: "geoportal-member", csrf: "fixture-csrf"
  } }));
  await page.goto("/");
  await expect(page.locator("#studio-actions")).toBeVisible();
  await expect(page.locator(".masthead #account-menu")).toHaveCount(0);
  await expect(page.locator("#account-menu")).toBeHidden();
  const buttons = page.locator("#studio-actions > calcite-button:visible");
  await expect(buttons).toHaveCount(3);
  await expect(page.locator(".masthead #api-panel-open, .masthead #activity-log-open")).toHaveCount(0);
  for (const button of await buttons.all()) {
    await expect(button.getByRole("button")).toBeVisible();
    await expect(button.getByRole("button")).toHaveAccessibleName(/\S/);
    await expect(button).toBeInViewport();
  }
  await expect.poll(async () => buttons.evaluateAll(nodes => {
    const boxes = nodes.map(node => node.getBoundingClientRect());
    return boxes.every((box, index) => box.width >= 44 && box.height >= 44
      && Math.abs(box.top - boxes[0].top) < 1 && Math.abs(box.height - boxes[0].height) < 1
      && (index === 0 || box.left >= boxes[index - 1].right));
  })).toBe(true);
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("calcite-mode-dark", dark), dark);
    await page.locator(".masthead").screenshot({ path: info.outputPath(`aligned-header-${dark ? "dark" : "light"}.png`) });
  }
  const originalViewport = page.viewportSize()!;
  for (const width of [320, 720]) {
    await page.setViewportSize({ width, height: originalViewport.height });
    await expect.poll(() => page.locator(".masthead").evaluate(header => {
      const boxes = [...header.querySelectorAll(".brand, .header-actions")].map(node => node.getBoundingClientRect());
      return boxes.every(box => box.left >= 0 && box.right <= innerWidth)
        && (boxes[0].right <= boxes[1].left || boxes[0].bottom <= boxes[1].top);
    })).toBe(true);
    await expect.poll(() => buttons.evaluateAll(nodes => {
      const boxes = nodes.map(node => node.getBoundingClientRect());
      return boxes.every((box, index) => box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth
        && Math.abs(box.top - boxes[0].top) < 1 && (index === 0 || box.left >= boxes[index - 1].right));
    })).toBe(true);
    for (const button of await buttons.all()) {
      const host = (await button.boundingBox())!, control = (await button.getByRole("button").boundingBox())!;
      expect(Math.abs(host.x + host.width / 2 - control.x - control.width / 2)).toBeLessThan(1);
      expect(control.width).toBeGreaterThanOrEqual(44);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
  }
  await page.setViewportSize(originalViewport);
  await page.locator("#connections-menu").getByRole("button").press("Enter");
  await page.locator("#sidebar-tab-connections").press("Enter");
  await expect(page.locator("#connection-account")).toBeVisible();
  await expect(page.locator("#account-menu")).toContainText("Signed in as geoportal-member");
  await expect(page.locator("#connection-account-destination")).toContainText("Local Geoportal");
  await expect(page.locator("#destination-form")).toBeHidden();
  await page.screenshot({ path: info.outputPath("member-connections-account.png") });
  await page.locator("#account-menu").click();
  await expect(page.locator("#studio-connections").getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#publisher-signout").getByRole("button")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#geoportal-connection").getByRole("dialog")).not.toBeVisible();
  await expect(page.locator("#connections-menu").getByRole("button")).toBeFocused();
});

test("official STAC wordmark is readable beside Ingestion Studio and retains compact browser icons", async ({ page, request }, info) => {
  await page.goto("/");
  await page.locator("calcite-shell").evaluate(async (shell: HTMLElementTagNameMap["calcite-shell"]) => {
    await shell.componentOnReady();
    await document.fonts.ready;
  });
  const icon = page.getByRole("img", { name: "STAC logo", exact: true });
  await expect(icon).toBeVisible();
  await expect(icon).toBeInViewport();
  await expect.poll(() => icon.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 1896)).toBe(true);
  const wordmarkPath = "/branding/stac-wordmark-122f086a.png";
  await expect(icon).toHaveAttribute("src", wordmarkPath);
  await expect(page.locator(".brand strong")).toHaveText("Ingestion Studio");
  expect((await icon.boundingBox())!.width).toBeGreaterThanOrEqual(110);
  const wordmark = await request.get(wordmarkPath);
  expect(wordmark.status()).toBe(200);
  expect(wordmark.headers()["content-type"]).toContain("image/png");
  expect(createHash("sha256").update(await wordmark.body()).digest("hex"))
    .toBe("122f086aa8b2606acaf6f4bd2a5ffb8ce4ba7613b019235f4190284c8d16335c");
  const path = "/branding/stac-icon-92400a6d.png";
  for (const rel of ["icon", "apple-touch-icon"])
    await expect(page.locator(`head link[rel="${rel}"]`)).toHaveAttribute("href", path);
  const response = await request.get(path);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/png");
  expect(createHash("sha256").update(await response.body()).digest("hex"))
    .toBe("92400a6d550af764edd802d8314eec022a86b1eb9590490c0553d62d4fab7c51");
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("calcite-mode-dark", dark), dark);
    const layout = await page.locator(".masthead").evaluate(header => {
      const bounds = [...header.querySelectorAll(".brand-mark, .brand strong, #studio-actions calcite-button, #studio-signout")]
        .map(child => child.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0);
      return bounds.every((box, index) => box.left >= 0 && box.right <= innerWidth
        && bounds.slice(index + 1).every(other => box.right <= other.left || other.right <= box.left
          || box.bottom <= other.top || other.bottom <= box.top));
    });
    expect(layout).toBe(true);
    await page.screenshot({ path: info.outputPath(`stac-wordmark-${dark ? "dark" : "light"}.png`) });
    await page.locator(".masthead").screenshot({ path: info.outputPath(`header-${dark ? "dark" : "light"}.png`) });
  }
});

test("source menu remains usable with enlarged text, dark theme and forced colors", async ({ page }, info) => {
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.classList.add("calcite-mode-dark");
    document.documentElement.style.fontSize = "20px";
  });
  const picker = page.locator("#source-kind");
  await picker.click();
  const azure = picker.locator('calcite-combobox-item[value="azure"]');
  await expect(azure).toBeVisible();
  await expect(azure).toBeInViewport();
  const server = picker.locator('calcite-combobox-item[value="server"]');
  await server.scrollIntoViewIfNeeded();
  await expect(server).toBeInViewport();
  await azure.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("source-menu-dark-enlarged.png"), fullPage: true });
  await picker.getByRole("combobox").press("Escape");
  await expect(picker.getByRole("combobox")).toBeFocused();
  await page.emulateMedia({ forcedColors: "active" });
  await picker.getByRole("combobox").press("ArrowDown");
  await expect(azure).toBeInViewport();
  await page.screenshot({ path: info.outputPath("source-menu-forced-colors.png"), fullPage: true });
  await azure.click();
  await expect(page.locator("#remote-source-controls")).toBeVisible();
  await expect(page.locator("#device-source-controls")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

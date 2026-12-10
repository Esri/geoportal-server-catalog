import { expect, type Locator, type Page } from "@playwright/test";

export async function expectReadableText(locator: Locator) {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate(element => {
    const components = (color: string) => color.match(/[\d.]+/g)!.map(Number);
    const luminance = (color: number[]) => {
      const rgb = color.map(value => {
        const c = value / 255;
        return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
      });
      return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
    };
    const text = getComputedStyle(element).color, fg = luminance(components(text));
    const backdrop = [0, 0, 0];
    let remaining = 1;
    let node: Element | null = element;
    while (node) {
      const bg = components(getComputedStyle(node).backgroundColor), alpha = bg[3] ?? 1;
      for (let i = 0; i < 3; i++) backdrop[i] += bg[i] * alpha * remaining;
      remaining *= 1 - alpha;
      if (!remaining) {
        const base = luminance(backdrop);
        const ratio = (Math.max(fg, base) + .05) / (Math.min(fg, base) + .05);
        return ratio >= 4.5 ? "readable" : `${text} on rgb(${backdrop.join(", ")}): ${ratio.toFixed(2)}:1`;
      }
      const root = node.getRootNode();
      node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return "No opaque background found";
  })).toBe("readable");
}

export async function expandBlock(page: Page, id: string) {
  const block = page.locator(`#${id}`);
  if (await block.getAttribute("expanded") !== null) return;
  const heading = await block.getAttribute("heading");
  if (!heading) throw new Error(`Missing block heading: ${id}`);
  await block.getByRole("button", { name: heading, exact: true }).click();
}

export async function expectNoPanelOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll<HTMLElement>("main, .panel-body, .publisher-body, .inventory-list, .inventory-row, .editor, .batch-panel, .export-summary, .json-card, .workspace-nav")];
    for (const panel of document.querySelectorAll("calcite-panel")) {
      for (const element of panel.shadowRoot?.querySelectorAll<HTMLElement>("*") || []) {
        if (["auto", "scroll"].includes(getComputedStyle(element).overflowY)) candidates.push(element);
      }
    }
    return candidates.filter(element => element.getClientRects().length && element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1)
      .map(element => ({ element: element.id || element.className, width: element.clientWidth, scrollWidth: element.scrollWidth }));
  });
  expect(overflow).toEqual([]);
}

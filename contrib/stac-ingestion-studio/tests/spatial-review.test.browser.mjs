import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, symlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { build, preview } from "vite";
import { chromium } from "@playwright/test";

test("local map renders, selects, updates, reports navigation errors and destroys without remote requests", { timeout: 600000 }, async () => {
  const output = ".spatial-review-check";
  const profile = ".spatial-review-browser-profile";
  let server, context;
  const previousTmpdir = process.env.TMPDIR;
  try {
    await build({
      configFile: false, logLevel: "warn",
      build: { outDir: output, rollupOptions: {
        input: "src/spatial-review.ts", preserveEntrySignatures: "strict",
        output: { entryFileNames: "spatial-review.js" }
      } }
    });
    // Mirror production copy destinations without duplicating the SDK's large asset tree in each test.
    for (const [source, target] of [
      ["@arcgis/core/assets", "arcgis/core"],
      ["@arcgis/map-components/dist/cdn/assets", "arcgis/map-components/assets"],
      ["@esri/calcite-components/dist/cdn/assets", "calcite/assets"]
    ]) {
      const destination = `${output}/assets/${target}`;
      await mkdir(dirname(destination), { recursive: true });
      await symlink(resolve(`node_modules/${source}`), destination, "dir");
    }
    server = await preview({
      configFile: false, logLevel: "warn", build: { outDir: output }, preview: { host: "127.0.0.1", port: 0 },
      plugins: [{ name: "spatial-review-harness", configurePreviewServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== "/spatial-review-harness") return next();
          response.setHeader("Content-Type", "text/html");
          response.end('<!doctype html><html lang="en"><title>Spatial test</title><link rel="icon" href="data:,"><body><div id="map" style="height:500px"></div></body></html>');
        });
      } }]
    });
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    await mkdir(profile, { recursive: true });
    process.env.TMPDIR = resolve(profile);
    context = await chromium.launchPersistentContext(resolve(profile), {
      headless: true, viewport: { width: 900, height: 650 }, downloadsPath: resolve(profile),
      args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
    });
    const page = await context.newPage();
    const status = page.locator("#map > section > p[role=status]");
    const remote = [], failures = [], errors = [];
    await page.route("**/*", route => {
      const url = route.request().url();
      if (url.startsWith(origin + "/") || url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
      remote.push(url);
      return route.abort();
    });
    page.on("response", response => { if (response.status() >= 400) failures.push(response.url()); });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/spatial-review-harness`);
    await page.evaluate(async () => {
      const { createSpatialReview } = await import("/spatial-review.js");
      window.selected = [];
      window.review = await createSpatialReview(document.querySelector("#map"), key => window.selected.push(key));
      window.review.update([
        { key: "photo", item: { id: "<img src=x onerror=alert(1)>", geometry: { type: "Point", coordinates: [24, 60] },
          assets: { data: { href: "https://private.invalid/never-read" } } } },
        { key: "footprint", item: { id: "footprint", geometry: { type: "Polygon", coordinates: [[[23.99, 59.99], [24.01, 59.99], [24.01, 60.01], [23.99, 60.01], [23.99, 59.99]]] } } }
      ], "photo");
    });
    await page.waitForFunction(() => {
      const map = document.querySelector("arcgis-map");
      return map?.stationary && !map.updating && map.map.layers.getItemAt(0).graphics.length === 2
        && Math.abs(map.center.longitude - 24) < 0.000001 && Math.abs(map.center.latitude - 60) < 0.000001
        && map.zoom >= 11.99;
    });
    assert.match(await status.textContent(), /Selected: <img src=x onerror=alert\(1\)>/);
    assert.equal(await page.locator("#map img[src=x]").count(), 0);
    assert.equal(await page.locator("arcgis-zoom").count(), 1);
    assert.equal(await page.evaluate(() => document.querySelector("arcgis-map").map.basemap), null);
    const unchanged = await page.evaluate(() => {
      const map = document.querySelector("arcgis-map");
      const graphics = map.map.layers.getItemAt(0).graphics.toArray();
      const originalGoTo = map.goTo;
      let navigations = 0;
      map.goTo = (...args) => { navigations++; return originalGoTo.apply(map, args); };
      for (let i = 0; i < 10; i++) window.review.update([
        { key: "photo", item: { properties: { title: `Title ${i}` }, geometry: { type: "Point", coordinates: [24, 60] } } },
        { key: "footprint", item: { geometry: { type: "Polygon", coordinates: [[[23.99, 59.99], [24.01, 59.99], [24.01, 60.01], [23.99, 60.01], [23.99, 59.99]]] } } }
      ], "photo");
      map.goTo = originalGoTo;
      return { navigations, sameGraphics: graphics.every((graphic, i) => map.map.layers.getItemAt(0).graphics.getItemAt(i) === graphic) };
    });
    assert.deepEqual(unchanged, { navigations: 0, sameGraphics: true });
    assert.match(await status.textContent(), /Selected: Title 9/);
    const screen = await page.evaluate(() => {
      const map = document.querySelector("arcgis-map");
      const point = map.map.layers.getItemAt(0).graphics.find(graphic => graphic.geometry.type === "point").geometry;
      const screen = map.toScreen(point), bounds = map.getBoundingClientRect();
      return { x: bounds.left + screen.x, y: bounds.top + screen.y };
    });
    await page.mouse.click(screen.x, screen.y);
    await page.waitForFunction(() => window.selected.includes("photo")).catch(async error => {
      const diagnostic = await page.evaluate(async () => {
        const map = document.querySelector("arcgis-map");
        const layer = map.map.layers.getItemAt(0);
        const point = layer.graphics.find(graphic => graphic.geometry.type === "point").geometry;
        const hits = await map.hitTest(map.toScreen(point), { include: layer });
        return {
          selected: window.selected, center: map.center.toJSON(),
          status: document.querySelector("#map > section > p").textContent,
          hits: hits.results.map(hit => ({ type: hit.type,
            key: hit.type === "graphic" ? hit.graphic.attributes?.key : undefined,
            ownLayer: hit.type === "graphic" && hit.graphic.layer === layer }))
        };
      });
      throw new Error(`Graphic click did not select the point: ${JSON.stringify(diagnostic)}`, { cause: error });
    });
    const scaleBefore = await page.evaluate(() => document.querySelector("arcgis-map").scale);
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    await page.waitForFunction(before => document.querySelector("arcgis-map").scale < before, scaleBefore);
    await page.evaluate(() => {
      const map = document.querySelector("arcgis-map");
      map.goTo = async () => { throw new Error("Synthetic navigation failure"); };
      window.review.update([{ key: "photo", item: { geometry: { type: "Point", coordinates: [25, 61] } } }], "photo");
    });
    await status.filter({ hasText: "Map navigation failed" }).waitFor();
    await page.evaluate(() => window.review.update([{ key: "missing", item: { geometry: null } }], "missing"));
    assert.match(await status.textContent(), /1 not shown.*Selected item has no displayable geometry/);
    await page.evaluate(() => { window.review.destroy(); window.review.destroy(); window.review.update([], ""); });
    assert.equal(await page.locator("arcgis-map").count(), 0);
    assert.deepEqual(remote, [], "the map must not attempt any external request");
    assert.deepEqual(failures, [], "all local SDK assets must be served successfully");
    assert.deepEqual(errors, [], "no uncaught browser errors");
  } finally {
    await context?.close();
    await new Promise(resolve => server ? server.httpServer.close(resolve) : resolve());
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    await rm(output, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true });
  }
});

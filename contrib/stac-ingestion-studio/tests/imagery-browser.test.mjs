import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { createStaticHandler } from "../server/static.mjs";

test("ArcGIS 4.34 reads and renders the real Rumicucho TIFF across origins", {
  skip: process.env.STUDIO_TEST_RASTER !== "1", timeout: 120000
}, async () => {
  const liveAsset = process.env.STUDIO_TEST_ASSET_URL, liveOrigin = process.env.STUDIO_TEST_ORIGIN;
  assert.equal(!!liveAsset, !!liveOrigin, "A live check requires both the asset URL and Geoportal origin");
  const html = '<!doctype html><html><head><link rel="stylesheet" href="https://js.arcgis.com/4.34/esri/themes/light/main.css"></head><body><div id="map" style="width:640px;height:480px"></div></body></html>';
  const pageServer = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(html);
  });
  let browser, assetServer;
  const requests = [];
  const diagnostics = [];
  try {
    await new Promise(resolve => pageServer.listen(0, "127.0.0.1", resolve));
    const origin = liveOrigin || `http://127.0.0.1:${pageServer.address().port}`;
    const serve = createStaticHandler("public", [origin]);
    assetServer = createServer((req, res) => {
      res.once("finish", () => requests.push({ path: req.url, method: req.method, range: req.headers.range, status: res.statusCode }));
      void serve(req, res, new URL(req.url, origin).pathname);
    });
    await new Promise(resolve => assetServer.listen(0, "127.0.0.1", resolve));
    const url = liveAsset || `http://127.0.0.1:${assetServer.address().port}/aerial-test-v1/01-rumicucho-ecuador/rumicucho.tif`;
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    page.on("console", message => { if (["warning", "error"].includes(message.type())) diagnostics.push(message.text()); });
    page.on("pageerror", error => diagnostics.push(error.message));
    if (liveAsset) {
      page.on("response", response => {
        if (response.url().startsWith(url)) requests.push({ path: new URL(response.url()).pathname,
          method: response.request().method(), range: response.request().headers().range, status: response.status() });
      });
    }
    if (liveAsset) {
      // Real navigation preserves the tailnet address space for browser network policy.
      // Suppress the app's separate AMD loader only inside this isolated test browser.
      const blockScripts = route => route.request().resourceType() === "script"
        ? route.fulfill({ contentType: "text/javascript", body: "" }) : route.continue();
      await page.route("**/*", blockScripts);
      await page.goto(`${origin}/addon-test/`);
      await page.setContent(html);
      await page.unroute("**/*", blockScripts);
    } else await page.goto(origin);
    const range = await page.evaluate(async url => {
      const response = await fetch(url, { headers: { Range: "bytes=0-31" } });
      return { status: response.status, range: response.headers.get("content-range"), size: (await response.arrayBuffer()).byteLength };
    }, url);
    assert.deepEqual(range, { status: 206, range: "bytes 0-31/16705817", size: 32 });
    await page.addScriptTag({ url: "https://js.arcgis.com/4.34/" });
    const result = await page.evaluate(url => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ArcGIS raster rendering timed out")), 90000);
      window.require(["esri/layers/ImageryTileLayer", "esri/Map", "esri/views/MapView", "esri/core/reactiveUtils", "esri/layers/support/TileInfo"],
        async (ImageryTileLayer, Map, MapView, reactiveUtils, TileInfo) => {
          let view;
          try {
            const layer = new ImageryTileLayer({ url });
            await layer.load();
            view = new MapView({ container: "map", map: new Map({ layers: [layer] }),
              spatialReference: { wkid: 3857 },
              constraints: { snapToZoom: false, lods: TileInfo.create({ spatialReference: { wkid: 3857 } }).lods },
              extent: layer.fullExtent });
            await view.when();
            const layerView = await view.whenLayerView(layer);
            await view.goTo(layer.fullExtent, { animate: false });
            await reactiveUtils.whenOnce(() => !view.updating && !layerView.updating && !layerView.dataUpdating);
            const screenshot = await view.takeScreenshot({ layers: [layer], format: "png" });
            const pixels = screenshot.data.data;
            const colors = new Set();
            for (let i = 0; i < pixels.length; i += 4) {
              if (pixels[i + 3] && (pixels[i] !== pixels[i + 1] || pixels[i + 1] !== pixels[i + 2]))
                colors.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
            }
            resolve({ loaded: layer.loaded, extent: layer.fullExtent.toJSON(), viewExtent: view.extent.toJSON(), resolution: view.resolution,
              distinctColoredPixels: colors.size, screenshot: screenshot.dataUrl });
          } catch (error) { reject(new Error(`${error.name}: ${error.message}`)); }
          finally { clearTimeout(timer); view?.destroy(); }
        }, error => { clearTimeout(timer); reject(error); });
    }), url);
    await mkdir("test-results", { recursive: true });
    const evidence = `test-results/rumicucho-arcgis-${liveAsset ? "live" : "render"}`;
    await writeFile(`${evidence}.png`, Buffer.from(result.screenshot.split(",")[1], "base64"));
    const { screenshot, ...summary } = result;
    await writeFile(`${evidence}.json`, JSON.stringify({ ...summary, assetUrl: url, origin, requests, diagnostics }, null, 2));
    console.log(JSON.stringify({ ...summary, requests: requests.length }));
    assert.equal(result.loaded, true);
    assert.ok(Math.abs(result.extent.xmin - -78.4326308) < 0.00001);
    assert.ok(Math.abs(result.extent.ymax - 0.0161391) < 0.00001);
    const viewWidth = result.viewExtent.xmax - result.viewExtent.xmin;
    assert.ok(viewWidth >= 400 && viewWidth < 2000, "Frame the imagery footprint rather than a single magnified pixel");
    assert.ok(result.distinctColoredPixels > 100, "The layer screenshot must contain real, varied imagery pixels");
    assert.ok(requests.some(request => request.range && request.status === 206));
    assert.ok(requests.every(request => request.status < 400 || (request.status === 404 && request.path.endsWith(".aux.xml"))), JSON.stringify(requests));
    assert.ok(!diagnostics.some(message => message.includes("CORS policy")), JSON.stringify(diagnostics));
  } catch (error) {
    console.error(JSON.stringify({ diagnostics, requests }));
    throw error;
  } finally {
    await browser?.close();
    if (assetServer) await new Promise(resolve => assetServer.close(resolve));
    await new Promise(resolve => pageServer.close(resolve));
  }
});

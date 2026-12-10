import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, rm, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSources, validateSourceConfig, productGroups, SourceError } from "../server/sources.mjs";
import { createSyncDiscovery } from "../server/sync-sources.mjs";

const extractorImage = process.env.STUDIO_TEST_EXTRACTOR_IMAGE || "stac-studio-extractor:1";

test("native support inventory covers all reference headings without implying every product has a reader", async () => {
  const inventory = JSON.parse(await readFile(resolve("extractor/product-compatibility.json"), "utf8"));
  assert.equal(inventory.sensorInventory.length, 49);
  assert.equal(new Set(inventory.sensorInventory.map(entry => entry.sensor)).size, 49);
  assert.equal(inventory.rawDefault, "not-implemented");
  const implemented = new Set(inventory.implementedAdapters.flatMap(adapter => adapter.sensorHeadings));
  for (const entry of inventory.sensorInventory) {
    assert.ok(entry.products.length > 0);
    if (implemented.has(entry.sensor)) {
      assert.equal(entry.rawState, "implemented-partial");
      assert.ok(entry.nativeProducts.length > 0);
      assert.ok(inventory.validationStates[entry.validation]);
      assert.ok(entry.nativeProducts.every(product => entry.products.includes(product)));
    } else {
      assert.equal(entry.rawState, undefined);
      assert.equal(entry.nativeProducts, undefined);
    }
  }
  assert.equal(implemented.size, 10);
  assert.equal(inventory.sensorInventory.reduce((count, entry) => count + (entry.nativeProducts?.length || 0), 0), 19);
});
test("package grouping does not publish bands separately or mistake unknown vendors for supported products", () => {
  const grouped = productGroups([
    { path: "one/MTD_MSIL2A.xml" }, { path: "one/manifest.safe" }, { path: "one/GRANULE/x/IMG_DATA/B02.jp2" },
    { path: "two/LC09_MTL.json" }, { path: "two/LC09_B1.TIF" },
    { path: "unknown/metadata.hdr" }, { path: "unknown/band.tif" }
  ]);
  assert.equal(grouped.packages.length, 3);
  assert.equal(grouped.packages[0].files.length, 3);
  assert.match(grouped.diagnostics[0], /1 files/);
  assert.throws(() => productGroups([{ path: "MTD_MSIL2A.xml" }, { path: "child/LC09_MTL.json" }]), /Overlapping/);
});
test("dynamic grouping keeps vector datasets and sidecars together without absorbing sibling data", () => {
  const grouped = productGroups([
    { path: "vectors/roads.shp" }, { path: "vectors/roads.dbf" }, { path: "vectors/roads.shx" },
    { path: "vectors/roads.prj" }, { path: "vectors/roads.shp.xml" }, { path: "vectors/parcels.shp" },
    { path: "vectors/parcels.dbf" }, { path: "vectors/parcels.shx" },
    { path: "city.gdb/a00000001.gdbtable" }, { path: "city.gdb/a00000001.gdbtablx" },
    { path: "city.gdb/metadata.xml" }, { path: "districts.gpkg" }, { path: "standalone.tif" }
  ]);
  assert.equal(grouped.packages.length, 5);
  const roads = grouped.packages.find(group => group.key === "vectors/roads.shp");
  assert.deepEqual(roads.files.map(file => file.path), [
    "vectors/roads.dbf", "vectors/roads.prj", "vectors/roads.shp", "vectors/roads.shp.xml", "vectors/roads.shx"
  ]);
  assert.equal(grouped.packages.find(group => group.key === "city.gdb").files.length, 3);
  assert.equal(grouped.packages.find(group => group.key === "districts.gpkg").files.length, 1);
  assert.equal(grouped.packages.find(group => group.key === "standalone.tif").files.length, 1);
});
test("native XML candidates group companions and nested metadata without claiming unsupported sensors", () => {
  const grouped = productGroups([
    { path: "dimap/METADATA.DIM" }, { path: "dimap/preview/icon.xml" }, { path: "dimap/image.tif" },
    { path: "maxar/scene.XML" }, { path: "maxar/scene.TIL" }, { path: "maxar/scene.RPB" },
    { path: "unsupported/vendor.xml" }, { path: "unsupported/data.tif" },
    { path: "landsat/LE07_MTL.xml" }, { path: "landsat/extra.xml" }
  ]);
  assert.equal(grouped.packages.length, 4);
  assert.equal(grouped.packages.find(group => group.prefix === "dimap/").files.length, 3);
  assert.equal(grouped.packages.find(group => group.prefix === "maxar/").files.length, 3);
  assert.ok(grouped.diagnostics.some(message => message.includes("does not establish sensor support")));
  const renamed = productGroups([{ path: "maxar/new-name.XML" }]);
  assert.equal(renamed.packages[0].key, grouped.packages.find(group => group.prefix === "maxar/").key);
});
test("Landsat alternative MTL serializations share a stable product key without merging separate scenes", () => {
  const base = [{ path: "scene/LE07_MTL.xml" }, { path: "scene/LE07_B1.TIF" }];
  const xml = productGroups(base);
  const all = productGroups([...base, { path: "scene/LE07_MTL.txt" }, { path: "scene/LE07_MTL.json" }]);
  assert.equal(xml.packages.length, 1);
  assert.equal(xml.packages[0].key, all.packages[0].key);
  assert.equal(all.packages[0].files.length, 4);
  assert.throws(() => productGroups([...base, { path: "scene/LE08_MTL.json" }]), /Overlapping/);
});
test("unsupported native products retain an actionable reader diagnostic without a normalized fallback", async () => {
  const discovery = createSyncDiscovery({
    enabled: true, productGroups,
    list: async () => ({ files: [{ path: "native/vendor.xml", size: 20, etag: '"version"' }],
      assetBase: "https://imagery.example.test/" }),
    extractProduct: async () => { throw new SourceError(422, "Unsupported DIMAP profile: vendor version requires a native reader."); }
  });
  await assert.rejects(discovery({ id: "native", owner: "tester", targetId: "local",
    collection: { id: "native" }, source: { kind: "server", location: "/approved/native", mode: "products" } }),
  /Unsupported DIMAP profile/);
});
test("product discovery emits one sync record per layer and oriented image and remaps only inventoried assets", async () => {
  const polygon = { type: "Polygon", coordinates: [[[4, 52], [5, 52], [5, 53], [4, 53], [4, 52]]] };
  const featureItem = (id, assetHref) => ({
    type: "Feature", stac_version: "1.0.0", stac_extensions: [], id,
    properties: { title: id, datetime: "2024-06-08T10:46:31Z" },
    geometry: polygon, bbox: [4, 52, 5, 53],
    assets: { data: { href: assetHref, roles: ["data"], type: "application/geopackage+sqlite3" } },
    links: []
  });
  const discovery = createSyncDiscovery({
    enabled: true, productGroups,
    list: async () => ({ files: [
      { path: "inventory/oi.gpkg", size: 10, etag: '"v1"' },
      { path: "inventory/photos/one.jpg", size: 20, etag: '"v1"' }
    ], assetBase: "https://imagery.example.test/base/" }),
    extractProduct: async input => {
      if (input.key === "inventory/oi.gpkg") return {
        facts: { reader: "fixture" }, warnings: [],
        items: [
          { item: featureItem("roads", "roads"), assetPaths: { data: "oi.gpkg" }, warnings: [] },
          { item: { ...featureItem("camera-row", "source-reference"),
            properties: { title: "one.jpg", datetime: "2024-06-08T10:46:31Z" },
            assets: { data: { href: "source-reference", roles: ["data"], type: "image/jpeg" } } },
          assetPaths: { data: "source:inventory/photos/one.jpg" }, warnings: [] }
        ]
      };
      return {
        facts: { reader: "fixture" }, warnings: [],
        items: [{ item: featureItem("photo", "photo"), assetPaths: { data: "one.jpg" }, warnings: [] }]
      };
    }
  });
  const result = await discovery({ id: "dynamic", owner: "tester", targetId: "local",
    collection: { id: "dynamic" }, source: { kind: "server", location: "/approved", mode: "products" } });
  assert.equal(result.records.length, 3);
  assert.equal(new Set(result.records.map(record => record.key)).size, 3);
  const items = await Promise.all(result.records.map(record => record.prepare()));
  assert.ok(items.some(item => item.properties.title === "roads"
    && item.assets.data.href === "https://imagery.example.test/base/inventory/oi.gpkg"));
  assert.ok(items.some(item => item.properties.title === "one.jpg"
    && item.assets.data.href === "https://imagery.example.test/base/inventory/photos/one.jpg"));
});
test("GDAL/OGR vector crawler handles Shapefile, multi-layer GeoPackage, FileGDB and oriented image rows", {
  skip: process.env.STUDIO_TEST_PRODUCTS !== "1", timeout: 180000
}, async () => {
  const run = promisify(execFile);
  const { stdout } = await run("docker", ["run", "--rm", "--network", "none", "--read-only",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128",
    "--memory", "2g", "--cpus", "2",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m,mode=1777", "--user", "1000:1000",
    "--mount", `type=bind,source=${resolve("extractor")},target=/app,readonly`,
    "--mount", `type=bind,source=${resolve("tests")},target=/tests,readonly`,
    extractorImage, "python", "/tests/extractor-vector.py"], { timeout: 120000, maxBuffer: 8 * 1024 ** 2 });
  assert.match(stdout, /GDAL\/OGR vector layer and oriented-image fixtures passed/);
});
test("native scene package staging preserves multi-band STAC assets and real relative path mapping", {
  skip: process.env.STUDIO_TEST_PRODUCTS !== "1", timeout: 180000
}, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "studio-package-integration-")));
  t.after(() => rm(directory, { recursive: true }));
  const root = join(directory, "source"), staging = join(directory, "staging");
  const run = promisify(execFile);
  await run("docker", ["run", "--rm", "--network", "none", "--read-only",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128",
    "--memory", "2g", "--cpus", "2", "--user", `${process.getuid()}:${process.getgid()}`,
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m", "--workdir", "/samples",
    "--mount", `type=bind,source=${directory},target=/samples`,
    "--mount", `type=bind,source=${resolve("extractor")},target=/app,readonly`,
    "--mount", `type=bind,source=${resolve("tests")},target=/tests,readonly`,
    extractorImage, "python", "-B", "-c", `
import pathlib, runpy
helpers = runpy.run_path("/tests/extractor-products.py", run_name="fixture_helpers")
root = pathlib.Path("/samples/source")
root.mkdir()
for name, helper, level in [
    ("sentinel l1c", "sentinel", "Level-1C"), ("sentinel-l2a", "sentinel", "Level-2A"),
    ("landsat-l1tp", "landsat", "L1TP"), ("landsat-l2sp", "landsat", "L2SP")
]:
    helpers[helper](root / name, level)
for platform, level, formats in [
    ("LANDSAT_4", "L1TP", [".xml"]),
    ("LANDSAT_5", "L2SP", [".txt"]),
    ("LANDSAT_7", "L1TP", [".json", ".xml", ".txt"])
]:
    path = helpers["landsat"](root / platform.lower(), level, platform=platform)
    for suffix in formats:
        if suffix != ".json":
            helpers["mtl_serialization"](path, suffix)
    if ".json" not in formats:
        path.unlink()
maxar = runpy.run_path("/tests/extractor-maxar.py", run_name="maxar_fixture_helpers")
for sat in ("WV02", "WV03"):
    maxar["fixture"](root / sat.lower(), sat=sat, band="Multi")
dimap = runpy.run_path("/tests/extractor-dimap.py", run_name="dimap_fixture_helpers")
for index, version in [("5", 1), ("1A", 2), ("6", 2), ("7", 2)]:
    dimap["fixture"](root / ("dimap-" + index.lower()), version=version, index=index,
                     spectral="HM" if version == 1 else "MS", tiled=version == 2)
`], { timeout: 120000, maxBuffer: 1024 ** 2 });
  const sources = createSources(validateSourceConfig({ image: "stac-studio-extractor:1", roots: [
    { kind: "server", location: root, targetId: "local", users: ["tester"], assetBase: "https://imagery.example.test/products/" }
  ] }), { directory: staging, worker: async (folder, product) => {
    assert.equal(product, true);
    const { stdout } = await run("docker", ["run", "--rm", "--network", "none", "--read-only",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128",
      "--memory", "2g", "--cpus", "2", "--user", "1000:1000", "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m",
      "--mount", `type=bind,source=${resolve("extractor")},target=/app,readonly`,
      "--mount", `type=bind,source=${folder},target=/input,readonly`,
      extractorImage, "python", "/app/products.py", "/input"], { timeout: 120000, maxBuffer: 8 * 1024 ** 2 });
    return JSON.parse(stdout);
  } });
  const workflow = { id: "products", owner: "tester", targetId: "local", collection: { id: "products" },
    source: { kind: "server", location: root, mode: "products" } };
  const result = await createSyncDiscovery(sources)(workflow);
  assert.equal(result.records.length, 13);
  const count = { "sentinel l1c": 16, "sentinel-l2a": 19, "landsat-l1tp": 14, "landsat-l2sp": 20,
    landsat_4: 10, landsat_5: 20, landsat_7: 14 };
  for (const record of result.records) {
    const item = await record.prepare();
    const folder = record.key.split("/")[0];
    if (folder.startsWith("wv") || folder.startsWith("dimap")) {
      assert.ok(Object.keys(item.assets).length >= 2);
      assert.ok(Object.values(item.assets).some(asset => asset.roles.includes("data")));
      assert.ok(Object.values(item.assets).some(asset => asset.roles.includes("metadata")));
    } else assert.equal(Object.keys(item.assets).length, count[folder]);
    assert.ok(item.properties["studio:source_id"]);
    if (item.properties.datetime === null) {
      assert.ok(Number.isFinite(Date.parse(item.properties.start_datetime)));
      assert.ok(Number.isFinite(Date.parse(item.properties.end_datetime)));
      assert.ok(Date.parse(item.properties.start_datetime) <= Date.parse(item.properties.end_datetime));
    } else assert.ok(Number.isFinite(Date.parse(item.properties.datetime)));
    assert.equal(item.collection, "products");
    for (const asset of Object.values(item.assets)) {
      assert.ok(asset.href.startsWith(`https://imagery.example.test/products/${encodeURIComponent(folder)}/`), asset.href);
      await access(join(root, decodeURIComponent(new URL(asset.href).pathname.slice("/products/".length))));
    }
  }
});

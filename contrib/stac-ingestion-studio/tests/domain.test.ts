import { test } from "node:test";
import assert from "node:assert/strict";
import { buildItem, exportBatch, exportCollection, exportStaticCatalog, hasTechnicalMetadata, importItems, issues, lockedGeometry, polygon, samples, stacFilename, validateBbox, validateUrl, validDatetime } from "../src/domain.ts";
import { draftReviewItem } from "../src/review.ts";

test("export and import preflight recognize the same technical fields without inferring completeness", () => {
  assert.equal(hasTechnicalMetadata(undefined, undefined), false);
  assert.equal(hasTechnicalMetadata({ title: "Unknown", datetime: "2024-01-01T00:00:00Z" }, {}), false);
  assert.equal(hasTechnicalMetadata({ "proj:code": "EPSG:4326" }, {}), true);
  assert.equal(hasTechnicalMetadata({}, { data: { "raster:bands": [{ scale: 1 }] } }), true);
  assert.equal(hasTechnicalMetadata({}, { data: { type: "image/tiff" } }), false);
  assert.equal(hasTechnicalMetadata(null, "untrusted"), false);
});

test("static catalog has a complete relative link graph and preserves every reviewed item", () => {
  const drafts = samples();
  drafts[1].datetime = drafts[0].datetime;
  drafts[1].id = drafts[0].id.toUpperCase();
  const before = structuredClone(drafts);
  const files = exportStaticCatalog(drafts, "portable");
  assert.deepEqual(Object.keys(files).sort(), ["catalog.json", "collection.json", "items/000001.json", "items/000002.json"]);
  const batch = exportBatch(drafts, "portable");
  for (const [path, document] of Object.entries(files)) {
    const links = document.links as { rel: string; href: string }[];
    assert.ok(links.length);
    for (const link of links) {
      assert.notEqual(link.rel, "self");
      const target = new URL(link.href, `https://example.org/package/${path}`);
      assert.ok(files[target.pathname.replace("/package/", "")], `${path}: dangling ${link.rel}`);
    }
  }
  for (const [index, original] of batch.features.entries()) {
    const item = files[`items/${String(index + 1).padStart(6, "0")}.json`];
    for (const field of ["id", "collection", "bbox", "geometry", "properties", "assets"])
      assert.deepEqual(item[field], original[field]);
  }
  assert.deepEqual(files["collection.json"].extent, exportCollection(drafts, "portable").extent);
  assert.deepEqual(drafts, before);
  assert.throws(() => exportStaticCatalog([], "portable"), /errors/);
  assert.throws(() => exportStaticCatalog(samples(), "portable"), /errors/);
});

const catalog = "https://catalog.example.org/stac";
test("sample workflow blocks missing date and exports explicit sample metadata", () => {
  const batch = samples();
  assert.equal(issues(batch[0], "satellite-poc", batch).length, 0);
  assert.throws(() => exportBatch(batch, "satellite-poc", catalog), /errors/);
  batch[1].datetime = "2024-06-10T10:36:29Z";
  const output = exportBatch(batch, "satellite-poc", catalog);
  assert.equal(output.features.length, 2);
  assert.equal(output.features[0].collection, "satellite-poc");
  assert.deepEqual(output.features[0].links, [{ rel: "collection", href: catalog + "/collections/satellite-poc", type: "application/json" }]);
  assert.equal((output.features[0].properties as Record<string, unknown>)["studio:sample"], true);
});
test("rejects duplicate IDs and invalid collection identifiers", () => {
  const batch = samples(); batch[1].id = batch[0].id;
  assert.ok(issues(batch[0], "collection", batch).some(e => e.includes("unique")));
  assert.ok(issues(batch[0], "../collection", batch).some(e => e.includes("Collection ID")));
});
test("checks real UTC dates and non-crossing geographic bounds", () => {
  assert.ok(validDatetime("2024-02-29T12:00:00Z"));
  for (const value of ["2025-02-29T12:00:00Z", "2024-02-30T12:00:00Z", "2024-02-28", "2024-02-28T25:00:00Z"]) assert.equal(validDatetime(value), false);
  assert.ok(validateBbox([4, 52, 5, 53]));
  for (const b of [[5,52,4,53], [-181,0,0,5], [4,52,4,53], [179,0,-179,5], [0,0,NaN,5]]) assert.equal(validateBbox(b), false);
});
test("rejects bearer credentials and unsupported URL schemes", () => {
  assert.equal(validateUrl("https://example.org/a.tif"), null);
  for (const url of ["file:///a.tif", "http://example.org/a.tif", "https://user:pass@example.org/a.tif", "https://example.org/a.tif?sig=secret", "https://example.org/a.tif?X-Amz-Signature=secret"]) assert.ok(validateUrl(url));
});
test("STAC imports preserve geometry, properties and secondary assets", () => {
  const d = samples()[0];
  const source = buildItem(d, "original", catalog);
  source.assets = { visual: { href: "https://example.org/rgb.tif", roles: ["data"] }, metadata: { href: "https://example.org/metadata.xml" } };
  source.properties = { datetime: d.datetime, title: "Real item", "eo:cloud_cover": 11 };
  source.geometry = { type: "Polygon", coordinates: [[[4.6,52.2],[4.85,52.2],[4.7,52.45],[4.6,52.2]]] };
  const imported = importItems(source, "item.json")[0];
  const exported = buildItem(imported, "new-collection", catalog);
  assert.deepEqual(exported.geometry, source.geometry);
  assert.deepEqual(exported.assets, source.assets);
  assert.deepEqual(exported.properties, source.properties);
  assert.equal(exported.collection, "new-collection");
  assert.equal(source.collection, "original");
});
test("STAC import retains missing geometry and time for review but blocks export", () => {
  const source = buildItem(samples()[0], "original", catalog);
  source.geometry = null;
  delete source.bbox;
  source.properties = { datetime: null };
  const draft = importItems(source, "incomplete-vector.json")[0];
  assert.equal(draft.original?.geometry, null);
  assert.equal(lockedGeometry(draft), false);
  assert.equal(draft.bbox, null);
  assert.ok(issues(draft, "review", [draft]).some(message => message.includes("acquisition time")));
  assert.ok(issues(draft, "review", [draft]).some(message => message.includes("bounds")));
  assert.throws(() => buildItem(draft, "review", catalog), /metadata errors/);
  draft.datetime = "2024-06-08T10:46:31Z";
  draft.boundsInput = ["0", "−52.5", "5", "125"];
  assert.match(issues(draft, "review", [draft]).join(" "), /North latitude.*-90.*90/);
  assert.equal(draftReviewItem(draft).geometry, null);
  assert.equal(draftReviewItem(draft).bbox, null);
  assert.throws(() => buildItem(draft, "review", catalog), /metadata errors/);
  draft.boundsInput[3] = "-51";
  assert.equal(issues(draft, "review", [draft]).length, 0);
  const reviewed = buildItem(draft, "review", catalog);
  assert.deepEqual(reviewed.geometry, polygon([0, -52.5, 5, -51]));
  assert.deepEqual(reviewed.bbox, [0, -52.5, 5, -51]);
  assert.deepEqual(exportCollection([draft], "review").extent.spatial.bbox, [[0, -52.5, 5, -51]]);
  assert.equal(draft.original?.geometry, null);
});
test("rejects malformed geometry, signed secondary assets and collection JSON", () => {
  assert.throws(() => importItems({type:"Collection"}, "collection.json"), /expected a STAC/);
  const source = buildItem(samples()[0], "sample", catalog);
  source.geometry = polygon([0,0,1,1]);
  assert.throws(() => importItems(source, "bad.json"), /bounds/);
  source.geometry = polygon(samples()[0].bbox!);
  source.assets = { visual: { href: "https://example.org/a.tif" }, metadata: { href: "https://example.org/a.xml?token=secret" } };
  assert.throws(() => importItems(source, "bad.json"), /credential/);
});
test("invalid catalog and empty batches cannot be exported", () => {
  assert.throws(() => exportBatch([], "c", catalog));
  assert.throws(() => buildItem(samples()[0], "c", "https://example.org/?access_token=secret"));
});

test("portable exports require no destination and use the exact companion collection filename", () => {
  const drafts = samples();
  drafts[1].datetime = drafts[0].datetime;
  drafts[1].source = "manual";
  const before = structuredClone(drafts);
  const collection = exportCollection(drafts, "portable");
  const items = exportBatch(drafts, "portable");
  assert.deepEqual(collection.links, []);
  assert.deepEqual(items.links, []);
  assert.equal(stacFilename(drafts, "portable", "collection"), "portable-sample-stac-collection.json");
  for (const [index, item] of items.features.entries()) {
    assert.equal(item.collection, collection.id);
    assert.deepEqual(item.links, [{ rel: "collection", href: "./portable-sample-stac-collection.json", type: "application/json" }]);
    assert.equal((item.assets as Record<string, { href: string }>)[drafts[index].assetKey].href, drafts[index].href);
    assert.deepEqual(item.bbox, drafts[index].bbox);
  }
  assert.deepEqual(drafts, before);
  assert.throws(() => exportBatch([], "portable"), /errors/);
  assert.throws(() => exportBatch(samples(), "portable"), /errors/);
});

test("portable re-exports remove old catalog navigation but retain source geometry, assets and provenance", () => {
  const source = buildItem(samples()[0], "old", catalog);
  source.links = ["self", "root", "parent", "collection"].map(rel => ({ rel, href: catalog + "/" + rel }));
  (source.links as unknown[]).push({ rel: "derived_from", href: "https://source.example.org/original.json" });
  const drafts = importItems(source, "source.json");
  const portable = exportBatch(drafts, "portable");
  assert.deepEqual(portable.features[0].links, [
    { rel: "derived_from", href: "https://source.example.org/original.json" },
    { rel: "collection", href: "./portable-stac-collection.json", type: "application/json" }
  ]);
  assert.deepEqual(portable.features[0].geometry, source.geometry);
  assert.deepEqual(portable.features[0].assets, source.assets);
  assert.deepEqual(portable.features[0].properties, source.properties);
  const bound = exportBatch(drafts, "portable", "https://new.example.org/stac");
  assert.deepEqual(bound.features[0].links, [
    { rel: "derived_from", href: "https://source.example.org/original.json" },
    { rel: "collection", href: "https://new.example.org/stac/collections/portable", type: "application/json" }
  ]);
});

test("collection export supplies Geoportal fields, aggregate extents and consistent item links", () => {
  const drafts = samples();
  drafts[1].datetime = "2024-06-08T10:46:31.001Z";
  drafts[1].boundsInput = ["-77", "-4", "-76", "-3"];
  const snapshot = structuredClone(drafts);
  const result = exportCollection(drafts, "aerial-test", catalog + "/");
  assert.equal(result.type, "Collection");
  assert.equal(result.stac_version, "1.1.0");
  assert.equal(result.id, "aerial-test");
  assert.match(result.description, /Amsterdam - sample scene A/);
  assert.match(result.description, /no usage rights are granted/);
  assert.match(result.description, /illustrative sample/);
  assert.equal(result.license, "other");
  assert.deepEqual(result.providers, []);
  assert.deepEqual(Object.keys(result.assets), drafts.map(draft => draft.id));
  assert.deepEqual(result.assets[drafts[0].id], {
    href: drafts[0].href, title: drafts[0].title, datetime: drafts[0].datetime,
    type: "image/tiff; application=geotiff", roles: ["data"]
  });
  assert.deepEqual(result.extent.spatial.bbox, [[-77, -4, 4.85, 52.45]]);
  assert.deepEqual(result.extent.temporal.interval, [["2024-06-08T10:46:31.000Z", "2024-06-08T10:46:31.001Z"]]);
  const batch = exportBatch(drafts, "aerial-test", catalog);
  assert.equal(result.links.find(link => link.rel === "self")?.href, catalog + "/collections/aerial-test");
  assert.equal(result.links.find(link => link.rel === "items")?.href, catalog + "/collections/aerial-test/items");
  assert.equal(batch.features[0].collection, result.id);
  assert.deepEqual(drafts, snapshot);
  assert.equal("features" in result, false);
  assert.equal("id" in batch, false);
});

test("collection temporal extent includes preserved source intervals and single-item bounds", () => {
  const source = buildItem(samples()[0], "original", catalog);
  source.properties = { datetime: "2024-06-08T10:46:31Z", start_datetime: "2024-06-01T00:00:00Z", end_datetime: "2024-06-30T00:00:00Z" };
  const drafts = importItems(source, "source.json");
  const result = exportCollection(drafts, "aerial", catalog);
  assert.deepEqual(result.extent.spatial.bbox, [drafts[0].bbox]);
  assert.deepEqual(result.extent.temporal.interval, [["2024-06-01T00:00:00.000Z", "2024-06-30T00:00:00.000Z"]]);
});

test("both exports enforce Geoportal's exact 25-character boundary and block invalid drafts", () => {
  const drafts = [samples()[0]];
  for (const exporter of [exportBatch, exportCollection]) {
    assert.doesNotThrow(() => exporter(drafts, "a".repeat(25), catalog));
    assert.throws(() => exporter(drafts, "a".repeat(26), catalog), /errors/);
    assert.throws(() => exporter([], "aerial", catalog), /errors/);
    assert.throws(() => exporter(samples(), "aerial", catalog), /errors/);
    assert.throws(() => exporter(drafts, "aerial", "https://example.org/?sig=secret"), /HTTPS/);
  }
});

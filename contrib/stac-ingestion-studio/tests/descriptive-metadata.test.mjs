import test from "node:test";
import assert from "node:assert/strict";
import { buildItem, exportCollection, importItems, isObject, manualDraft } from "../src/domain.ts";
import { descriptiveMetadata, metadataGaps } from "../src/descriptive-metadata.ts";
import { parseWorkspace } from "../src/workspace.ts";
import { isoMetadata } from "../src/iso-metadata.ts";
import { preparePublication } from "../server/geoportal.mjs";
import { reviewItems } from "../src/review.ts";

const draft = () => ({ ...manualDraft(), id: "scene", title: "Test scene", bbox: [4, 52, 5, 53],
  href: "https://imagery.example.test/scene.tif", datetime: "2024-06-08T10:46:31Z" });
const descriptive = {
  description: "Reviewed <optical> imagery & source rights.",
  license: "CC-BY-4.0", keywords: ["optical", "test site"], platform: "Test platform", instruments: ["Test sensor"],
  providers: [{ name: "Producer & Co", roles: ["producer"], url: "https://producer.example.test" }]
};

test("reviewed discovery metadata survives save, export, collection aggregation and publication without mutating source", () => {
  const source = buildItem(draft(), "old");
  source.assets = { data: { href: draft().href, roles: ["data"], "raster:bands": [{ data_type: "uint16" }] },
    qa: { href: "https://imagery.example.test/quality.tif", roles: ["data", "quality"] } };
  source.properties = { datetime: draft().datetime, "proj:code": "EPSG:4326", "eo:cloud_cover": 11 };
  const original = structuredClone(source);
  const imported = importItems(source, "source.json")[0];
  imported.descriptive = descriptiveMetadata(descriptive);
  const workspace = parseWorkspace({ version: 1, sources: [], drafts: [imported], collection: "reviewed", catalog: "" });
  const item = buildItem(workspace.drafts[0], "reviewed");
  assert.ok(isObject(item.properties));
  for (const [key, value] of Object.entries(descriptive)) assert.deepEqual(item.properties[key], value);
  assert.deepEqual(item.assets, source.assets);
  assert.deepEqual(item.geometry, source.geometry);
  assert.equal(item.properties["eo:cloud_cover"], 11);
  assert.deepEqual(metadataGaps(item.properties), []);
  const collection = exportCollection(workspace.drafts, "reviewed");
  assert.equal(collection.license, "CC-BY-4.0");
  assert.deepEqual(collection.providers, descriptive.providers);
  assert.deepEqual(collection.keywords, descriptive.keywords);
  const prepared = preparePublication({ collectionId: "reviewed", items: [item] }, "https://catalog.example.test", "verified-user");
  assert.deepEqual(prepared.items[0].properties.providers, descriptive.providers);
  assert.equal(prepared.items[0].properties["studio:publisher"], "verified-user");
  assert.ok(prepared.items[0].sys_xml_clob.includes("Producer &amp; Co"));
  assert.deepEqual(source, original);
});

test("mixed or missing licenses do not become a collection-wide usage grant; providers and keywords deduplicate", () => {
  const first = { ...draft(), descriptive };
  const second = { ...draft(), key: "second", id: "second", descriptive: { ...descriptive, license: "proprietary" } };
  const collection = exportCollection([first, second], "reviewed");
  assert.equal(collection.license, "other");
  assert.deepEqual(collection.providers, descriptive.providers);
  assert.deepEqual(collection.keywords, descriptive.keywords);
  assert.match(collection.description, /licensing is missing or differs/);
  assert.equal(exportCollection([draft()], "reviewed").providers.length, 0);
  assert.ok(metadataGaps({}).includes("License / usage rights"));
});

test("descriptive overrides reject unsupported identity fields, malformed providers and credential-bearing URLs", () => {
  for (const value of [{ "studio:publisher": "fake" }, { providers: [{ name: "Company", roles: ["administrator"] }] },
    { providers: [{ name: "Company", url: "https://producer.example.test/?token=secret" }] }, { keywords: [12] }])
    assert.throws(() => descriptiveMetadata(value));
  const edited = { ...draft(), descriptive: descriptiveMetadata({ description: "", keywords: [] }) };
  const item = buildItem(edited, "reviewed");
  assert.ok(isObject(item.properties));
  assert.equal(item.properties.description, "", "A cleared field does not silently become a generated description.");
});

test("ISO maps known rights, contacts, source dates, sensor discovery, resolution and bands to structured fields", () => {
  const item = buildItem({ ...draft(), descriptive }, "reviewed");
  assert.ok(isObject(item.properties));
  item.properties.gsd = 0.5;
  item.properties.created = "2024-06-10T11:12:13Z";
  item.properties.updated = "2024-06-11T11:12:13Z";
  item.properties["studio:extraction_warnings"] = ["Coverage is an envelope, not a validated footprint."];
  item.assets = { data: { href: draft().href, title: "Multispectral source", type: "image/tiff", roles: ["data"],
    "eo:bands": [{ name: "B04", common_name: "red", center_wavelength: 0.665 }] } };
  item.links = [{ rel: "license", href: "https://producer.example.test/license" }];
  const xml = isoMetadata(item);
  for (const text of ["<gmd:pointOfContact>", "codeListValue=\"originator\"", "Producer &amp; Co", "Test platform",
    "Test sensor", "<gmd:MD_Resolution>", 'uom="m">0.5', "<gmd:MD_CoverageDescription>", "<gmd:MD_Band>",
    "B04", "red", "0.665 micrometres", "CC-BY-4.0", "<gmd:otherConstraints>", "2024-06-10T11:12:13Z",
    "<gmd:dateStamp><gco:DateTime>2024-06-11T11:12:13Z", "Coverage is an envelope",
    "codeListValue=\"grid\"", "<gmd:MD_TopicCategoryCode>imageryBaseMapsEarthCover</gmd:MD_TopicCategoryCode>",
    "<gmd:distributionFormat><gmd:MD_Format><gmd:name><gco:CharacterString>image/tiff"])
    assert.ok(xml.includes(text), text);
  assert.ok(!xml.includes("<optical>"));
  const unknown = isoMetadata(buildItem(draft(), "reviewed"));
  assert.ok(unknown.includes('<gmd:dateStamp gco:nilReason="unknown"/>'));
  assert.ok(!unknown.includes("<gmd:MD_Resolution>"));
  item.properties.created = "2024-02-30T11:12:13Z";
  delete item.properties.updated;
  assert.ok(isoMetadata(item).includes('<gmd:dateStamp gco:nilReason="unknown"/>'), "Invalid source dates are not normalized into an invented date.");
});

test("ISO distribution formats map known cloud-optimized media types and deduplicate repeated asset types", () => {
  const item = buildItem(draft(), "reviewed");
  item.assets = {
    data: { href: "https://imagery.example.test/scene.tif", roles: ["data"],
      type: "image/tiff; application=geotiff; profile=cloud-optimized" },
    overview: { href: "https://imagery.example.test/overview.tif", roles: ["overview"],
      type: "image/tiff; application=geotiff; profile=cloud-optimized" },
    thumbnail: { href: "https://imagery.example.test/preview.png", roles: ["thumbnail"], type: "image/png" }
  };
  const xml = isoMetadata(item);
  const formatBlocks = xml.match(/<gmd:distributionFormat>/g) ?? [];
  assert.equal(formatBlocks.length, 2, "Repeated asset media types collapse into one MD_Format entry.");
  assert.ok(xml.includes("Cloud Optimized GeoTIFF"));
  assert.ok(xml.includes("<gmd:name><gco:CharacterString>PNG"));
  assert.ok(xml.includes('<gmd:version gco:nilReason="unknown"/>'), "Unknown format versions are marked nil, not invented.");
});

test("review search matches titles, IDs and filenames without mutating ordering or selections", () => {
  const drafts = [draft(), { ...draft(), id: "other", key: "other", title: "Second image", filename: "other.tif" }];
  assert.deepEqual(reviewItems(drafts, "reviewed", "all", " SECOND "), [drafts[1]]);
  assert.deepEqual(reviewItems(drafts, "reviewed", "ready", "OTHER.TIF"), [drafts[1]]);
  assert.deepEqual(reviewItems(drafts, "reviewed", "all", "missing"), []);
});

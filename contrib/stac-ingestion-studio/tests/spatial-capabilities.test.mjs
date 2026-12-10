import test from "node:test";
import assert from "node:assert/strict";
import { buildItem, extractedDraft, manualDraft } from "../src/domain.ts";
import { spatialCapabilities } from "../server/spatial-capabilities.mjs";
import { mapLayerLinks } from "../server/geoportal.mjs";

const COG = "image/tiff; application=geotiff; profile=cloud-optimized";

function builtItem() {
  const draft = { ...manualDraft(), id: "spatial-item", title: "Spatial item",
    datetime: "2024-06-08T10:46:31Z", bbox: [4, 52, 5, 53], href: "https://imagery.example.test/scene.tif" };
  const item = buildItem(draft, "test-collection");
  item.assets.data.type = COG;
  item.properties["proj:epsg"] = 4326;
  return item;
}

test("built STAC area geometry is extent, not a valid-data footprint, and keeps eligible COG display", () => {
  const item = builtItem();
  const result = spatialCapabilities(item, { geometrySource: "manual" });
  assert.deepEqual(result, {
    geometryMeaning: "coverage/extent",
    imageryDisplay: { eligible: true, reasons: [], links: [item.assets.data.href] }
  });
  assert.deepEqual(mapLayerLinks(item), result.imageryDisplay.links, "legacy server API delegates without changing output");
});

test("an extracted camera Point requires camera metadata and stays separate from imagery display", () => {
  const draft = extractedDraft({
    version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
    properties: { datetime: "2024-06-19T10:23:21.000Z", "oi:camera_heading": 0 },
    asset: { type: "image/jpeg", roles: ["data"] }, extensions: [], facts: [], warnings: [], missing: []
  }, "photo.jpg");
  draft.href = "https://imagery.example.test/photo.jpg";
  const item = buildItem(draft, "test-collection");
  const result = spatialCapabilities(item);
  assert.equal(result.geometryMeaning, "camera-location");
  assert.deepEqual(result.imageryDisplay, {
    eligible: false,
    reasons: ["camera-location-is-not-an-imagery-layer", "cloud-optimized-geotiff-required",
      "projected-crs-required", "stable-tif-url-required"],
    links: []
  });
  assert.deepEqual(mapLayerLinks(item), []);
});

test("filename and an unqualified Point do not establish camera meaning", () => {
  const item = builtItem();
  item.id = "camera-photo.jpg";
  item.geometry = { type: "Point", coordinates: [4, 52] };
  const result = spatialCapabilities(item);
  assert.equal(result.geometryMeaning, "unknown");
  assert.equal(result.imageryDisplay.eligible, false);
  assert.ok(result.imageryDisplay.reasons.includes("point-geometry-is-not-an-imagery-layer"));
  assert.deepEqual(result.imageryDisplay.links, []);
});

test("non-displayable assets report conservative eligibility reasons", () => {
  const item = builtItem();
  item.assets.data.type = "image/tiff; application=geotiff";
  item.assets.data.href += "?sig=1";
  delete item.properties["proj:epsg"];
  const result = spatialCapabilities(item);
  assert.equal(result.imageryDisplay.eligible, false);
  assert.deepEqual(result.imageryDisplay.reasons, [
    "cloud-optimized-geotiff-required", "projected-crs-required", "stable-tif-url-required"
  ]);
  assert.deepEqual(result.imageryDisplay.links, []);
});

test("visual-role COG remains preferred over data and extracted raster geometry reports extent", () => {
  const item = builtItem();
  item.assets.visual = { href: "https://imagery.example.test/visual.tiff", type: COG, roles: ["visual"] };
  const result = spatialCapabilities(item, { geometrySource: "extracted", category: "imagery" });
  assert.equal(result.geometryMeaning, "coverage/extent");
  assert.deepEqual(result.imageryDisplay.links, [item.assets.visual.href]);
});

test("imported polygons have unknown meaning without changing legacy display eligibility", () => {
  const item = builtItem();
  for (const context of [undefined, { geometrySource: "imported" },
    { geometrySource: "imported", category: "imagery" }, { category: "imagery" }]) {
    const result = spatialCapabilities(item, context);
    assert.equal(result.geometryMeaning, "unknown");
    assert.equal(result.imageryDisplay.eligible, true);
    assert.deepEqual(result.imageryDisplay.links, mapLayerLinks(item));
  }
});

test("incomplete review items need neither acquisition time nor an asset URL to classify geometry", () => {
  const item = { geometry: { type: "Point", coordinates: [4, 52] }, properties: {},
    assets: { data: { type: "image/jpeg", roles: ["data"] } } };
  const result = spatialCapabilities(item, { geometrySource: "extracted", category: "photo" });
  assert.equal(result.geometryMeaning, "camera-location");
  assert.equal(result.imageryDisplay.eligible, false);
  assert.deepEqual(result.imageryDisplay.links, []);
  assert.ok(result.imageryDisplay.reasons.includes("asset-href-and-media-type-required"));
  assert.equal(spatialCapabilities({ ...item, geometry: null }).geometryMeaning, "unknown");
  assert.equal(spatialCapabilities({ ...item, geometry: null }).imageryDisplay.eligible, false);
});

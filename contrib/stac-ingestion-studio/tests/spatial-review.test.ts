import test from "node:test";
import assert from "node:assert/strict";
import { prepareSpatialReview, SPATIAL_REVIEW_LIMITS } from "../src/spatial-review.ts";

const square = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
const entry = (geometry: unknown, key = "a") => ({ key, item: { id: key, geometry } });
const signedArea = (ring: number[][]) => ring.slice(1).reduce((sum, p, i) => sum + ring[i][0] * p[1] - p[0] * ring[i][1], 0);

test("points retain WGS84 positions, ignore elevation and never copy asset metadata", () => {
  const items = [{ key: "photo", item: { id: "image", properties: { title: "<img src=x onerror=alert(1)>" },
    geometry: { type: "Point", coordinates: [24, 60, 120] }, assets: { data: { href: "https://private.invalid/image?secret=hidden" } } } }];
  const result = prepareSpatialReview(items);
  assert.deepEqual(result, { skipped: 0, features: [{ key: "photo", label: "<img src=x onerror=alert(1)>",
    geometry: { type: "point", longitude: 24, latitude: 60 } }] });
  assert.equal(JSON.stringify(result).includes("private.invalid"), false);
});

test("polygon shells and holes use ArcGIS winding without mutating input", () => {
  const hole = [[2, 2], [2, 4], [4, 4], [4, 2], [2, 2]];
  const geometry = { type: "Polygon", coordinates: [square, hole] };
  const original = JSON.stringify(geometry);
  const result = prepareSpatialReview([entry(geometry)]);
  assert.equal(result.skipped, 0);
  const converted = result.features[0].geometry;
  assert.equal(converted.type, "polygon");
  if (converted.type !== "polygon") return;
  assert.ok(signedArea(converted.rings[0]) < 0);
  assert.ok(signedArea(converted.rings[1]) > 0);
  assert.equal(JSON.stringify(geometry), original);
});

test("multipolygon shells each remain shells", () => {
  const result = prepareSpatialReview([entry({ type: "MultiPolygon", coordinates: [[square], [square.map(([x, y]) => [x + 30, y])]] })]);
  const converted = result.features[0].geometry;
  assert.equal(converted.type, "polygon");
  if (converted.type !== "polygon") return;
  assert.equal(converted.rings.length, 2);
  assert.ok(converted.rings.every(ring => signedArea(ring) < 0));
});

test("missing and unsupported geometry is omitted rather than invented from a bbox", () => {
  const items = [entry(null), entry({ type: "LineString", coordinates: [[0, 0], [1, 1]] }, "line"),
    { key: "bbox", item: { bbox: [0, 0, 1, 1] } }];
  assert.deepEqual(prepareSpatialReview(items), { features: [], skipped: 3 });
});

test("invalid points and polygon rings do not reach the SDK", () => {
  const bad = [
    { type: "Point", coordinates: [181, 0] }, { type: "Point", coordinates: [0, -91] },
    { type: "Point", coordinates: [NaN, 0] }, { type: "Point", coordinates: ["24", 60] },
    { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] },
    { type: "Polygon", coordinates: [[[0, 0], [1, 1], [2, 2], [0, 0]]] },
    { type: "Polygon", coordinates: [[[179, 0], [-179, 0], [-179, 1], [179, 1], [179, 0]]] }
  ];
  assert.deepEqual(prepareSpatialReview(bad.map((geometry, i) => entry(geometry, String(i)))), { features: [], skipped: bad.length });
});

test("item, vertex, duplicate-key and label bounds are enforced", () => {
  const items = Array.from({ length: SPATIAL_REVIEW_LIMITS.items + 1 }, (_, i) => entry({ type: "Point", coordinates: [0, 0] }, String(i)));
  assert.equal(prepareSpatialReview(items).features.length, SPATIAL_REVIEW_LIMITS.items);
  assert.equal(prepareSpatialReview(items).skipped, 1);
  assert.equal(prepareSpatialReview([items[0], items[0]]).skipped, 1);
  const longRing = Array.from({ length: SPATIAL_REVIEW_LIMITS.verticesPerItem + 1 }, () => [0, 0]);
  assert.equal(prepareSpatialReview([entry({ type: "Polygon", coordinates: [longRing] })]).skipped, 1);
  const manyRings = Array.from({ length: 2000 }, () => square);
  const largeItems = Array.from({ length: 6 }, (_, i) => entry({ type: "Polygon", coordinates: manyRings }, String(i)));
  assert.equal(prepareSpatialReview(largeItems).features.length, 5);
  assert.equal(prepareSpatialReview(largeItems).skipped, 1);
  const result = prepareSpatialReview([{ key: "a", item: { geometry: { type: "Point", coordinates: [0, 0] }, properties: { title: "x".repeat(1000) } } }]);
  assert.equal(result.features[0].label.length, 300);
});

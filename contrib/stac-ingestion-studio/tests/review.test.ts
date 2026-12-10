import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAcquisitionTime, draftReviewItem, reviewIssues, reviewItems } from "../src/review.ts";
import { manualDraft, samples } from "../src/domain.ts";

test("review filters distinguish ready items without altering collection order or contents", () => {
  const drafts = samples();
  const ready = reviewItems(drafts, "reviewed-imagery", "ready");
  const attention = reviewItems(drafts, "reviewed-imagery", "attention");
  assert.ok(ready.length);
  assert.ok(attention.length);
  assert.equal(ready.length + attention.length, drafts.length);
  assert.deepEqual(reviewItems(drafts, "reviewed-imagery", "all"), drafts);
  assert.deepEqual(reviewItems(drafts, "", "ready"), []);
});

test("bulk acquisition edits validate before mutating and affect only selected items", () => {
  const drafts = samples();
  const keys = new Set([drafts[1].key]);
  const before = structuredClone(drafts);
  assert.throws(() => applyAcquisitionTime(drafts, keys, "2024-06-08"), /valid acquisition time/);
  assert.throws(() => applyAcquisitionTime(drafts, new Set(["missing"]), "2024-06-08T10:46:31Z"), /selection changed/);
  assert.throws(() => applyAcquisitionTime(drafts, new Set(), "2024-06-08T10:46:31Z"), /Select at least/);
  assert.deepEqual(drafts, before);
  assert.equal(applyAcquisitionTime(drafts, keys, "2024-06-08T10:46:31Z"), 1);
  assert.deepEqual(drafts[0], before[0]);
  assert.equal(drafts[1].datetime, "2024-06-08T10:46:31Z");
  assert.deepEqual(drafts[1].original, before[1].original);
});

test("incomplete drafts can be spatially reviewed without inventing coverage or exporting them", () => {
  const draft = manualDraft();
  assert.equal(draftReviewItem(draft).geometry, null);
  draft.bbox = [4, 52, 5, 53];
  assert.equal((draftReviewItem(draft).geometry as { type: string }).type, "Polygon");
  draft.original = { geometry: { type: "Point", coordinates: [4, 52] }, properties: { "oi:camera_heading": 90 } };
  draft.bbox = [4, 52, 4, 52];
  assert.deepEqual(draftReviewItem(draft).geometry, draft.original.geometry);
  assert.deepEqual(draft.original.properties, { "oi:camera_heading": 90 });
});

test("ready filtering explains the existing source thumbnail prerequisite instead of silently disabling publish", () => {
  const drafts = samples().slice(0, 1);
  drafts[0].origin = { sourceId: "source", sourceKind: "s3", path: "scene.tif", modified: 0, size: 10 };
  assert.match(reviewIssues(drafts[0], "reviewed-imagery", drafts).join(" "), /source thumbnail is required/);
  assert.deepEqual(reviewItems(drafts, "reviewed-imagery", "ready"), []);
  drafts[0].origin.sourceThumbnailPath = "thumbnails/scene_thumbnail.png";
  assert.deepEqual(reviewItems(drafts, "reviewed-imagery", "ready"), drafts);
});

test("vector and oriented-image layer drafts do not require a separate source thumbnail", () => {
  const drafts = samples().slice(0, 1);
  drafts[0].origin = { sourceId: "source", sourceKind: "server", path: "dataset.gpkg", modified: 0, size: 10,
    productKey: "dataset.gpkg" };
  drafts[0].original = { properties: { "studio:source_layer": "oriented_images" } };
  assert.doesNotMatch(reviewIssues(drafts[0], "reviewed-imagery", drafts).join(" "), /source thumbnail is required/);
});

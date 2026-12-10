import { draftBounds, isObject, issues, polygon, validateBbox, validDatetime, type Draft, type JsonObject } from "./domain.ts";
import { spatialCapabilities } from "../server/spatial-capabilities.mjs";
import { reviewedProperties } from "./descriptive-metadata.ts";

export type ReviewFilter = "all" | "attention" | "ready";

export function reviewIssues(draft: Draft, collection: string, drafts: Draft[]): string[] {
  const problems = issues(draft, collection, drafts);
  const layerItem = isObject(draft.original?.properties) && typeof draft.original.properties["studio:source_layer"] === "string";
  if (draft.origin?.sourceKind && !layerItem && !draft.origin.sourceThumbnailPath && !draft.metadata?.thumbnail
    && !(isObject(draft.original?.assets) && isObject(draft.original.assets.thumbnail)))
    problems.push("A source thumbnail is required for publishing. Refresh the source and re-extract this item to generate a preview.");
  return problems;
}

export function reviewItems(drafts: Draft[], collection: string, filter: ReviewFilter, search = ""): Draft[] {
  const query = search.trim().toLocaleLowerCase();
  return drafts.filter(draft => (!query || [draft.title, draft.id, draft.filename].some(text => text.toLocaleLowerCase().includes(query)))
    && (filter === "all" || (reviewIssues(draft, collection, drafts).length === 0) === (filter === "ready")));
}

export function applyAcquisitionTime(drafts: Draft[], keys: ReadonlySet<string>, datetime: string): number {
  if (!keys.size) throw new Error("Select at least one item.");
  if (!validDatetime(datetime)) throw new Error("Enter a valid acquisition time in UTC, for example 2024-06-08T10:46:31.123Z.");
  const selected = drafts.filter(draft => keys.has(draft.key));
  if (selected.length !== keys.size) throw new Error("The selection changed. Select the items again.");
  for (const draft of selected) draft.datetime = datetime;
  return selected.length;
}

// Spatial review must work before dates, IDs and data URLs are ready for export.
export function draftReviewItem(draft: Draft): JsonObject {
  const bbox = draftBounds(draft);
  const geometry = draft.original?.geometry || draft.metadata?.geometry || (validateBbox(bbox) ? polygon(bbox) : null);
  const originalAssets = isObject(draft.original?.assets) ? draft.original.assets : {};
  const assets = { ...originalAssets };
  const stored = assets[draft.assetKey];
  const primary = isObject(stored) ? stored : draft.metadata?.asset || {};
  assets[draft.assetKey] = { ...primary, href: draft.href };
  return {
    type: "Feature", id: draft.id, geometry, bbox,
    properties: {
      ...reviewedProperties(draft),
      title: draft.title, datetime: draft.datetime || null
    },
    assets
  };
}

export function draftCapabilities(draft: Draft) {
  const item = draftReviewItem(draft);
  const geometrySource = draft.original?.geometry ? "imported" : draft.metadata?.geometry ? "extracted" : "manual";
  const capability = spatialCapabilities(item, { geometrySource, category: draft.metadata?.category });
  const label = capability.geometryMeaning === "camera-location" ? "Camera location, not a footprint"
    : capability.geometryMeaning === "coverage/extent" ? "Coverage extent, not a confirmed footprint"
      : item.geometry ? "Source geometry; spatial meaning unconfirmed" : "Location missing";
  return { ...capability, label };
}

import { descriptiveMetadata, reviewedProperties } from "./descriptive-metadata.ts";

export type Bbox = [number, number, number, number];
export type BoundsInput = [string, string, string, string];
export type JsonObject = { [key: string]: unknown };
export const MAX_COLLECTION_ITEMS = 500;
export interface Thumbnail {
  data: string;
  width: number;
  height: number;
  method: string;
  href?: string;
}
export function thumbnail(value: unknown): Thumbnail {
  if (!isObject(value) || typeof value.data !== "string" || value.data.length > 409600
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.data)
    || typeof value.width !== "number" || typeof value.height !== "number"
    || !Number.isInteger(value.width) || !Number.isInteger(value.height)
    || Math.min(value.width, value.height) < 1 || Math.max(value.width, value.height) > 256
    || typeof value.method !== "string" || !value.method || value.method.length > 500
    || value.href !== undefined && (typeof value.href !== "string" || !!validateUrl(value.href)))
    throw new Error("Invalid generated thumbnail.");
  const bytes = Uint8Array.from(atob(value.data), c => c.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  if (bytes.length < 45 || bytes.slice(0, 8).join() !== "137,80,78,71,13,10,26,10"
    || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452
    || header.getUint32(16) !== value.width || header.getUint32(20) !== value.height)
    throw new Error("Invalid generated PNG dimensions or signature.");
  return { data: value.data, width: value.width, height: value.height, method: value.method,
    ...(typeof value.href === "string" ? { href: value.href } : {}) };
}
export interface ExtractedMetadata {
  version: 1;
  category: "imagery" | "photo" | "video" | "lidar";
  geometry: JsonObject | null;
  bbox: Bbox | null;
  properties: JsonObject;
  asset: JsonObject;
  extensions: string[];
  facts: string[];
  warnings: string[];
  missing: string[];
  thumbnail?: Thumbnail;
}
export interface Draft {
  key: string;
  id: string;
  title: string;
  datetime: string;
  href: string;
  assetKey: string;
  bbox: Bbox | null;
  boundsInput?: BoundsInput;
  source: "sample" | "geotiff" | "stac" | "manual" | "extracted";
  filename: string;
  facts: string[];
  warnings: string[];
  original?: JsonObject;
  metadata?: ExtractedMetadata;
  descriptive?: JsonObject;
  previews?: string[];
  origin?: {
    sourceId: string;
    path: string;
    size: number;
    modified: number;
    etag?: string;
    productKey?: string;
    sourceKind?: "azure" | "s3" | "server";
    sourceLocation?: string;
    sourceAssetBase?: string;
    sourceTargetId?: string;
    sourceUsername?: string;
    sourceThumbnailPath?: string;
    sourceThumbnailHref?: string;
  };
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasTechnicalMetadata(properties: unknown, assets: unknown): boolean {
  const technical = /^(proj:|raster:|eo:|pc:|video:|oi:|gsd$|studio:(camera|image|video|duration))/;
  return [properties, ...Object.values(isObject(assets) ? assets : {})]
    .some(value => isObject(value) && Object.keys(value).some(key => technical.test(key)));
}

export function validateUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname) return "Use a stable HTTPS asset URL.";
    if (url.username || url.password || url.hash) return "Remove credentials and fragments from the URL.";
    if ([...url.searchParams.keys()].some(k => /^(sig|token|access_token|api[-_]?key|key|subscription-key|se|sp|sv|x-amz-.+|x-goog-.+)$/i.test(k)))
      return "Do not export signed URLs or access tokens. Use a stable asset URL.";
    return null;
  } catch { return "Enter a complete HTTPS asset URL."; }
}

export function validDatetime(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function validateBbox(b: unknown): b is Bbox {
  return Array.isArray(b) && b.length === 4 && b.every(v => typeof v === "number" && Number.isFinite(v))
    && b[0] >= -180 && b[2] <= 180 && b[1] >= -90 && b[3] <= 90
    && b[0] < b[2] && b[1] < b[3] && b[2] - b[0] <= 180;
}

function coordinate(value: string): number {
  const text = value.trim().replace(/^−/, "-");
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

export function boundsFromInput(values: BoundsInput): Bbox | null {
  const numbers = values.map(coordinate);
  return validateBbox(numbers) ? numbers : null;
}

export function draftBounds(draft: Draft): Bbox | null {
  return !lockedGeometry(draft) && draft.boundsInput ? boundsFromInput(draft.boundsInput) : draft.bbox;
}
export function lockedGeometry(draft: Draft): boolean { return !!(draft.original?.geometry || draft.metadata?.geometry); }

function boundsIssue(draft: Draft): string {
  const inputs = !lockedGeometry(draft) && draft.boundsInput;
  if (inputs) {
    const names = ["West longitude", "South latitude", "East longitude", "North latitude"];
    for (const [i, value] of inputs.entries()) {
      const limit = i % 2 === 0 ? 180 : 90;
      const n = coordinate(value);
      if (value.trim() && (!Number.isFinite(n) || Math.abs(n) > limit))
        return `${names[i]} must be a decimal number between -${limit} and ${limit} degrees. Check the source coordinates.`;
    }
    if (inputs.every(value => value.trim()))
      return "West must be less than east and south less than north. Longitude spans over 180 degrees and antimeridian crossings are not supported.";
  }
  return "Enter verified WGS84 bounds in west, south, east, north order (decimal degrees). Longitude: -180 to 180; latitude: -90 to 90.";
}

export function polygon(b: Bbox) {
  return { type: "Polygon", coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] };
}

function validGeometry(geometry: unknown, bbox: Bbox): boolean {
  if (!isObject(geometry) || !Array.isArray(geometry.coordinates)) return false;
  if (geometry.type === "Point") {
    const p = geometry.coordinates;
    return p.length >= 2 && p.every(v => typeof v === "number" && Number.isFinite(v))
      && p[0] === bbox[0] && p[0] === bbox[2] && p[1] === bbox[1] && p[1] === bbox[3];
  }
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates]
    : geometry.type === "MultiPolygon" ? geometry.coordinates : [];
  return polygons.length > 0 && polygons.every(p => Array.isArray(p) && p.length > 0 && p.every(ring =>
    Array.isArray(ring) && ring.length >= 4
    && ring.every(pos => Array.isArray(pos) && pos.length >= 2
      && pos.every(v => typeof v === "number" && Number.isFinite(v))
      && pos[0] >= bbox[0] - 1e-7 && pos[0] <= bbox[2] + 1e-7
      && pos[1] >= bbox[1] - 1e-7 && pos[1] <= bbox[3] + 1e-7)
    && JSON.stringify(ring[0]) === JSON.stringify(ring.at(-1))
  ));
}
function itemBounds(b: unknown, geometry: unknown): b is Bbox {
  if (validateBbox(b)) return true;
  return isObject(geometry) && geometry.type === "Point" && Array.isArray(b) && b.length === 4
    && b.every(v => typeof v === "number" && Number.isFinite(v))
    && b[0] >= -180 && b[2] <= 180 && b[1] >= -90 && b[3] <= 90
    && b[0] === b[2] && b[1] === b[3];
}
function finiteJson(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(finiteJson);
  if (isObject(value)) return Object.values(value).every(finiteJson);
  return value === null || typeof value === "string" || typeof value === "boolean";
}

function sensitiveUrl(value: unknown): boolean {
  if (typeof value === "string" && /^https?:\/\//i.test(value)) return validateUrl(value) !== null;
  if (Array.isArray(value)) return value.some(sensitiveUrl);
  if (isObject(value)) return Object.values(value).some(sensitiveUrl);
  return false;
}
export function extractedMetadata(value: unknown): ExtractedMetadata {
  if (!isObject(value) || value.version !== 1 || !["imagery", "photo", "video", "lidar"].includes(String(value.category))
    || !isObject(value.properties) || !isObject(value.asset)
    || !["extensions", "facts", "warnings", "missing"].every(key => Array.isArray(value[key])
      && value[key].every(entry => typeof entry === "string" && entry.length <= 4000))
    || !finiteJson(value) || sensitiveUrl(value) || JSON.stringify(value).length > 1024 * 1024)
    throw new Error("Invalid extraction metadata report.");
  if (value.geometry !== null && (!itemBounds(value.bbox, value.geometry) || !validGeometry(value.geometry, value.bbox)))
    throw new Error("Extractor returned unsupported geographic geometry.");
  if (value.geometry === null && value.bbox !== null) throw new Error("Extraction bounds require geometry.");
  if (Object.keys(value.properties).some(key => !/^(datetime|(?:proj|pc|oi|video|studio):[a-zA-Z0-9_]+)$/.test(key))
    || Object.keys(value.asset).some(key => !/^(type|roles|(?:raster|file):[a-zA-Z0-9_]+)$/.test(key))
    || typeof value.asset.type !== "string" || !Array.isArray(value.asset.roles)
    || value.asset.roles.some(role => role !== "data")
    || value.properties.datetime !== undefined && (typeof value.properties.datetime !== "string" || !validDatetime(value.properties.datetime)))
    throw new Error("Extractor returned unsupported properties or asset fields.");
  function texts(list: unknown): string[] {
    if (!Array.isArray(list) || !list.every((entry): entry is string => typeof entry === "string"))
      throw new Error("Invalid extraction text list.");
    return list;
  }
  const extensions = texts(value.extensions);
  for (const uri of extensions) {
    if (!/^https:\/\/stac-extensions\.github\.io\/[a-z-]+\/v[\d.]+\/schema\.json$/.test(uri))
      throw new Error("Extractor returned an unapproved extension schema.");
  }
  const category = value.category;
  if (category !== "imagery" && category !== "photo" && category !== "video" && category !== "lidar")
    throw new Error("Unsupported extraction category.");
  return structuredClone({
    version: 1, category, properties: value.properties, asset: value.asset, extensions,
    geometry: isObject(value.geometry) ? value.geometry : null,
    bbox: itemBounds(value.bbox, value.geometry) ? value.bbox : null,
    facts: texts(value.facts), warnings: texts(value.warnings), missing: texts(value.missing),
    ...(value.thumbnail !== undefined ? { thumbnail: thumbnail(value.thumbnail) } : {})
  });
}
export function extractedDraft(value: unknown, filename: string): Draft {
  const metadata = extractedMetadata(value);
  const title = filename.split("/").at(-1)!.replace(/\.[^.]+$/, "");
  return {
    key: crypto.randomUUID(), id: title.replace(/[^A-Za-z0-9_.-]/g, "-"), title,
    datetime: typeof metadata.properties.datetime === "string" ? metadata.properties.datetime : "",
    href: "", assetKey: "data", bbox: metadata.bbox, source: "extracted", filename, metadata,
    facts: [`${metadata.category} metadata extracted by the local worker`, ...metadata.facts,
      `${Object.keys(metadata.properties).length} metadata properties retained in STAC`],
    warnings: [...metadata.warnings, ...metadata.missing.map(field => `Missing: ${field}.`),
      "Supply a stable HTTPS data URL. Temporary extraction does not host or publish the file.",
      "Full extension-schema and consumer compatibility validation still need review."]
  };
}

export function importItems(document: unknown, filename: string): Draft[] {
  if (!isObject(document)) throw new Error("Expected a STAC Item or FeatureCollection JSON object.");
  const items = document.type === "FeatureCollection" ? document.features : [document];
  if (!Array.isArray(items) || !items.length || items.length > MAX_COLLECTION_ITEMS)
    throw new Error(`Import 1-${MAX_COLLECTION_ITEMS} STAC items per collection.`);
  return items.map((item, i) => {
    if (!isObject(item) || item.type !== "Feature" || !["1.0.0", "1.1.0"].includes(String(item.stac_version))
      || typeof item.id !== "string" || !isObject(item.properties) || !isObject(item.assets))
      throw new Error(`Entry ${i + 1}: expected a STAC 1.0/1.1 Item, not a collection definition.`);
    const hasGeometry = item.geometry !== null;
    if (hasGeometry && (!itemBounds(item.bbox, item.geometry) || !validGeometry(item.geometry, item.bbox))
      || !hasGeometry && item.bbox !== undefined && item.bbox !== null)
      throw new Error(`Entry ${i + 1}: geometry must be null without bounds, or a supported Point/Polygon/MultiPolygon inside valid WGS84 bounds.`);
    if (sensitiveUrl(item)) throw new Error(`Entry ${i + 1}: remove credential-bearing or non-HTTPS URLs before importing.`);
    const assets = Object.entries(item.assets);
    if (!assets.length || assets.some(([, a]) => !isObject(a) || typeof a.href !== "string" || validateUrl(a.href)))
      throw new Error(`Entry ${i + 1}: every asset needs a stable HTTPS URL.`);
    const selected = assets.find(([, a]) => isObject(a) && Array.isArray(a.roles) && a.roles.includes("data")) || assets[0];
    const asset = selected[1];
    if (!isObject(asset) || typeof asset.href !== "string") throw new Error("Asset URL missing.");
    const datetime = typeof item.properties.datetime === "string" ? item.properties.datetime : "";
    return {
      key: crypto.randomUUID(), id: item.id, title: typeof item.properties.title === "string" ? item.properties.title : item.id,
      datetime, href: asset.href, assetKey: selected[0],
      bbox: Array.isArray(item.bbox) ? [...item.bbox] as Bbox : null, source: "stac", filename,
      original: structuredClone(item), facts: [`${assets.length} asset references`, hasGeometry ? "Source geometry retained" : "No geometry supplied by the source"],
      warnings: ["Asset access and extension schemas have not been verified.", ...(!datetime
        && item.properties.start_datetime && item.properties.end_datetime ? ["Source acquisition interval retained; no representative instant is invented."] : [])]
    };
  });
}

export function issues(draft: Draft, collection: string, all: Draft[]): string[] {
  const errors: string[] = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,24}$/.test(collection)) errors.push("Collection ID: use letters, numbers, hyphens or underscores (maximum 25 for Geoportal item ingestion).");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(draft.id)) errors.push("Item ID: use 1-160 letters, numbers, dots, hyphens or underscores.");
  if (all.some(other => other.key !== draft.key && other.id === draft.id)) errors.push("Item ID must be unique within this batch.");
  if (!draft.title.trim()) errors.push("Add a descriptive title.");
  const props = isObject(draft.original?.properties) ? draft.original.properties : {};
  const interval = !draft.datetime && props.datetime === null
    && typeof props.start_datetime === "string" && validDatetime(props.start_datetime)
    && typeof props.end_datetime === "string" && validDatetime(props.end_datetime)
    && Date.parse(props.start_datetime) <= Date.parse(props.end_datetime);
  if (!validDatetime(draft.datetime) && !interval) errors.push("Enter a valid acquisition time in UTC, e.g. 2024-06-08T10:46:31.123Z.");
  if (!itemBounds(draftBounds(draft), draft.original?.geometry || draft.metadata?.geometry))
    errors.push(boundsIssue(draft));
  const urlError = validateUrl(draft.href);
  if (urlError) errors.push(urlError);
  return errors;
}

export function stacFilename(drafts: Draft[], collection: string, kind: "collection" | "items"): string {
  return `${collection}${drafts.some(d => d.source === "sample") ? "-sample" : ""}-stac-${kind}.json`;
}

function collectionHref(drafts: Draft[], collection: string, catalog?: string): string {
  if (catalog === undefined) return `./${stacFilename(drafts, collection, "collection")}`;
  if (validateUrl(catalog) || new URL(catalog).search) throw new Error("Enter a stable HTTPS catalog URL without query parameters.");
  return `${catalog.replace(/\/+$/, "")}/collections/${encodeURIComponent(collection)}`;
}

function itemDocument(draft: Draft, collection: string, href: string): JsonObject {
  const bbox = draftBounds(draft);
  if (issues(draft, collection, [draft]).length || !bbox) throw new Error("Resolve item metadata errors before exporting.");
  const original = draft.original ? structuredClone(draft.original) : {};
  const props = reviewedProperties(draft);
  const assets = isObject(original.assets) ? original.assets : draft.metadata ? { [draft.assetKey]: draft.metadata.asset } : {};
  const selectedAsset = assets[draft.assetKey];
  const oldAsset = isObject(selectedAsset) ? selectedAsset : {};
  const links = Array.isArray(original.links) ? original.links.filter(link =>
    isObject(link) && !["self", "root", "parent", "collection"].includes(String(link.rel))
  ) : [];
  return {
    ...original, type: "Feature", stac_version: original.stac_version || "1.0.0",
    stac_extensions: original.stac_extensions || draft.metadata?.extensions || [], id: draft.id, collection,
    bbox: [...bbox], geometry: original.geometry || draft.metadata?.geometry || polygon(bbox),
    properties: {
      ...props, title: draft.title.trim(), datetime: draft.datetime || null,
      ...(draft.metadata ? { "studio:extraction_facts": draft.metadata.facts,
        "studio:extraction_warnings": draft.metadata.warnings, "studio:missing_metadata": draft.metadata.missing } : {}),
      ...(!draft.original && props.description === undefined ? { description: draft.source === "sample"
        ? "Illustrative sample metadata only. Asset URLs do not point to real imagery."
        : draft.metadata ? [
          `${draft.title.trim()}: extracted ${draft.metadata.category} metadata.`,
          ...draft.metadata.facts, ...draft.metadata.warnings,
          ...draft.metadata.missing.map(field => `Not supplied: ${field}.`)
        ].join(" ")
          : "Draft metadata. Geometry is a bounding envelope, not a valid-data footprint." } : {}),
      ...(draft.descriptive ? descriptiveMetadata(draft.descriptive) : {}),
      ...(draft.source === "sample" ? { "studio:sample": true } : {})
    },
    assets: { ...assets, ...Object.fromEntries((draft.previews || []).map((href, index) => [index ? `preview-${index + 1}` : "preview", {
      href, type: /\.png$/i.test(new URL(href).pathname) ? "image/png" : /\.webp$/i.test(new URL(href).pathname) ? "image/webp" : "image/jpeg",
      roles: ["overview"], title: "Provider preview"
    }])), ...(isObject(assets.thumbnail) ? {} : draft.origin?.sourceThumbnailHref ? { thumbnail: {
      href: draft.origin.sourceThumbnailHref,
      type: /\.png$/i.test(new URL(draft.origin.sourceThumbnailHref).pathname) ? "image/png" : /\.webp$/i.test(new URL(draft.origin.sourceThumbnailHref).pathname) ? "image/webp" : "image/jpeg",
      roles: ["thumbnail"], title: "Source thumbnail"
    } } : draft.metadata?.thumbnail?.href ? { thumbnail: {
      href: draft.metadata.thumbnail.href, type: "image/png", roles: ["thumbnail"], title: draft.metadata.thumbnail.method
    } } : {}), [draft.assetKey]: {
      ...(!draft.original ? { type: "image/tiff; application=geotiff", roles: ["data"] } : {}),
      ...oldAsset, href: draft.href
    } },
    links: [...links, { rel: "collection", href, type: "application/json" }]
  };
}

export function buildItem(draft: Draft, collection: string, catalog?: string): JsonObject {
  return itemDocument(draft, collection, collectionHref([draft], collection, catalog));
}

export function exportBatch(drafts: Draft[], collection: string, catalog?: string) {
  if (!drafts.length || drafts.some(d => issues(d, collection, drafts).length)) throw new Error("The batch still has metadata errors.");
  const href = collectionHref(drafts, collection, catalog);
  return { type: "FeatureCollection", features: drafts.map(d => itemDocument(d, collection, href)), links: [] };
}

export function exportStaticCatalog(drafts: Draft[], collection: string): Record<string, JsonObject> {
  const batch = exportBatch(drafts, collection);
  const definition = exportCollection(drafts, collection);
  const files: Record<string, JsonObject> = {};
  const itemLinks = batch.features.map((item, index) => {
    const path = `items/${String(index + 1).padStart(6, "0")}.json`;
    const links = Array.isArray(item.links) ? item.links.filter(link =>
      isObject(link) && link.rel !== "collection") : [];
    files[path] = {
      ...item,
      links: [...links,
        { rel: "root", href: "../catalog.json", type: "application/json" },
        { rel: "parent", href: "../collection.json", type: "application/json" },
        { rel: "collection", href: "../collection.json", type: "application/json" }]
    };
    return { rel: "item", href: `./${path}`, type: "application/geo+json" };
  });
  files["collection.json"] = {
    ...definition,
    links: [
      { rel: "root", href: "./catalog.json", type: "application/json" },
      { rel: "parent", href: "./catalog.json", type: "application/json" },
      ...itemLinks
    ]
  };
  files["catalog.json"] = {
    type: "Catalog", stac_version: "1.1.0", id: collection,
    title: definition.title, description: definition.description,
    links: [{ rel: "child", href: "./collection.json", type: "application/json" }]
  };
  return files;
}

export function exportCollection(drafts: Draft[], collection: string, catalog?: string) {
  const batch = exportBatch(drafts, collection, catalog);
  const properties = batch.features.map(item => isObject(item.properties) ? item.properties : {});
  const licenses = properties.map(props => typeof props.license === "string" && props.license.trim() ? props.license.trim() : null);
  const commonLicense = licenses[0] && licenses.every(license => license === licenses[0]) ? licenses[0] : null;
  const providers = [...new Map(properties.flatMap(props => Array.isArray(props.providers) ? props.providers : [])
    .filter(isObject).map(provider => [JSON.stringify(provider), structuredClone(provider)])).values()];
  const keywords = [...new Set(properties.flatMap(props => Array.isArray(props.keywords) ? props.keywords : [])
    .filter((keyword): keyword is string => typeof keyword === "string"))];
  const boxes = drafts.map(draft => {
    const bbox = draftBounds(draft);
    if (!bbox) throw new Error("Collection extent requires valid item bounds.");
    return bbox;
  });
  const times = batch.features.flatMap(item => {
    const props = isObject(item.properties) ? item.properties : {};
    return [props.datetime, props.start_datetime, props.end_datetime]
      .filter((value): value is string => typeof value === "string" && validDatetime(value))
      .map(value => new Date(value).valueOf());
  });
  const root = catalog?.replace(/\/+$/, "");
  return {
    type: "Collection", stac_version: "1.1.0", id: collection, title: collection,
    description: [
      `Imagery metadata for ${drafts.length} item${drafts.length === 1 ? "" : "s"}: ${drafts.map(d => d.title.trim()).join("; ")}.`,
      commonLicense ? `Reviewed item license: ${commonLicense}.`
        : licenses.every(license => license === null) && !providers.length
          ? "Draft collection. Licensing and provider information have not been supplied; no usage rights are granted."
          : "Item licensing is missing or differs. Consult each item's rights; no usage rights are granted by this collection.",
      ...(drafts.some(d => d.source === "sample") ? ["Contains illustrative sample metadata with non-working imagery URLs."] : [])
    ].join(" "),
    license: commonLicense || "other",
    providers,
    ...(keywords.length ? { keywords } : {}),
    assets: Object.fromEntries(drafts.map((draft, index) => {
      const itemAssets = batch.features[index].assets;
      const selectedAsset = isObject(itemAssets) ? itemAssets[draft.assetKey] : undefined;
      const asset = isObject(selectedAsset) ? selectedAsset : {};
      return [draft.id, {
        href: draft.href, title: draft.title.trim(), datetime: draft.datetime,
        ...(typeof asset.type === "string" ? { type: asset.type } : {}),
        ...(Array.isArray(asset.roles) && asset.roles.every(role => typeof role === "string") ? { roles: [...asset.roles] } : {})
      }];
    })),
    extent: {
      spatial: { bbox: [[
        Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])),
        Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))
      ]] },
      temporal: { interval: [[new Date(Math.min(...times)).toISOString(), new Date(Math.max(...times)).toISOString()]] }
    },
    links: root === undefined ? [] : [
      { rel: "self", href: `${root}/collections/${encodeURIComponent(collection)}`, type: "application/json" },
      { rel: "root", href: root, type: "application/json" },
      { rel: "items", href: `${root}/collections/${encodeURIComponent(collection)}/items`, type: "application/geo+json" }
    ]
  };
}

export function manualDraft(): Draft {
  return { key: crypto.randomUUID(), id: "", title: "", datetime: "", href: "", bbox: null, assetKey: "data",
    source: "manual", filename: "Manual entry", facts: ["No remote file fetched"],
    warnings: ["Values are supplied by you. Asset accessibility and raster contents are not checked."] };
}

export function samples(): Draft[] {
  return [0, 1].map(i => ({
    key: crypto.randomUUID(), id: `demo-sentinel-${i + 1}`, title: ["Amsterdam - sample scene A", "Amsterdam - sample scene B"][i],
    datetime: i ? "" : "2024-06-08T10:46:31Z", href: `https://example.invalid/imagery/demo-scene-${i + 1}.tif`,
    bbox: i ? [4.8, 52.2, 5.05, 52.45] : [4.6, 52.2, 4.85, 52.45],
    assetKey: "visual", source: "sample", filename: `demo-scene-${i + 1}.tif`,
    facts: ["Illustrative Sentinel-style metadata", "No image files loaded"],
    warnings: ["Sample only: these asset URLs do not resolve. Replace all values for a real dataset."]
  }));
}

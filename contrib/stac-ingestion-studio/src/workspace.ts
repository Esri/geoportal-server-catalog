import { MAX_COLLECTION_ITEMS, boundsFromInput, extractedMetadata, importItems, isObject, lockedGeometry, validateUrl, type Draft } from "./domain.ts";
import { parseBlobLocation } from "./blob-location.ts";
import { assetGroupIds } from "./asset-policy.ts";
import { descriptiveMetadata } from "./descriptive-metadata.ts";

export const WORKSPACE_KEY = "stac-studio.workspace.v1";
export const MAX_CLOUD_INVENTORY = 50000;
export const SOURCE_KINDS = ["device", "azure", "s3", "server", "stac"] as const;
export type SourceKind = typeof SOURCE_KINDS[number];
export interface InventoryFile {
  path: string;
  size: number;
  modified: number;
  etag?: string;
  previews?: string[];
}
export interface PersonalBlobSettings { tenantId: string; clientId: string }
export function personalBlobSettings(value: unknown): PersonalBlobSettings {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!isObject(value) || typeof value.tenantId !== "string" || !guid.test(value.tenantId)
    || typeof value.clientId !== "string" || !guid.test(value.clientId)
    || Object.keys(value).some(key => !["tenantId", "clientId"].includes(key)))
    throw new Error("Personal Blob sources require public tenant/client UUIDs only. No secret is needed.");
  return { tenantId: value.tenantId, clientId: value.clientId };
}
function filenameTimezone(value: unknown): "UTC" | undefined {
  if (value === undefined) return undefined;
  if (value !== "UTC") throw new Error("Filename timezone must be UTC when configured.");
  return value;
}
export interface Source {
  id: string;
  name: string;
  kind: SourceKind;
  location: string;
  assetBase: string;
  inventory: InventoryFile[];
  personalBlob?: PersonalBlobSettings;
  filenameTimezone?: "UTC";
  registeredAccount?: string;
  registeredId?: string;
}
export interface Workspace {
  version: 1;
  sources: Source[];
  drafts: Draft[];
  collection: string;
  catalog: string;
  canonicalAssets?: boolean;
  browserAssets?: boolean;
  assetGroups?: string[];
  assetGroupAccount?: string;
}

export function removeSourceAndDrafts(workspace: Workspace, sourceId: string): Workspace {
  if (!workspace.sources.some(source => source.id === sourceId)) throw new Error("This source is no longer available.");
  return {
    ...workspace,
    sources: workspace.sources.filter(source => source.id !== sourceId),
    drafts: workspace.drafts.filter(draft => draft.origin?.sourceId !== sourceId)
  };
}

export function sourceKind(value: unknown): SourceKind {
  if (typeof value !== "string" || !SOURCE_KINDS.some(kind => kind === value))
    throw new Error("Select a supported source type.");
  return value as SourceKind;
}

export function assetBaseError(value: string): string | null {
  if (!value) return null;
  return validateUrl(value) || (new URL(value).search ? "Asset base URL must not have query parameters." : null);
}

export function validateSource(source: Source): void {
  sourceKind(source.kind);
  if (source.filenameTimezone !== undefined && source.filenameTimezone !== "UTC")
    throw new Error("Filename timezone must be UTC when configured.");
  if (source.registeredAccount !== undefined || source.registeredId !== undefined) {
    if (source.kind === "device" || typeof source.registeredAccount !== "string" || !source.registeredAccount
      || source.registeredAccount.length > 2500 || typeof source.registeredId !== "string"
      || !source.registeredId || source.registeredId.length > 100)
      throw new Error("Invalid account source registration.");
  }
  if (!source.id || !source.name.trim() || source.name.length > 100)
    throw new Error("Give the source a name of 1-100 characters.");
  if (!source.location.trim() || source.location.length > 2000)
    throw new Error("A source location is required (maximum 2,000 characters).");
  const error = assetBaseError(source.assetBase);
  if (error) throw new Error(error);
  if (source.kind === "azure") {
    parseBlobLocation(source.location);
  }
  if (source.personalBlob !== undefined) {
    if (source.kind !== "azure") throw new Error("Only Azure sources can use a personal Blob connection.");
    personalBlobSettings(source.personalBlob);
  }
  if (source.kind === "s3" && !/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^?#@\\]*)?$/.test(source.location))
    throw new Error("Use s3://bucket/optional-prefix without credentials or query parameters.");
  if (source.kind === "server" && !/^(\/|[A-Za-z]:\\|\\\\)/.test(source.location))
    throw new Error("Enter an absolute server path or UNC share. This does not grant access.");
  if (source.kind === "stac" && validateUrl(source.location))
    throw new Error("Enter a stable public HTTPS STAC catalog, collection or API items URL.");
  const maximum = source.kind === "s3" || source.kind === "azure" ? MAX_CLOUD_INVENTORY : 500;
  if (source.inventory.length > maximum)
    throw new Error(`The loaded inventory exceeds ${maximum.toLocaleString()} files. Refresh the source to release loaded folders.`);
}

export function safePath(path: string): boolean {
  return !!path && path.length <= 2000 && !path.startsWith("/") && !path.includes("\\")
    && !/[\u0000-\u001f]/.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export function fileRecord(file: File, path = file.name): InventoryFile {
  if (!safePath(path)) throw new Error(`Unsupported relative file path: ${path}`);
  return { path, size: file.size, modified: file.lastModified };
}

export function sameFile(a: InventoryFile, b: InventoryFile): boolean {
  return a.path === b.path && a.size === b.size && a.modified === b.modified && a.etag === b.etag;
}

export function mergeInventory(existing: InventoryFile[], incoming: InventoryFile[]) {
  const records = new Map(existing.map(file => [file.path, file]));
  let added = 0, changed = 0, unchanged = 0;
  for (const file of incoming) {
    const previous = records.get(file.path);
    if (!previous) added++;
    else if (sameFile(previous, file)) unchanged++;
    else changed++;
    records.set(file.path, file);
  }
  if (records.size > 500) throw new Error("Inventory limit is 500 files. Use a smaller source.");
  return { inventory: [...records.values()].sort((a, b) => a.path.localeCompare(b.path)), added, changed, unchanged };
}

export function assetUrl(base: string, path: string): string {
  if (!base) return "";
  if (assetBaseError(base) || !safePath(path)) throw new Error("Cannot build an asset URL from this base or relative path.");
  return `${base.replace(/\/+$/, "")}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function sourceThumbnailPath(path: string): string {
  if (!safePath(path)) throw new Error("Cannot build a thumbnail path from this source file.");
  const parts = path.split("/");
  const name = parts.pop()!;
  const stem = name.replace(/\.[^.]+$/, "");
  return [...parts, "thumbnails", `${stem}_thumbnail.png`].join("/");
}

export function inventoryState(sourceId: string, file: InventoryFile, drafts: Draft[]): "new" | "in-draft" | "changed" {
  const previous = drafts.find(draft => draft.origin?.sourceId === sourceId && draft.origin.path === file.path);
  if (!previous?.origin) return "new";
  return sameFile(previous.origin, file) ? "in-draft" : "changed";
}

function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("Saved workspace contains an invalid text field.");
  return value;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string"))
    throw new Error("Saved workspace contains an invalid text list.");
  return value;
}

function record(value: unknown): InventoryFile {
  if (!isObject(value) || typeof value.path !== "string" || !safePath(value.path)
    || typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0
    || typeof value.modified !== "number" || !Number.isFinite(value.modified))
    throw new Error("Saved workspace contains an invalid inventory file.");
  if (value.etag !== undefined && (typeof value.etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(value.etag)))
    throw new Error("Saved workspace contains an invalid Blob version.");
  if (value.previews !== undefined && (!Array.isArray(value.previews) || value.previews.length > 10
    || !value.previews.every(path => typeof path === "string" && safePath(path))))
    throw new Error("Saved workspace contains invalid preview files.");
  return { path: value.path, size: value.size, modified: value.modified, ...(value.etag === undefined ? {} : { etag: value.etag }),
    ...(value.previews === undefined ? {} : { previews: [...value.previews] as string[] }) };
}

function draftRecord(value: unknown): Draft {
  if (!isObject(value)) throw new Error("Saved workspace contains an invalid draft.");
  const source = string(value.source);
  if (source !== "sample" && source !== "manual" && source !== "geotiff" && source !== "stac" && source !== "extracted")
    throw new Error("Saved workspace contains an invalid draft source.");
  const b = value.bbox;
  if (b !== null && (!Array.isArray(b) || b.length !== 4 || !b.every(n => typeof n === "number" && Number.isFinite(n))))
    throw new Error("Saved workspace contains invalid bounds.");
  const draft: Draft = {
    key: string(value.key), id: string(value.id), title: string(value.title), datetime: string(value.datetime),
    href: string(value.href), assetKey: string(value.assetKey), filename: string(value.filename), source,
    bbox: b === null ? null : [b[0], b[1], b[2], b[3]], facts: strings(value.facts), warnings: strings(value.warnings)
  };
  if (draft.href && validateUrl(draft.href)) throw new Error("Clear or correct the asset URL before saving. Credentials and signed links cannot be saved.");
  if (value.original !== undefined) {
    const imported = importItems(value.original, draft.filename);
    if (imported.length !== 1) throw new Error("Saved draft must refer to one original item.");
    draft.original = imported[0].original;
  }
  if (value.metadata !== undefined) {
    draft.metadata = extractedMetadata(value.metadata);
    if (draft.metadata.geometry && JSON.stringify(draft.bbox) !== JSON.stringify(draft.metadata.bbox))
      throw new Error("Saved extracted geometry and bounds disagree.");
  }
  if (value.descriptive !== undefined) draft.descriptive = descriptiveMetadata(value.descriptive);
  if (value.boundsInput !== undefined) {
    const values = strings(value.boundsInput);
    if (values.length !== 4 || values.some(value => value.length > 100) || lockedGeometry(draft))
      throw new Error("Saved workspace contains invalid editable coordinate inputs.");
    draft.boundsInput = [values[0], values[1], values[2], values[3]];
    draft.bbox = boundsFromInput(draft.boundsInput);
  }
  if (value.previews !== undefined) {
    const previews = strings(value.previews);
    if (previews.length > 10 || previews.some(href => validateUrl(href))) throw new Error("Saved workspace contains invalid preview links.");
    draft.previews = previews;
  }
  if (value.origin !== undefined) {
    if (!isObject(value.origin)) throw new Error("Saved draft provenance is invalid.");
    const origin = value.origin;
    const sourceId = string(origin.sourceId);
    if (origin.productKey !== undefined && (typeof origin.productKey !== "string" || !safePath(origin.productKey)))
      throw new Error("Saved draft dataset provenance is invalid.");
    if (origin.sourceKind !== undefined && !["azure", "s3", "server"].includes(String(origin.sourceKind)))
      throw new Error("Saved draft source provenance is invalid.");
    if (origin.sourceLocation !== undefined && (typeof origin.sourceLocation !== "string" || !origin.sourceLocation.trim() || origin.sourceLocation.length > 2000))
      throw new Error("Saved draft source location is invalid.");
    if (origin.sourceAssetBase !== undefined && (typeof origin.sourceAssetBase !== "string" || assetBaseError(origin.sourceAssetBase)))
      throw new Error("Saved draft source URL is invalid.");
    if (origin.sourceTargetId !== undefined && (typeof origin.sourceTargetId !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(origin.sourceTargetId)))
      throw new Error("Saved draft source destination is invalid.");
    if (origin.sourceUsername !== undefined && (typeof origin.sourceUsername !== "string" || !/^[^\s:<>]{1,200}$/.test(origin.sourceUsername)))
      throw new Error("Saved draft source identity is invalid.");
    if (origin.sourceThumbnailPath !== undefined && (typeof origin.sourceThumbnailPath !== "string" || !safePath(origin.sourceThumbnailPath)))
      throw new Error("Saved draft thumbnail path is invalid.");
    if (origin.sourceThumbnailHref !== undefined && (typeof origin.sourceThumbnailHref !== "string" || validateUrl(origin.sourceThumbnailHref)))
      throw new Error("Saved draft thumbnail URL is invalid.");
    if (origin.sourceKind !== undefined && ["sourceLocation", "sourceAssetBase", "sourceTargetId", "sourceUsername"]
      .some(key => origin[key] === undefined))
      throw new Error("Saved draft source connection details are incomplete.");
    draft.origin = { ...record(origin), sourceId,
      ...(origin.productKey === undefined ? {} : { productKey: origin.productKey as string }),
      ...(origin.sourceKind === undefined ? {} : { sourceKind: origin.sourceKind as "azure" | "s3" | "server" }),
      ...(origin.sourceLocation === undefined ? {} : { sourceLocation: origin.sourceLocation as string }),
      ...(origin.sourceAssetBase === undefined ? {} : { sourceAssetBase: origin.sourceAssetBase as string }),
      ...(origin.sourceTargetId === undefined ? {} : { sourceTargetId: origin.sourceTargetId as string }),
      ...(origin.sourceUsername === undefined ? {} : { sourceUsername: origin.sourceUsername as string }),
      ...(origin.sourceThumbnailPath === undefined ? {} : { sourceThumbnailPath: origin.sourceThumbnailPath as string }),
      ...(origin.sourceThumbnailHref === undefined ? {} : { sourceThumbnailHref: origin.sourceThumbnailHref as string })
    };
  }
  return draft;
}

export function parseWorkspace(value: unknown): Workspace {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.sources) || value.sources.length > 20
    || !Array.isArray(value.drafts) || value.drafts.length > MAX_COLLECTION_ITEMS)
    throw new Error(`Saved workspace is unsupported or exceeds the 20-source / ${MAX_COLLECTION_ITEMS}-item limits.`);
  const sources = value.sources.map(entry => {
    if (!isObject(entry) || !Array.isArray(entry.inventory) || entry.inventory.length > MAX_CLOUD_INVENTORY)
      throw new Error("Saved source is invalid or exceeds the loaded inventory limit.");
    const timezone = filenameTimezone(entry.filenameTimezone);
    const source: Source = {
      id: string(entry.id), name: string(entry.name), kind: sourceKind(entry.kind), location: string(entry.location),
      assetBase: string(entry.assetBase), inventory: entry.inventory.map(record),
      ...(timezone === undefined ? {} : { filenameTimezone: timezone }),
      ...(entry.registeredAccount === undefined ? {} : { registeredAccount: string(entry.registeredAccount) }),
      ...(entry.registeredId === undefined ? {} : { registeredId: string(entry.registeredId) }),
      ...(entry.personalBlob === undefined ? {} : { personalBlob: personalBlobSettings(entry.personalBlob) })
    };
    validateSource(source);
    if (new Set(source.inventory.map(file => file.path)).size !== source.inventory.length)
      throw new Error("Saved source has duplicate file paths.");
    return source;
  });
  const drafts = value.drafts.map(draftRecord);
  if (new Set(sources.map(source => source.id)).size !== sources.length || new Set(drafts.map(draft => draft.key)).size !== drafts.length)
    throw new Error("Saved workspace contains duplicate record keys.");
  if (drafts.some(draft => draft.origin && !sources.some(source => source.id === draft.origin?.sourceId)))
    throw new Error("Saved draft refers to a missing source.");
  const collection = string(value.collection), catalog = string(value.catalog);
  if (value.canonicalAssets !== undefined && typeof value.canonicalAssets !== "boolean")
    throw new Error("Saved collection asset access setting is invalid.");
  if (value.browserAssets !== undefined && typeof value.browserAssets !== "boolean"
    || value.browserAssets === true && value.canonicalAssets === true)
    throw new Error("Saved collection browser access setting is invalid.");
  const assetGroups = value.assetGroups === undefined ? undefined : assetGroupIds(value.assetGroups);
  if (value.assetGroupAccount !== undefined && (typeof value.assetGroupAccount !== "string" || value.assetGroupAccount.length > 2500))
    throw new Error("Saved viewer group account is invalid.");
  if (catalog && (validateUrl(catalog) || new URL(catalog).search))
    throw new Error("Clear or correct the import destination URL before saving.");
  return { version: 1, sources, drafts, collection, catalog,
    ...(value.canonicalAssets === undefined ? {} : { canonicalAssets: value.canonicalAssets }),
    ...(value.browserAssets === undefined ? {} : { browserAssets: value.browserAssets }),
    ...(assetGroups === undefined ? {} : { assetGroups }),
    ...(value.assetGroupAccount === undefined ? {} : { assetGroupAccount: value.assetGroupAccount }) };
}

export function saveWorkspace(storage: Pick<Storage, "setItem">, workspace: Workspace): void {
  const checked = parseWorkspace(workspace);
  storage.setItem(WORKSPACE_KEY, JSON.stringify(checked));
}

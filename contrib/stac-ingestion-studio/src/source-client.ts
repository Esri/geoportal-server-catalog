import { extractedDraft, isObject, validateUrl } from "./domain.ts";
import { dataCategory } from "./formats.ts";
import { safePath, type InventoryFile, type Source } from "./workspace.ts";
import { geoportalConfiguration } from "./geoportal-config.ts";
import { studioSession } from "./studio-identity.ts";
import { studioFetch } from "./studio-api.ts";
import { extractionHttpError } from "./extraction-batch.ts";

export type StorageKey = { key: string } | { accessKeyId: string; secretAccessKey: string };
export class StorageKeyRequired extends Error {}
function filenameTimezoneOptions(source: Source): Record<string, string> {
  return source.filenameTimezone === "UTC" ? { filenameTimezone: "UTC" } : {};
}
export interface SourceThumbnailWrite {
  itemId: string;
  kind: "azure" | "s3" | "server";
  location: string;
  path: string;
  etag: string;
  thumbnailPath: string;
  thumbnailHref: string;
  expectedHref: string;
  targetId: string;
  username: string;
}
export interface ProductPackage {
  key: string;
  prefix: string;
  files: (InventoryFile & { etag: string })[];
}
export interface ProductEntry {
  item: Record<string, unknown>;
  assetPaths: Record<string, string>;
  sourcePaths: Record<string, string>;
  warnings: string[];
}
export interface ProductResult {
  items: ProductEntry[];
  facts: Record<string, unknown>;
  warnings: string[];
}
export interface ProductInventory {
  assetBase: string;
  packages: ProductPackage[];
  diagnostics: string[];
}
function stringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(entry => typeof entry === "string");
}
function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}
function productEntry(value: unknown): value is ProductEntry {
  return isObject(value) && isObject(value.item) && isObject(value.item.assets)
    && stringRecord(value.assetPaths) && stringRecord(value.sourcePaths) && stringList(value.warnings);
}

export async function writeSourceThumbnail(write: SourceThumbnailWrite): Promise<void> {
  const body = JSON.stringify({
    kind: write.kind, location: write.location, path: write.path, etag: write.etag,
    thumbnailPath: write.thumbnailPath, thumbnailHref: write.thumbnailHref, expectedHref: write.expectedHref
  });
  let url: `/api/${string}`, csrf: string;
  if (write.kind === "azure" || write.kind === "s3") {
    const session = studioSession();
    if (!session.signedIn || !session.csrf || session.username !== write.username)
      throw new Error("Reconnect the Studio account used to read this cloud source.");
    url = "/api/sources/thumbnail";
    csrf = session.csrf;
  } else {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(write.targetId))
      throw new Error("Reconnect the Geoportal destination used to read this source.");
    const prefix = `/api/geoportal/${encodeURIComponent(write.targetId)}` as const;
    const sessionResponse = await studioFetch(`${prefix}/session`, {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(20000)
    });
    const session: unknown = await sessionResponse.json();
    if (!sessionResponse.ok || !isObject(session) || session.signedIn !== true
      || session.username !== write.username || typeof session.csrf !== "string" || !session.csrf)
      throw new Error("Reconnect the Geoportal account used to read this NAS source.");
    url = `${prefix}/source-thumbnail`;
    csrf = session.csrf;
  }
  const response = await studioFetch(url, {
    method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(90000),
    headers: { "Content-Type": "application/json", "X-Studio-CSRF": csrf }, body
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(isObject(result) && typeof result.error === "string" ? result.error : `Thumbnail write failed (${response.status}).`);
  if (!isObject(result) || result.href !== write.expectedHref || typeof result.existed !== "boolean")
    throw new Error("Storage returned a different thumbnail URL than the reviewed source path.");
}

export class SourceConnection {
  enabled = false;
  maxBytes = 0;
  targetId = "";
  defaultTargetId = "";
  username = "";
  targets: { id: string; label: string; target: string }[] = [];
  roots: { kind: string; location: string; assetBase: string; label?: string }[] = [];
  s3Connections: { location: string; label: string }[] = [];
  private csrf = "";
  async initialize() {
    this.s3Connections = [];
    const config = await geoportalConfiguration();
    if (!isObject(config)) throw new Error("Invalid source-access configuration.");
    if (!isObject(config.sourceExtraction) || config.sourceExtraction.enabled !== true) {
      this.enabled = false; this.username = ""; this.csrf = ""; this.roots = []; this.targets = []; this.maxBytes = 0; this.defaultTargetId = "";
      return;
    }
    if (Array.isArray(config.targets) && !config.targets.length) {
      this.enabled = false; this.username = ""; this.csrf = ""; this.roots = []; this.targets = []; this.maxBytes = 0; this.defaultTargetId = "";
      return;
    }
    if (!Array.isArray(config.targets) || !config.targets.length || typeof config.defaultTarget !== "string"
      || typeof config.sourceExtraction.maxBytes !== "number" || !Number.isSafeInteger(config.sourceExtraction.maxBytes))
      throw new Error("Invalid extraction configuration.");
    this.targets = config.targets.map(entry => {
      if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.label !== "string" || typeof entry.target !== "string")
        throw new Error("Invalid source sign-in destination.");
      return { id: entry.id, label: entry.label, target: entry.target };
    });
    if (!this.targets.some(target => target.id === config.defaultTarget))
      throw new Error("Source extraction destination is not configured.");
    this.defaultTargetId = config.defaultTarget;
    this.maxBytes = config.sourceExtraction.maxBytes;
    this.enabled = true;
    const connections = studioSession().signedIn ? await this.cloudRequest("connections", { kind: "s3" }) : { connections: [] };
    if (!isObject(connections) || !Array.isArray(connections.connections) || connections.connections.some(connection =>
      !isObject(connection) || typeof connection.location !== "string" || typeof connection.label !== "string"))
      throw new Error("Approved S3 service connections could not be loaded.");
    this.s3Connections = connections.connections.map(connection => ({ location: connection.location, label: connection.label }));
    if (this.targetId) await this.refresh();
  }
  private async response(path: string, init?: RequestInit): Promise<unknown> {
    if (!this.targets.some(target => target.id === this.targetId)) throw new Error("Choose an approved sign-in destination.");
    const targetId = this.targetId;
    const response = await studioFetch(`/api/geoportal/${encodeURIComponent(targetId)}/${path}`, {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(280000), ...init
    });
    const result: unknown = await response.json();
    if (targetId !== this.targetId) throw new Error("Geoportal destination changed. Refresh source access.");
    if (!response.ok) {
      if (response.status === 401 && response.headers.get("X-Studio-Sign-In") !== "required") {
        this.username = ""; this.csrf = ""; this.roots = [];
        document.dispatchEvent(new CustomEvent("studioGeoportalSessionExpired", { detail: targetId }));
      }
      if (path.startsWith("extract-"))
        throw extractionHttpError(response.status, isObject(result) && result.code === "extraction_busy");
      throw new Error(isObject(result) && typeof result.error === "string" ? result.error : `Source request failed (${response.status}).`);
    }
    return result;
  }
  async session() {
    const result = await this.response("session");
    if (!isObject(result)) throw new Error("Invalid source session.");
    const wasSignedIn = !!this.username;
    this.username = result.signedIn === true && typeof result.username === "string" ? result.username : "";
    this.csrf = result.signedIn === true && typeof result.csrf === "string" ? result.csrf : "";
    if (!this.username) {
      this.roots = [];
      if (wasSignedIn) document.dispatchEvent(new CustomEvent("studioGeoportalSessionExpired", { detail: this.targetId }));
    }
  }
  async refresh() {
    await this.session();
    if (this.username) await this.loadRoots();
    else this.roots = [];
  }
  private async loadRoots() {
    const result = await this.request("source-roots", {});
    if (!isObject(result) || !Array.isArray(result.roots)) throw new Error("Approved source locations could not be loaded.");
    this.roots = result.roots.map(root => {
      if (!isObject(root) || typeof root.kind !== "string" || typeof root.location !== "string" || typeof root.assetBase !== "string"
        || root.label !== undefined && (typeof root.label !== "string" || !root.label.trim() || root.label.length > 80))
        throw new Error("Invalid approved source location.");
      return { kind: root.kind, location: root.location, assetBase: root.assetBase, ...(typeof root.label === "string" ? { label: root.label } : {}) };
    });
  }
  async request(path: string, input: unknown, beforeSend?: () => void) {
    await this.session();
    beforeSend?.();
    if (!this.username) throw new Error("Sign in to Geoportal in Connections before using server extraction.");
    return this.response(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Studio-CSRF": this.csrf }, body: JSON.stringify(input) });
  }
  async list(source: Source, credential?: StorageKey, cursor?: string, folder?: string) {
    const cloud = source.kind === "azure" || source.kind === "s3";
    const input = { kind: source.kind, location: source.location, ...(credential ? { credential } : {}),
      ...(cursor ? { cursor } : {}), ...(cloud ? { folder: folder || "" } : {}) };
    const result = await (source.kind === "azure" || source.kind === "s3"
      ? this.cloudRequest("list", input) : this.request("source-list", input));
    if (!isObject(result) || !Array.isArray(result.files) || result.files.length > 500 || typeof result.location !== "string"
      || typeof result.skippedCount !== "number" || !Number.isSafeInteger(result.skippedCount)
      || result.skippedCount < 0 || typeof result.assetBase !== "string"
      || (result.nextCursor !== undefined && result.nextCursor !== null
        && (typeof result.nextCursor !== "string" || !result.nextCursor || result.nextCursor.length > 16000)))
      throw new Error("Invalid source inventory.");
    const files: InventoryFile[] = result.files.map(entry => {
      if (!isObject(entry) || typeof entry.path !== "string" || !safePath(entry.path) || !dataCategory(entry.path)
        || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0
        || typeof entry.modified !== "number" || !Number.isFinite(entry.modified)
        || typeof entry.etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(entry.etag))
        throw new Error("Invalid source inventory file.");
      if (entry.previews !== undefined && (!Array.isArray(entry.previews) || entry.previews.length > 10
        || !entry.previews.every(path => typeof path === "string" && safePath(path))))
        throw new Error("Invalid source preview files.");
      return { path: entry.path, size: entry.size, modified: entry.modified, etag: entry.etag,
        ...(entry.previews ? { previews: [...entry.previews] as string[] } : {}) };
    });
    if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("Source returned duplicate paths.");
    const hierarchy = result.folder !== undefined;
    if (cloud && !hierarchy) throw new Error("Storage returned no folder hierarchy. Refresh Studio and check the deployed server version.");
    const parent = folder ? folder + "/" : "";
    const child = (path: unknown): path is string => typeof path === "string" && safePath(path)
      && path.startsWith(parent) && !path.slice(parent.length).includes("/") && path.length > parent.length;
    if (hierarchy && (result.folder !== (folder || "") || !Array.isArray(result.folders)
      || !Array.isArray(result.otherFiles) || result.folders.length + result.otherFiles.length + files.length > 500
      || !result.folders.every(child) || !result.otherFiles.every(child) || !files.every(file => child(file.path))
      || new Set([...result.folders, ...result.otherFiles, ...files.map(file => file.path)]).size
        !== result.folders.length + result.otherFiles.length + files.length))
      throw new Error("Invalid source folder inventory.");
    return { location: result.location, files, skippedCount: result.skippedCount, assetBase: result.assetBase,
      nextCursor: typeof result.nextCursor === "string" ? result.nextCursor : null,
      hierarchy, folders: hierarchy ? result.folders as string[] : [], otherFiles: hierarchy ? result.otherFiles as string[] : [] };
  }
  private async cloudRequest(operation: "connections" | "list" | "extract" | "products-list" | "products-extract", input: unknown,
    beforeSend?: () => void): Promise<unknown> {
    const session = studioSession();
    if (!session.signedIn || !session.csrf) throw new Error("Sign in to Studio to connect storage.");
    beforeSend?.();
    let response: Response;
    try {
      response = await studioFetch(`/api/sources/${operation}`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(280000),
        headers: { "Content-Type": "application/json", "X-Studio-CSRF": session.csrf }, body: JSON.stringify(input)
      });
    } catch (error) {
      throw new Error(error instanceof DOMException && error.name === "TimeoutError"
        ? "Storage did not respond in time. Check the path and try again."
        : "Studio could not be reached while connecting storage. Check your network connection and try again.");
    }
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (operation === "extract" || operation === "products-extract")
        throw extractionHttpError(response.status, isObject(result) && result.code === "extraction_busy");
      const message = isObject(result) && typeof result.error === "string" ? result.error : `Storage request failed (${response.status}).`;
      throw isObject(result) && result.needsKey === true ? new StorageKeyRequired(message) : new Error(message);
    }
    return result;
  }

  async read(source: Source, record: InventoryFile, file?: File, consent = false, beforeSend?: () => void) {
    let result: unknown;
    if (source.kind === "device") {
      if (!file || file.size !== record.size || !consent) throw new Error("Confirm temporary upload of the selected files before extracting.");
      await this.session();
      beforeSend?.();
      if (!this.username) throw new Error("Sign in to Geoportal in Connections before using server extraction.");
      const query = new URLSearchParams({ path: record.path, size: String(record.size), consent: "true",
        ...filenameTimezoneOptions(source) });
      result = await this.response(`extract-upload?${query}`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Studio-CSRF": this.csrf }, body: file
      });
    } else {
      const input = { kind: source.kind, location: source.location, path: record.path, size: record.size,
        modified: record.modified, ...(record.etag === undefined ? {} : { etag: record.etag }),
        ...filenameTimezoneOptions(source) };
      result = await (source.kind === "azure" || source.kind === "s3"
        ? this.cloudRequest("extract", input, beforeSend) : this.request("extract-source", input, beforeSend));
    }
    return [extractedDraft(result, record.path)];
  }
  async listProducts(source: Source): Promise<ProductInventory> {
    const input = { kind: source.kind, location: source.location };
    const result = await (source.kind === "azure" || source.kind === "s3"
      ? this.cloudRequest("products-list", input)
      : this.request("source-products-list", input));
    if (!isObject(result) || !Array.isArray(result.packages) || result.packages.length > 1024
      || typeof result.assetBase !== "string" || validateUrl(result.assetBase) || !stringList(result.diagnostics))
      throw new Error("Dataset discovery returned an invalid package inventory.");
    const packages = result.packages.map((candidate: unknown) => {
      if (!isObject(candidate) || typeof candidate.key !== "string" || !safePath(candidate.key)
        || typeof candidate.prefix !== "string" || !(candidate.prefix === "" || candidate.prefix.endsWith("/")
          && safePath(candidate.prefix.slice(0, -1))) || !Array.isArray(candidate.files)
        || candidate.files.length === 0 || candidate.files.length > 1024)
        throw new Error("Dataset discovery returned an invalid package.");
      const { key, prefix } = candidate;
      const files = candidate.files.map((entry: unknown) => {
        if (!isObject(entry) || typeof entry.path !== "string" || !safePath(entry.path)
          || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0
          || typeof entry.modified !== "number" || !Number.isFinite(entry.modified)
          || typeof entry.etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(entry.etag))
          throw new Error("Dataset discovery returned invalid source-file metadata.");
        return { path: entry.path, size: entry.size, modified: entry.modified, etag: entry.etag };
      });
      if (new Set(files.map(file => file.path)).size !== files.length
        || files.some(file => !file.path.startsWith(prefix)))
        throw new Error("Dataset discovery returned overlapping or out-of-scope package files.");
      return { key, prefix, files };
    });
    return { assetBase: result.assetBase, packages, diagnostics: result.diagnostics };
  }
  async extractProducts(source: Source, key: string, beforeSend?: () => void): Promise<ProductResult> {
    const input = { kind: source.kind, location: source.location, key };
    const result = await (source.kind === "azure" || source.kind === "s3"
      ? this.cloudRequest("products-extract", input, beforeSend)
      : this.request("extract-products", input, beforeSend));
    if (!isObject(result) || !Array.isArray(result.items) || !result.items.length || result.items.length > 5000
      || !isObject(result.facts) || !stringList(result.warnings) || !result.items.every(productEntry))
      throw new Error("Dataset extraction returned an invalid layer contract.");
    return { items: result.items, facts: result.facts, warnings: result.warnings };
  }
}

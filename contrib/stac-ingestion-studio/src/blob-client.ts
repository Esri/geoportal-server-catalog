import type { PublicClientApplication } from "@azure/msal-browser";
import { isObject } from "./domain.ts";
import { safePath, type InventoryFile } from "./workspace.ts";
import { parseBlobLocation } from "./blob-location.ts";
import { readRemoteTiff } from "./ingest.ts";
import { studioFetch, studioApiPath } from "./studio-api.ts";

interface BlobConfig { tenantId: string; clientId: string; scope: string; publicOrigin: string }
interface BlobListing {
  location: string;
  files: InventoryFile[];
  skippedCount: number;
  skipped: { path: string; reason: string }[];
  readVerified: boolean;
}
export class BlobConnection {
  protected config?: BlobConfig;
  protected application?: PublicClientApplication;
  private initialization?: Promise<void>;
  get signedIn() { return !!this.application?.getActiveAccount(); }
  async initialize() {
    this.initialization ||= this.load();
    try { await this.initialization; }
    catch (error) { this.initialization = undefined; throw error; }
  }
  private async load() {
    const response = await studioFetch("/api/blob/config", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Blob backend unavailable on this server.");
    const config: unknown = await response.json();
    if (!isObject(config) || config.enabled !== true) throw new Error("Blob access is not configured on this server.");
    if (typeof config.tenantId !== "string" || typeof config.clientId !== "string" || typeof config.scope !== "string"
      || typeof config.publicOrigin !== "string" || config.publicOrigin !== location.origin)
      throw new Error("Blob application sign-in configuration does not match this origin.");
    this.config = { tenantId: config.tenantId, clientId: config.clientId, scope: config.scope, publicOrigin: config.publicOrigin };
    const { PublicClientApplication } = await import("@azure/msal-browser");
    this.application = new PublicClientApplication({
      auth: { clientId: this.config.clientId, authority: `https://login.microsoftonline.com/${this.config.tenantId}`, redirectUri: `${location.origin}/auth-callback.html` },
      cache: { cacheLocation: "memoryStorage" }
    });
    await this.application.initialize();
  }
  async signIn() {
    if (!this.application || !this.config) throw new Error("Wait for Blob sign-in configuration to load.");
    try {
      const result = await this.application.acquireTokenPopup({ scopes: [this.config.scope], prompt: "select_account" });
      this.application.setActiveAccount(result.account);
    } catch { throw new Error("Application sign-in did not complete. Allow the sign-in popup and try again."); }
  }
  async disconnect() {
    await this.application?.clearCache();
    this.application?.setActiveAccount(null);
  }
  protected async token() {
    const account = this.application?.getActiveAccount();
    if (!this.application || !this.config || !account) throw new Error("Sign in to the application to connect Blob storage.");
    try {
      return (await this.application.acquireTokenSilent({ scopes: [this.config.scope], account })).accessToken;
    } catch { throw new Error("Application sign-in expired or needs attention. Sign in again."); }
  }
  async list(value: string): Promise<BlobListing> {
    const location = parseBlobLocation(value).location;
    const response = await studioFetch(`/api/blob/list?${new URLSearchParams({ location })}`, {
      headers: { Authorization: `Bearer ${await this.token()}` }, cache: "no-store", signal: AbortSignal.timeout(35000)
    });
    const body: unknown = await response.json();
    if (!response.ok) throw new Error(isObject(body) && typeof body.error === "string" ? body.error : "Blob listing failed.");
    if (!isObject(body) || body.location !== location || !Array.isArray(body.files) || body.files.length > 500
      || !Array.isArray(body.skipped) || body.skipped.length > 20 || typeof body.skippedCount !== "number"
      || !Number.isSafeInteger(body.skippedCount) || body.skippedCount < 0 || typeof body.readVerified !== "boolean")
      throw new Error("Blob backend returned an invalid listing.");
    const files = body.files.map((entry: unknown): InventoryFile => {
      if (!isObject(entry) || typeof entry.path !== "string" || !safePath(entry.path) || !/\.tiff?$/i.test(entry.path)
        || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0
        || typeof entry.modified !== "number" || !Number.isFinite(entry.modified)
        || typeof entry.etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(entry.etag))
        throw new Error("Blob backend returned invalid imagery metadata.");
      return { path: entry.path, size: entry.size, modified: entry.modified, etag: entry.etag };
    });
    if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("Blob backend returned duplicate file paths.");
    const skipped = body.skipped.map((entry: unknown) => {
      if (!isObject(entry) || typeof entry.path !== "string" || typeof entry.reason !== "string")
        throw new Error("Blob backend returned an invalid skipped-file report.");
      return { path: entry.path, reason: entry.reason };
    });
    return { location, files, skipped, skippedCount: body.skippedCount, readVerified: body.readVerified };
  }
  async read(location: string, file: InventoryFile) {
    if (!file.etag) throw new Error("Refresh the Blob source before extracting.");
    const query = new URLSearchParams({ location: parseBlobLocation(location).location, path: file.path });
    return readRemoteTiff(studioApiPath(`/api/blob/content?${query}`), file.path.split("/").at(-1)!, {
      Authorization: `Bearer ${await this.token()}`, "If-Match": file.etag
    });
  }
}

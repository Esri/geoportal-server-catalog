import { BlobConnection } from "./blob-client.ts";
import { parseBlobLocation } from "./blob-location.ts";
import { readRemoteTiff } from "./ingest.ts";
import { personalBlobSettings, safePath, type InventoryFile, type PersonalBlobSettings } from "./workspace.ts";

export const storageScope = "https://storage.azure.com/user_impersonation";
export class PersonalBlobConnection extends BlobConnection {
  private settings?: PersonalBlobSettings;
  matches(settings: PersonalBlobSettings) {
    return this.settings?.tenantId === settings.tenantId && this.settings.clientId === settings.clientId;
  }
  async configure(settings: PersonalBlobSettings) {
    personalBlobSettings(settings);
    if (this.matches(settings)) return;
    await this.disconnect();
    this.settings = undefined;
    this.config = undefined;
    this.application = undefined;
    const { PublicClientApplication } = await import("@azure/msal-browser");
    const application = new PublicClientApplication({
      auth: { clientId: settings.clientId, authority: `https://login.microsoftonline.com/${settings.tenantId}`,
        redirectUri: `${location.origin}/auth-callback.html` },
      cache: { cacheLocation: "memoryStorage" }
    });
    await application.initialize();
    this.application = application;
    this.config = { ...settings, scope: storageScope, publicOrigin: location.origin };
    this.settings = { ...settings };
  }
  private async headers() {
    return { Authorization: `Bearer ${await this.token()}`, "x-ms-version": "2023-11-03" };
  }
  private async request(url: string, headers: Record<string, string>, signal: AbortSignal) {
    let response: Response;
    try { response = await fetch(url, { headers, signal, redirect: "error", credentials: "omit", cache: "no-store" }); }
    catch {
      if (signal.aborted) throw new Error("The Blob request timed out. Choose a smaller prefix or check storage connectivity.");
      throw new Error(`Blob could not be reached from this browser. Check storage network access and Blob CORS for ${location.origin}. Allow GET/OPTIONS, Authorization, x-ms-version, Range and If-Match; expose ETag, Content-Range and Content-Length.`);
    }
    if (!response.ok)
      throw new Error(response.status === 401 || response.status === 403
        ? "Azure denied this Microsoft account access. Check its Blob data read/list permission and storage network rules; Studio administrator access is not required."
        : response.status === 404 ? "This Blob container or file was not found."
        : response.status === 412 ? "The Blob changed. Refresh the source before extracting."
        : `Azure Blob request failed (HTTP ${response.status}). No writes were attempted.`);
    return response;
  }
  async list(value: string) {
    const parsed = parseBlobLocation(value), headers = await this.headers(), signal = AbortSignal.timeout(30000);
    const files: InventoryFile[] = [], skipped: { path: string; reason: string }[] = [];
    let scanned = 0, skippedCount = 0, marker = "";
    const markers = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ restype: "container", comp: "list", prefix: parsed.prefix, maxresults: "100" });
      if (marker) query.set("marker", marker);
      const response = await this.request(`${parsed.containerUrl}?${query}`, headers, signal);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Azure returned an empty Blob listing.");
      const decoder = new TextDecoder();
      let xml = "", size = 0;
      try {
        while (true) {
          const { value: chunk, done } = await reader.read();
          if (done) break;
          size += chunk.byteLength;
          if (size > 2 * 1024 ** 2) { await reader.cancel(); throw new Error("Blob listing exceeds the 2 MiB page limit. Choose a smaller prefix."); }
          xml += decoder.decode(chunk, { stream: true });
        }
        xml += decoder.decode();
      } finally { reader.releaseLock(); }
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Azure returned an unsupported Blob listing.");
      const document = new DOMParser().parseFromString(xml, "application/xml");
      if (document.querySelector("parsererror") || document.documentElement.tagName !== "EnumerationResults"
        || document.querySelectorAll("EnumerationResults > Blobs").length !== 1)
        throw new Error("Azure returned an invalid Blob listing.");
      for (const entry of document.querySelectorAll("EnumerationResults > Blobs > Blob")) {
        if (++scanned > 2000) throw new Error("More than 2,000 entries. Choose a smaller Blob folder prefix.");
        const name = entry.querySelector("Name")?.textContent;
        if (!name || !name.startsWith(parsed.prefix)) throw new Error("Azure returned an out-of-scope Blob.");
        const path = name.slice(parsed.prefix.length);
        if (!safePath(path) || !/\.tiff?$/i.test(path)) {
          skippedCount++;
          if (skipped.length < 20) skipped.push({ path, reason: "Personal Blob connections currently read GeoTIFFs only." });
          continue;
        }
        if (files.length >= 500) throw new Error("More than 500 GeoTIFFs. Choose a smaller Blob folder prefix.");
        const length = entry.querySelector("Properties > Content-Length")?.textContent;
        const size = length && /^\d+$/.test(length) ? Number(length) : NaN;
        const modified = Date.parse(entry.querySelector("Properties > Last-Modified")?.textContent || "");
        const etag = entry.querySelector("Properties > Etag")?.textContent || "";
        if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modified) || !/^"[^"\r\n]{1,128}"$/.test(etag))
          throw new Error("Azure returned incomplete Blob file metadata.");
        files.push({ path, size, modified, etag });
      }
      marker = document.querySelector("EnumerationResults > NextMarker")?.textContent || "";
      if (!marker) break;
      if (marker.length > 4096 || markers.has(marker) || page === 19)
        throw new Error("Blob listing exceeds the paging limit. Choose a smaller folder prefix.");
      markers.add(marker);
    }
    if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("Azure returned duplicate Blob paths.");
    const probe = files.find(file => file.size > 0 && file.size <= 4 * 1024 ** 3);
    if (probe) {
      const count = Math.min(16, probe.size);
      const response = await this.request(blobFileUrl(parsed.location, probe.path),
        { ...headers, Range: `bytes=0-${count - 1}`, "If-Match": probe.etag! }, signal);
      if (response.status !== 206 || response.headers.get("etag") !== probe.etag
        || response.headers.get("content-range") !== `bytes 0-${count - 1}/${probe.size}`
        || Number(response.headers.get("content-length")) !== count) {
        await response.body?.cancel();
        throw new Error("Azure did not expose the expected Blob byte range and version. Check Blob CORS response headers.");
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Azure returned an empty Blob byte range.");
      let bytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > count) { await reader.cancel(); throw new Error("Azure exceeded the bounded Blob read."); }
        }
      } finally { reader.releaseLock(); }
      if (bytes !== count) throw new Error("Azure returned an incomplete Blob byte range.");
    }
    return { location: parsed.location, files, skipped, skippedCount, readVerified: !!probe };
  }
  async read(location: string, file: InventoryFile) {
    if (!file.etag || !safePath(file.path) || !/\.tiff?$/i.test(file.path))
      throw new Error("Refresh this Blob source before extracting.");
    try {
      return await readRemoteTiff(blobFileUrl(location, file.path), file.path.split("/").at(-1)!,
        { ...await this.headers(), "If-Match": file.etag });
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : "Blob metadata read failed."} Check Microsoft sign-in, Blob read permission, network access and CORS response headers.`);
    }
  }
}
function blobFileUrl(location: string, path: string) {
  return parseBlobLocation(location).location + "/" + path.split("/").map(encodeURIComponent).join("/");
}

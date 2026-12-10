import { fromBlob, fromCustomClient, type GeoTIFF } from "geotiff";
import proj4 from "proj4";
import { importItems, isObject, validateBbox, type Draft, type Bbox } from "./domain.ts";

export async function readFile(file: File): Promise<Draft[]> {
  if (/\.json$/i.test(file.name)) {
    if (file.size > 5 * 1024 * 1024) throw new Error("STAC JSON is limited to 5 MB.");
    return importItems(JSON.parse(await file.text()), file.name);
  }
  if (!/\.tiff?$/i.test(file.name)) throw new Error("Select a .tif, .tiff or STAC .json file. Sentinel SAFE XML/JP2 parsing is not included yet.");
  if (file.size > 4 * 1024 ** 3) throw new Error("This browser prototype limits GeoTIFFs to 4 GB.");
  const tiff = await fromBlob(file);
  return readTiff(tiff, file.name);
}

export async function readRemoteTiff(url: string, filename: string, headers: Record<string, string>): Promise<Draft[]> {
  let bytesRead = 0;
  const deadline = AbortSignal.timeout(30000);
  const client = {
    url,
    async request(options: RequestInit = {}) {
      const requestHeaders = new Headers(options.headers);
      for (const [key, value] of Object.entries(headers)) requestHeaders.set(key, value);
      const response = await fetch(url, {
        method: "GET", headers: requestHeaders, cache: "no-store", redirect: "error", credentials: "same-origin",
        signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
      });
      if (!response.ok) {
        const error: unknown = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
        throw new Error(isObject(error) && typeof error.error === "string" ? error.error : `Blob metadata read failed (HTTP ${response.status}). Refresh the source and check read access.`);
      }
      const size = Number(response.headers.get("content-length"));
      if (response.status !== 206 || !Number.isSafeInteger(size) || size <= 0 || size > 1024 ** 2 || bytesRead + size > 16 * 1024 ** 2)
        throw new Error("Blob metadata exceeds the bounded range-read budget.");
      const expectedVersion = requestHeaders.get("if-match");
      if (expectedVersion && response.headers.get("etag") !== expectedVersion)
        throw new Error("Blob version could not be verified. Refresh the source and check exposed ETag headers.");
      bytesRead += size;
      const data = await response.arrayBuffer();
      if (data.byteLength !== size) throw new Error("Incomplete Blob byte range.");
      return { ok: true, status: response.status, getHeader: (name: string) => response.headers.get(name) ?? undefined, getData: async () => data };
    }
  };
  const tiff = await fromCustomClient(client, { allowFullFile: false, maxRanges: 1 }, deadline);
  return readTiff(tiff, filename);
}

async function readTiff(tiff: GeoTIFF, filename: string): Promise<Draft[]> {
  try {
    const image = await tiff.getImage();
    const keys = image.getGeoKeys();
    const epsg = Number(keys?.ProjectedCSTypeGeoKey || keys?.GeographicTypeGeoKey);
    const warnings = ["Acquisition time must be supplied; file modification time is not used.", "Enter the stable HTTPS address where this file will be served. Selecting a file does not upload it.", "Coverage is a bounding envelope, not the valid-data footprint. Raster pixels are not decoded."];
    let definition: string | null = null;
    if (epsg === 4326) definition = "EPSG:4326";
    else if (epsg === 3857) definition = "EPSG:3857";
    else if (epsg >= 32601 && epsg <= 32660) definition = `+proj=utm +zone=${epsg - 32600} +datum=WGS84 +units=m +no_defs`;
    else if (epsg >= 32701 && epsg <= 32760) definition = `+proj=utm +zone=${epsg - 32700} +south +datum=WGS84 +units=m +no_defs`;
    let bbox: Bbox | null = null;
    if (definition) {
      const b = image.getBoundingBox();
      const boundary = [];
      for (let step = 0; step <= 32; step++) {
        const x = b[0] + (b[2] - b[0]) * step / 32;
        const y = b[1] + (b[3] - b[1]) * step / 32;
        boundary.push([x, b[1]], [x, b[3]], [b[0], y], [b[2], y]);
      }
      const ll = boundary.map(p => proj4(definition, "EPSG:4326", p));
      const proposed = [Math.min(...ll.map(p => p[0])), Math.min(...ll.map(p => p[1])), Math.max(...ll.map(p => p[0])), Math.max(...ll.map(p => p[1]))];
      if (!validateBbox(proposed)) throw new Error("Could not derive supported WGS84 bounds. Antimeridian and out-of-range coverage are not supported.");
      bbox = proposed.map(v => Number(v.toFixed(7))) as Bbox;
    } else warnings.unshift(`CRS ${Number.isFinite(epsg) ? epsg : "unknown"} is not supported for automatic bounds. Enter verified WGS84 bounds manually.`);
    return [{
      key: crypto.randomUUID(), id: filename.replace(/\.tiff?$/i, "").replace(/[^A-Za-z0-9_.-]/g, "-"),
      title: filename.replace(/\.tiff?$/i, ""), datetime: "", href: "", bbox, assetKey: "data", source: "geotiff", filename,
      facts: [`${image.getWidth().toLocaleString()} x ${image.getHeight().toLocaleString()} pixels`, `${image.getSamplesPerPixel()} band(s)`, `Source CRS: ${Number.isFinite(epsg) ? "EPSG:" + epsg : "unknown"}`],
      warnings
    }];
  } finally { await tiff.close(); }
}

import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fromArrayBuffer } from "geotiff";

const root = "public/aerial-test-v1";
const choices = [
  { id: "59e62b8f3d6412ef72209f97", folder: "01-rumicucho-ecuador", filename: "rumicucho.tif" },
  { id: "59e62b903d6412ef72209ffe", folder: "02-santiago-bolivia", filename: "santiago.tif" }
];
const response = await fetch("https://api.openaerialmap.org/meta?limit=100&platform=uav", { signal: AbortSignal.timeout(30000) });
if (!response.ok) throw new Error(`OAM metadata: HTTP ${response.status}`);
const catalog = await response.json();
if (catalog.meta.license !== "CC-BY 4.0") throw new Error("Review the changed OAM license before downloading.");
const sources = [];
for (const choice of choices) {
  const source = catalog.results.find(item => item._id === choice.id);
  if (!source || source.platform !== "uav" || source.file_size > 30_000_000) throw new Error(`Source contract changed: ${choice.id}`);
  const url = new URL(source.uuid);
  if (url.protocol !== "https:" || url.hostname !== "oin-hotosm-temp.s3.amazonaws.com" || url.search)
    throw new Error("Unexpected source asset host or credential-bearing URL.");
  const target = join(root, choice.folder, choice.filename);
  await mkdir(join(root, choice.folder), { recursive: true });
  let bytes;
  try { bytes = await readFile(target); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const asset = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120000) });
    if (!asset.ok) throw new Error(`Aerial download: HTTP ${asset.status}`);
    if (Number(asset.headers.get("content-length")) !== source.file_size) throw new Error("Source download size changed.");
    const parts = [];
    let size = 0;
    for await (const part of asset.body) {
      size += part.length;
      if (size > 30_000_000) throw new Error("Aerial download exceeded the approved small-fixture bound.");
      parts.push(part);
    }
    bytes = Buffer.concat(parts);
    if (bytes.length !== source.file_size) throw new Error("Incomplete aerial download.");
    await writeFile(target + ".part", bytes, { flag: "wx" });
    await rename(target + ".part", target);
  }
  if (bytes.length !== source.file_size) throw new Error(`Existing local file has the wrong size: ${target}`);
  const tiff = await fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  try {
    const image = await tiff.getImage();
    const keys = image.getGeoKeys();
    if (keys.GeographicTypeGeoKey !== 4326) throw new Error("Review non-WGS84 source before using the expected-bounds contract.");
    const bounds = image.getBoundingBox().map(n => Number(n.toFixed(7)));
    if (bounds.some((n, i) => Math.abs(n - source.bbox[i]) > 0.000001)) throw new Error("TIFF and catalog bounds differ.");
    const x = Math.floor(image.getWidth() / 2), y = Math.floor(image.getHeight() / 2);
    const pixels = await image.readRasters({ window: [x, y, x + 16, y + 16], interleave: true });
    if (!pixels.length) throw new Error("Sample pixel decode returned no data.");
    sources.push({
      id: choice.id, title: source.title, provider: source.provider,
      platform: source.platform, sourceUrl: source.uuid, catalogUrl: "https://api.openaerialmap.org/meta",
      license: "CC-BY-4.0", licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      licenseStatement: "https://openaerialmap.org/about/",
      attribution: `${source.provider}; contributors of the Open Imagery Network / OpenAerialMap`,
      acquisitionStart: source.acquisition_start, acquisitionEnd: source.acquisition_end,
      testingDatetime: source.acquisition_start,
      dateNote: "For testing, use the interval start as an explicit representative time; it is not an exact exposure time.",
      path: `${choice.folder}/${choice.filename}`, bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      width: image.getWidth(), height: image.getHeight(), bands: image.getSamplesPerPixel(),
      epsg: 4326, bbox: bounds, alteration: "Downloaded in full; renamed locally. No pixel or georeference modifications.",
      samplePixelDecode: { width: 16, height: 16, samples: pixels.length }
    });
  } finally { await tiff.close(); }
}
await writeFile(join(root, "sources.json"), JSON.stringify(sources, null, 2) + "\n");
await writeFile(join(root, "ATTRIBUTION.txt"), sources.map(source =>
  `${source.title}\n${source.attribution}\nSource: ${source.sourceUrl}\nCC BY 4.0: ${source.licenseUrl}\nLicense statement: ${source.licenseStatement}\n${source.alteration}\n`).join("\n"));
console.log(JSON.stringify(sources, null, 2));

import { mkdir, readFile, writeFile, utimes } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chromium } from "@playwright/test";
import { writeArrayBuffer } from "geotiff";
import { kitVersion, assetBase, acquisition, catalog, scenarios } from "../test-kit/scenarios.mjs";

const root = resolve("public", kitVersion);
const aerialRoot = resolve("public/aerial-test-v1");
const aerial = JSON.parse(await readFile(join(aerialRoot, "sources.json"), "utf8"));
if (aerial.length !== 2 || aerial.some(source => source.license !== "CC-BY-4.0"))
  throw new Error("Prepare and verify exactly two CC BY aerial sources first.");
const epoch = new Date("2024-06-01T00:00:00Z");
const manifest = [];
async function put(path, value, purpose) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  await utimes(target, epoch, epoch);
  manifest.push({ path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), purpose });
}
const json = value => JSON.stringify(value, null, 2) + "\n";
const raster = (width = 2, x = 4, y = 53, crs = 4326) => Buffer.from(writeArrayBuffer(
  Array.from({ length: width * 2 }, (_, i) => 10 + i * 10),
  { width, height: 2, GeographicTypeGeoKey: crs, GTModelTypeGeoKey: 2,
    ModelPixelScale: [0.1, 0.1, 0], ModelTiepoint: [0, 0, 0, x, y, 0] }
));
const a = raster(), b = raster(2, 4.2, 53.1);
await put("01-imagery/coastal-a.tif", a, "Valid 2x2 EPSG:4326; bbox [4,52.8,4.2,53]");
await put("01-imagery/coastal-b.tif", b, "Valid 2x2 EPSG:4326; bbox [4.2,52.9,4.4,53.1]");
await put("02-folder/zone A/coastal-a.tif", a, "Nested-path / URL-space encoding case");
await put("02-folder/zone B/coastal-b.tif", b, "Nested-path / URL-space encoding case");
await put("02-folder/notes.txt", "Synthetic imagery only. This file should be skipped by folder ingestion.\n", "Unsupported folder entry");
await put("03-updated/coastal-a.tif", raster(3), "Same basename, changed byte size and 3x2 dimensions; bbox [4,52.8,4.3,53]");
const polygon = ([w, s, e, n]) => ({ type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] });
function item(id, bbox = [4, 52.8, 4.2, 53], href = `${assetBase}/coastal-a.tif`) {
  return {
    type: "Feature", stac_version: "1.0.0", stac_extensions: [], id,
    collection: "uat-coastal", bbox, geometry: polygon(bbox),
    properties: { title: id, datetime: acquisition, description: "Synthetic test imagery only." },
    assets: { data: { href, type: "image/tiff; application=geotiff", roles: ["data"] } },
    links: [{ rel: "collection", href: `${catalog}/collections/uat-coastal`, type: "application/json" }]
  };
}
const collection = features => ({ type: "FeatureCollection", features, links: [] });
const expected = collection([item("coastal-a"), item("coastal-b", [4.2, 52.9, 4.4, 53.1], `${assetBase}/coastal-b.tif`)]);
await put("expected/coastal-batch.json", json(expected), "Semantic reference for F, not another input for that batch");
const imported = item("uat-import");
imported.geometry = { type: "Polygon", coordinates: [[[4, 52.8], [4.2, 52.8], [4.1, 53], [4, 52.8]]] };
imported.properties.test_provenance = "Synthetic UAT fixture, not an observation.";
imported.assets.overview = { href: `${assetBase}/coastal-b.tif`, type: "image/tiff; application=geotiff", roles: ["overview"] };
imported.links.push({ rel: "self", href: `${catalog}/old-item.json`, type: "application/json" });
await put("04-stac/valid-item.json", json(imported), "Valid item; triangle, extra property and secondary asset must survive");
await put("04-stac/valid-batch.json", json(collection([item("uat-batch-a"), item("uat-batch-b")])), "Valid two-item import");
await put("05-invalid/broken.json", "{", "Deliberate JSON syntax error");
await put("05-invalid/collection.json", json({ type: "Collection", stac_version: "1.0.0", id: "not-an-item" }), "Deliberately unsupported Collection definition");
const open = structuredClone(imported); open.geometry.coordinates[0].pop();
await put("05-invalid/open-ring.json", json(open), "Deliberately unclosed ring");
await put("05-invalid/bad-version.json", json({ ...imported, stac_version: "9.9.9" }), "Deliberately unsupported STAC version");
const signed = structuredClone(imported); signed.assets.overview.href += "?sig=FAKE-UAT-NOT-A-CREDENTIAL";
await put("05-invalid/signed-secondary.json", json(signed), "Deliberate fake signed URL; contains no credential");
await put("05-invalid/broken.tif", "This is deliberately not a TIFF.\n", "Non-empty file passes shallow readability but fails extraction");
await put("05-invalid/empty.tif", Buffer.alloc(0), "Empty representative read must fail");
await put("06-special/unsupported-crs.tif", raster(2, 4, 53, 32767), "Unknown geographic CRS; verified synthetic bounds [4,52.8,4.2,53]");
await put(`06-special/long-name/${"unbroken".repeat(24)}.tif`, a, "Long unbroken filename; change its overlong Item ID to uat-long");
await put("07-limits/batch-20.json", json(collection(Array.from({ length: 20 }, (_, i) => item(`limit-${i + 1}`)))), "Accepted 20-item collection");
await put("07-limits/batch-21.json", json(collection(Array.from({ length: 21 }, (_, i) => item(`over-${i + 1}`)))), "Accepted above former 20-item collection limit");
for (let i = 1; i <= 21; i++) await put(`07-limits/individual-21/item-${String(i).padStart(2, "0")}.json`, json(item(`file-${i}`)), "Select all 21 to verify folder selection");
await put("07-limits/over-5mb.json", json(item("over-size")) + " ".repeat(5 * 1024 * 1024), "Valid JSON beyond the 5 MiB size guard");
for (let i = 1; i <= 501; i++) await put(`07-limits/inventory-501/tile-${String(i).padStart(3, "0")}.tif`, a, "Optional inventory capacity rejection");
await put(`07-limits/deep-root/${Array.from({ length: 33 }, (_, i) => `d${i + 1}`).join("/")}/deep.tif`, a, "Optional 33-level folder rejection");
await put("07-limits/source-plans.csv", "Name,Location\n" + Array.from({ length: 21 }, (_, i) => `UAT Limit ${i + 1},s3://stac-uat-fixture/limit-${i + 1}`).join("\n") + "\n", "First 20 source plans accepted; the 21st rejected");
const markdown = [
  "# STAC Ingestion Studio: UI acceptance tests", "",
  "Use an authorized Studio installation. The printable guide is included as guide.pdf.", "",
  "The TIFFs in this ZIP are synthetic edge cases. Real aerial data is in the separate aerial-test-v1.zip download.",
  "Look for aerial-test-v1.zip at the root of your Studio installation.",
  "Neither pack demonstrates authenticated cloud/NAS access or authorizes Geoportal publication.",
  "Use a dedicated test profile. Remove drafts using Review & publish, not developer tools.",
  "", ...scenarios.flatMap(s => [
    `## ${s.id}. ${s.title}`, `Start: ${s.start}`, `Files: ${s.files.join(", ") || "None"}`, "",
    ...s.steps.map((step, i) => `${i + 1}. ${step}`), "", `Expected: ${s.expected}`, `Note: ${s.note}`, ""
  ])
].join("\n");
await put("READ-ME.md", markdown, "Offline acceptance procedure");
await put("scorecard.csv", "Case,Scenario,Result (Pass/Fail/Not applicable/Blocked),Device,Browser,Observed result,Evidence\nRA,Two real aerial folders,,,,,\n" +
  scenarios.map(s => `${s.id},"${s.title.replaceAll('"', '""')}",,,,,`).join("\n") + "\n", "Manual acceptance record");

const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const link = (url, label) => `<a href="${escape(url)}">${escape(label)}</a>`;
const pages = [
  `<section><p class="kicker">STAC INGESTION STUDIO / ACCEPTANCE</p><h1>Studio UI test guide</h1><p class="lead">Review, export and verify the publishing boundary.</p>
  <p>Use an authorized Studio test installation and a dedicated browser profile. Extract ${kitVersion}.zip for the synthetic fixtures and aerial-test-v1.zip for the real imagery examples. Both are served at the test installation.</p>
  <p>Record results in scorecard.csv. Run on desktop and phone. A lack of access to an approved test source or test Geoportal is a blocked case, not a pass.</p>
  <div class="note">Real aerial data is CC BY 4.0, with attribution included. Other image fixtures are synthetic. This guide does not authorize uploads, cloud access changes or publication.</div></section>`,
  `<section><p class="kicker">REAL AERIAL JOURNEY / RA</p><h1>Two folders, one STAC batch</h1>
  <p class="start">Start with an empty batch in a dedicated test session. Extract aerial-test-v1.zip; keep its two imagery subfolders separate.</p>
  <ol>
  <li>Have the operator mount the extracted sample folder read-only and approve it for your test account, with a stable imagery hosting address.</li>
  <li>Connect the Server folder in Sources. In Choose imagery, select the TIFF in each subfolder and choose Create STAC.</li>
  <li>Compare each draft to its source card. If required, enter the explicitly labeled representative test time.</li>
  <li>Set Collection ID to <strong>uat-real-aerial</strong>. Review, acknowledge and download the catalog ZIP. Save, reload and confirm both drafts survive.</li>
  </ol><div class="box"><h2>Pass when</h2><p>Two distinct STAC items in one download retain their own bounds, URL and reviewed date. No file uploads or catalog writes.</p></div>
  <p class="note">The source metadata gives acquisition intervals, not exact exposure times. Use the interval start only as an explicitly chosen test timestamp. Retain ATTRIBUTION.txt with your test outputs.</p></section>`,
  ...aerial.map((source, i) => `<section><p class="kicker">REAL AERIAL SOURCE ${i + 1} / CC BY 4.0</p><h1>${escape(source.title)}</h1>
    <dl><dt>Folder / file within the approved source</dt><dd>${escape(source.path)}</dd>
    <dt>Acquisition interval from the publisher</dt><dd>${escape(source.acquisitionStart)} to ${escape(source.acquisitionEnd)}</dd>
    <dt>Representative timestamp for this UI test</dt><dd>${escape(source.testingDatetime)}</dd>
    <dt>Verified TIFF header</dt><dd>${source.width} x ${source.height} pixels; ${source.bands} bands; EPSG:${source.epsg}; ${(source.bytes / 1e6).toFixed(2)} MB</dd>
    <dt>Expected WGS84 bbox [west, south, east, north]</dt><dd>${escape(JSON.stringify(source.bbox))}</dd>
    <dt>Attribution</dt><dd>${escape(source.attribution)}</dd>
    <dt>Original asset</dt><dd>${link(source.sourceUrl, source.sourceUrl)}</dd>
    <dt>Licence and platform statement</dt><dd>${link(source.licenseUrl, "Creative Commons Attribution 4.0")} / ${link(source.licenseStatement, "OpenAerialMap licence statement")}</dd>
    <dt>SHA-256 of the downloaded TIFF</dt><dd>${escape(source.sha256)}</dd></dl>
    <p class="note">${escape(source.alteration)} Header bounds were compared to the OAM metadata; a small pixel window was decoded. This is a readable-file check, not an independent accuracy assessment.</p></section>`),
  `<section><p class="kicker">REFERENCE / KEEP HANDY</p><h1>Test values &amp; checkpoints</h1>
  <dl><dt>Source name</dt><dd>UAT Coastal</dd><dt>Collection ID</dt><dd>uat-coastal</dd><dt>Acquisition time</dt><dd>${acquisition}</dd><dt>Illustrative asset base in the metadata fixtures (not served)</dt><dd>${escape(assetBase)}</dd></dl>
  <h2>Bounds: west, south, east, north</h2><p>coastal-a: [4, 52.8, 4.2, 53]<br>coastal-b: [4.2, 52.9, 4.4, 53.1]<br>updated coastal-a: [4, 52.8, 4.3, 53]</p>
  <p>All synthetic image fixtures are 2 x 2 pixels, except the updated coastal-a (3 x 2). File timestamps are test metadata, never acquisition dates.</p>
  <p>Fixture paths in each case refer to the extracted ZIP. The manifest records file sizes, SHA-256 hashes and intended use. Never select the whole pack for ingestion.</p></section>`,
  ...scenarios.map(s => `<section data-case="${s.id}"><p class="kicker">CASE ${s.id} / UI ACCEPTANCE</p><h1>${escape(s.title)}</h1><p class="start">${escape(s.start)}</p>
    <p class="files"><strong>Files:</strong> ${escape(s.files.join(" • ") || "None")}</p>
    <ol>${s.steps.map(step => `<li>${escape(step)}</li>`).join("")}</ol>
    <div class="box"><h2>Pass when</h2><p>${escape(s.expected)}</p></div><p class="note">${escape(s.note)}</p>
    <p class="result">Result: Pass / Fail / Not applicable / Blocked<br>Evidence / notes: __________________________________</p></section>`)
];
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>STAC Studio UI tests</title><style>
@page { size: A4; margin: 16mm 16mm 18mm; }
* { box-sizing: border-box; } body { margin: 0; color: #20333d; font: 12pt/1.45 Arial, sans-serif; }
section { break-after: page; } section:last-child { break-after: auto; }
h1 { font-size: 26pt; line-height: 1.12; margin: 6mm 0 4mm; color: #006fa6; }
h2 { font-size: 14pt; margin: 3mm 0 2mm; } p { margin: 0 0 3mm; } a { color: #006fa6; overflow-wrap: anywhere; }
.kicker { font-size: 8pt; letter-spacing: .12em; color: #52656f; } .lead { font-size: 15pt; }
.start { font-weight: bold; } .files, dd { overflow-wrap: anywhere; } .files { font-size: 10.5pt; }
ol { padding-left: 5mm; } li { margin-bottom: 3mm; }
.box { background: #edf5fa; padding: 3mm; border-left: 1mm solid #007ac2; margin: 4mm 0; break-inside: avoid; }
.box p:last-child { margin-bottom: 0; } .box h2 { margin-top: 0; }
.note { font-size: 10.5pt; color: #52656f; } .result { border-top: 1px solid #ccd6dd; padding-top: 3mm; font-size: 10.5pt; margin-top: 4mm; }
dt { font-weight: bold; margin-top: 3mm; } dd { margin: 0; font-size: 9.5pt; }
</style></head><body>${pages.join("")}</body></html>`;
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(html);
  const pdf = await page.pdf({
    preferCSSPageSize: true, printBackground: true, displayHeaderFooter: true,
    headerTemplate: "<span></span>",
    footerTemplate: '<div style="width:100%;text-align:center;font:8px Arial;color:#52656f">STAC Studio / UI Acceptance / <span class="pageNumber"></span> of <span class="totalPages"></span></div>'
  });
  await put("guide.pdf", pdf, "Printable guide; real aerial journey, two source cards and synthetic cases");
} finally { await browser.close(); }
await writeFile(join(root, "manifest.json"), json({ version: 1, fixtureType: "synthetic-edge-cases", files: manifest }));
await utimes(join(root, "manifest.json"), epoch, epoch);
const archive = resolve("public", `${kitVersion}.zip`);
execFileSync("zip", ["-X", "-q", "-r", archive, "."], { cwd: root });
const aerialArchive = resolve("public/aerial-test-v1.zip");
execFileSync("zip", ["-X", "-q", "-r", aerialArchive, "."], { cwd: aerialRoot });
console.log(json({ root, files: manifest.length + 1, zipBytes: (await readFile(archive)).length, aerialZipBytes: (await readFile(aerialArchive)).length, pdfBytes: (await readFile(join(root, "guide.pdf"))).length }));

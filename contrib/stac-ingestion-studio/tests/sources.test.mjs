import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { boundedCredential, createSources, validateSourceConfig, withStorageAccess } from "../server/sources.mjs";
import { createThumbnails } from "../server/thumbnails.mjs";
import { buildItem, extractedDraft, extractedMetadata, importItems, issues } from "../src/domain.ts";
import { parseWorkspace, sourceThumbnailPath } from "../src/workspace.ts";
import { SourceConnection } from "../src/source-client.ts";
import { extractSequentially, extractionHttpError, extractionLabel, WorkerBusy } from "../src/extraction-batch.ts";
import { invalidateGeoportalConfiguration } from "../src/geoportal-config.ts";

test("source access reloads newly saved destinations without copying another destination's roots", async t => {
  const originalFetch = globalThis.fetch;
  const targets = [{ id: "local", label: "Local", target: "https://local.example.test/geoportal" }];
  const calls = [];
  invalidateGeoportalConfiguration();
  t.after(() => { globalThis.fetch = originalFetch; invalidateGeoportalConfiguration(); });
  globalThis.fetch = async (path, init) => {
    calls.push(path);
    if (path === "/api/geoportal/config") return Response.json({
      enabled: true, sourceExtraction: { enabled: true, maxBytes: 536870912 }, defaultTarget: "local", targets
    });
    if (path.endsWith("/session")) return Response.json({ signedIn: true, username: "fixture-user", csrf: "fixture-csrf" });
    if (path.endsWith("/source-roots")) {
      assert.equal(init.headers["X-Studio-CSRF"], "fixture-csrf");
      return Response.json({ roots: path.includes("/local/") ? [{ kind: "server", label: "Open Aerial", location: "/approved", assetBase: "https://imagery.example.test/" }] : [] });
    }
    throw new Error(`Unexpected source fixture request: ${path}`);
  };
  const connection = new SourceConnection();
  connection.targetId = "local";
  await connection.initialize();
  assert.equal(connection.roots.length, 1);
  assert.equal(connection.roots[0].label, "Open Aerial");
  targets.push({ id: "saved-fixture", label: "Saved", target: "https://saved.example.test/geoportal" });
  invalidateGeoportalConfiguration();
  connection.targetId = "saved-fixture";
  await connection.initialize();
  assert.equal(connection.username, "fixture-user");
  assert.deepEqual(connection.roots, []);
  assert.equal(calls.filter(path => path === "/api/geoportal/config").length, 2);
  assert.ok(calls.includes("/api/geoportal/saved-fixture/source-roots"));
});

test("cloud source client requests exact folders and rejects malformed or flattened tree responses", async () => {
  const connection = new SourceConnection();
  const source = { kind: "s3", location: "s3://imagery-test/approved/" };
  const response = {
    location: source.location, folder: "aerial", folders: ["aerial/nested"], otherFiles: ["aerial/readme.txt"],
    files: [{ path: "aerial/image.tif", size: 4, modified: 0, etag: '"v1"' }],
    skippedCount: 1, assetBase: "https://imagery.example.test/approved/", nextCursor: null
  };
  let result = response;
  connection.cloudRequest = async (operation, input) => {
    assert.equal(operation, "list");
    assert.deepEqual(input, { kind: source.kind, location: source.location, cursor: "continuation", folder: "aerial" });
    return result;
  };
  const listing = await connection.list(source, undefined, "continuation", "aerial");
  assert.deepEqual(listing.files, response.files);
  assert.deepEqual(listing.folders, response.folders);
  for (const change of [
    { folder: undefined }, { folder: "another" }, { folders: ["../escape"] }, { folders: ["aerial/nested/deeper"] },
    { folders: ["aerial/image.tif"] }, { otherFiles: ["aerial/../bad.txt"] },
    { files: [{ ...response.files[0], path: "aerial/nested/image.tif" }] },
    { otherFiles: Array(500).fill("aerial/readme.txt") }, { nextCursor: 42 }
  ]) {
    result = { ...response, ...change };
    await assert.rejects(connection.list(source, undefined, "continuation", "aerial"), /folder|inventory|cursor/);
  }
});

test("configured filename timezone reaches cloud and server extraction POSTs but not listings", async () => {
  const connection = new SourceConnection();
  const record = { path: "2026-03-05T04:33:31.830475_filename.jpg", size: 4, modified: 0 };
  const cloudCalls = [];
  connection.cloudRequest = async (operation, input) => {
    cloudCalls.push({ operation, input });
    return operation === "extract" ? report : {
      location: "s3://imagery-test/approved/", folder: "", folders: [], otherFiles: [], files: [], skippedCount: 0,
      assetBase: "https://imagery.example.test/approved/"
    };
  };
  const cloudSource = { kind: "s3", location: "s3://imagery-test/approved/", filenameTimezone: "UTC" };
  await connection.read(cloudSource, record);
  assert.equal(cloudCalls[0].operation, "extract");
  assert.equal(cloudCalls[0].input.filenameTimezone, "UTC");
  await connection.list(cloudSource);
  assert.equal(cloudCalls[1].operation, "list");
  assert.equal(Object.hasOwn(cloudCalls[1].input, "filenameTimezone"), false);

  const serverCalls = [];
  connection.request = async (path, input) => {
    serverCalls.push({ path, input });
    return path === "extract-source" ? report : {
      location: "/approved", files: [], skippedCount: 0, assetBase: "https://imagery.example.test/"
    };
  };
  const serverSource = { kind: "server", location: "/approved", filenameTimezone: "UTC" };
  await connection.read(serverSource, record);
  assert.equal(serverCalls[0].path, "extract-source");
  assert.equal(serverCalls[0].input.filenameTimezone, "UTC");
  await connection.list(serverSource);
  assert.equal(serverCalls[1].path, "source-list");
  assert.equal(Object.hasOwn(serverCalls[1].input, "filenameTimezone"), false);
});

test("device upload client sends only the selected source filename timezone", async t => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input, "https://studio.example.test");
    requests.push(url);
    if (url.pathname.endsWith("/session"))
      return Response.json({ signedIn: true, username: "fixture-user", csrf: "fixture-csrf" });
    assert.equal(url.pathname, "/api/geoportal/local/extract-upload");
    assert.equal(init.method, "POST");
    return Response.json(report);
  };
  const connection = new SourceConnection();
  connection.targetId = "local";
  connection.targets = [{ id: "local", label: "Local", target: "https://geoportal.example.test/geoportal" }];
  const path = "2026-03-05T04:33:31.830475_filename.jpg";
  const record = { path, size: 4, modified: 0 };
  const file = new File(["test"], path, { type: "image/jpeg" });
  const deviceSource = { id: "device-source", name: "Device", kind: "device", location: "Device",
    assetBase: "", inventory: [] };
  await connection.read({ ...deviceSource, filenameTimezone: "UTC" }, record, file, true);
  const upload = requests.find(url => url.pathname.endsWith("/extract-upload"));
  assert.equal(upload.searchParams.get("filenameTimezone"), "UTC");
  requests.length = 0;
  await connection.read(deviceSource, record, file, true);
  const unspecifiedUpload = requests.find(url => url.pathname.endsWith("/extract-upload"));
  assert.equal(unspecifiedUpload.searchParams.has("filenameTimezone"), false);
});

const report = {
  version: 1, category: "photo", geometry: { type: "Point", coordinates: [4, 52] }, bbox: [4, 52, 4, 52],
  properties: { datetime: "2024-06-19T10:23:21.000Z", "oi:camera_heading": 0 },
  asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 },
  extensions: ["https://stac-extensions.github.io/file/v2.1.0/schema.json"],
  facts: ["Source camera metadata"], warnings: ["Capture point, not footprint"], missing: ["license and providers"]
};
test("optional friendly root labels are validated while legacy roots remain supported", () => {
  const root = { kind: "server", location: "/approved", targetId: "local", users: ["tester"] };
  const configuration = label => ({ image: "fixture:1", roots: [{ ...root, label }] });
  assert.equal(validateSourceConfig(configuration("Open Aerial")).roots[0].label, "Open Aerial");
  assert.equal(validateSourceConfig({ image: "fixture:1", roots: [root] }).roots[0].label, undefined);
  for (const label of ["", " ", "x".repeat(81), 12, null])
    assert.throws(() => validateSourceConfig(configuration(label)), /labels/);
});
test("source access initializes after the first destination is configured and clears disabled backend state", async t => {
  const originalFetch = globalThis.fetch;
  let targets = [], enabled = true;
  invalidateGeoportalConfiguration();
  t.after(() => { globalThis.fetch = originalFetch; invalidateGeoportalConfiguration(); });
  globalThis.fetch = async path => {
    if (path === "/api/geoportal/config") return Response.json({
      enabled: true, sourceExtraction: { enabled, maxBytes: 536870912 },
      targets, ...(targets.length ? { defaultTarget: "local" } : {})
    });
    if (path.endsWith("/session")) return Response.json({ signedIn: true, username: "tester", csrf: "fixture-csrf" });
    if (path.endsWith("/source-roots")) return Response.json({ roots: [] });
    throw new Error(`Unexpected source request: ${path}`);
  };
  const connection = new SourceConnection();
  await connection.initialize();
  assert.equal(connection.enabled, false);
  targets = [{ id: "local", label: "First destination", target: "https://geoportal.example.test/geoportal" }];
  invalidateGeoportalConfiguration();
  connection.targetId = "local";
  await connection.initialize();
  assert.equal(connection.enabled, true);
  assert.equal(connection.username, "tester");
  enabled = false; invalidateGeoportalConfiguration();
  await connection.initialize();
  assert.equal(connection.enabled, false);
  assert.equal(connection.username, "");
  assert.deepEqual(connection.roots, []);
});
test("extraction preserves point geometry, zero values and all metadata through workspace and portable export", () => {
  const draft = extractedDraft(report, "photo.jpg");
  draft.href = "https://imagery.example.test/photo.jpg";
  assert.deepEqual(issues(draft, "test", [draft]), []);
  const restored = parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }).drafts[0];
  const item = buildItem(restored, "test");
  assert.equal(item.properties["oi:camera_heading"], 0);
  assert.deepEqual(item.properties["studio:extraction_facts"], report.facts);
  assert.deepEqual(item.properties["studio:extraction_warnings"], report.warnings);
  assert.deepEqual(item.properties["studio:missing_metadata"], report.missing);
  for (const text of [...report.facts, ...report.warnings, ...report.missing])
    assert.ok(item.properties.description.includes(text), text);
  assert.deepEqual(item.geometry, report.geometry);
  assert.deepEqual(item.bbox, report.bbox);
  assert.deepEqual(item.stac_extensions, report.extensions);
  assert.equal(item.assets.data.type, "image/jpeg");
  assert.deepEqual(importItems(item, "photo.json")[0].bbox, report.bbox);
  assert.equal(item.links_s, undefined);
  assert.throws(() => extractedMetadata({ ...report, bbox: [0, 0, 4, 52] }), /geometry/);
  assert.throws(() => extractedMetadata({ ...report, properties: { sys_owner_s: "invented" } }), /unsupported/);
  assert.throws(() => extractedMetadata({ ...report, extensions: ["https://evil.example.test/schema"] }), /unapproved/);
});
test("missing spatial and time metadata stays incomplete and can be saved without fabricated defaults", () => {
  const draft = extractedDraft({ ...report, geometry: null, bbox: null, properties: {}, missing: ["time", "geometry"] }, "photo.jpg");
  assert.equal(draft.datetime, "");
  assert.equal(draft.bbox, null);
  assert.ok(issues(draft, "test", [draft]).length >= 3);
  assert.doesNotThrow(() => parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }));
  assert.throws(() => buildItem(draft, "test"), /Resolve/);
});
test("camera calibration and point statistics survive review, workspace reload and STAC reimport", () => {
  const camera = { ...report, properties: { ...report.properties,
    "oi:camera_pitch": -30, "oi:camera_roll": 10, "oi:horizontal_field_of_view": 90,
    "oi:vertical_field_of_view": 60, "oi:image_rotation": 90,
    "studio:camera_orientation_source": "Skydio CameraOrientationNED; source roll,pitch,yaw NED degrees",
    "studio:camera_focal_length_pixels": [2000, 1500], "studio:image_mirrored": false
  } };
  const pointcloud = { ...report, category: "lidar", properties: {
    datetime: report.properties.datetime, "pc:count": 3, "pc:type": "unknown", "pc:encoding": "las",
    "pc:schemas": [{ name: "Z", size: 8, type: "floating" }],
    "pc:statistics": [{ name: "Z", count: 3, minimum: 10, maximum: 12, average: 11, stddev: 1, variance: 1 }],
    "pc:density": 0.0003, "studio:point_density_area_m2": 10000,
    "studio:point_density_method": "All points / native horizontal bounding rectangle in square metres",
    "studio:point_classification_counts": [{ classification: 2, count: 2 }, { classification: 6, count: 1 }]
  }, asset: { type: "application/vnd.las", roles: ["data"], "file:size": 490 },
  extensions: [...report.extensions, "https://stac-extensions.github.io/pointcloud/v1.0.0/schema.json"] };
  for (const [name, metadata] of [["camera.jpg", camera], ["cloud.las", pointcloud]]) {
    const draft = extractedDraft(metadata, name);
    draft.href = `https://imagery.example.test/${name}`;
    const restored = parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }).drafts[0];
    const item = buildItem(restored, "test");
    const reimported = buildItem(importItems(item, `${name}.json`)[0], "test");
    for (const [field, value] of Object.entries(metadata.properties)) {
      assert.deepEqual(item.properties[field], value, `${name}: ${field}`);
      assert.deepEqual(reimported.properties[field], value, `${name}: reimported ${field}`);
    }
    assert.deepEqual(item.geometry, metadata.geometry);
    assert.deepEqual(item.stac_extensions, metadata.extensions);
  }
});
test("timezone-free filename timestamps stay visible as review metadata without filling STAC datetime", () => {
  const candidate = "2026-03-05T04:33:31.830475";
  const properties = Object.fromEntries(Object.entries(report.properties).filter(([key]) => key !== "datetime"));
  const metadata = { ...report, properties: { ...properties, "studio:filename_datetime_candidate": candidate },
    facts: [`Filename timestamp candidate: ${candidate} (from ${candidate}_filename.jpg).`],
    warnings: ["Filename timestamp has no timezone and is retained only as a review candidate."] };
  const draft = extractedDraft(metadata, `${candidate}_filename.jpg`);
  assert.equal(draft.datetime, "");
  const restored = parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }).drafts[0];
  assert.equal(restored.metadata.properties["studio:filename_datetime_candidate"], candidate);
  assert.ok(restored.warnings.some(warning => warning.includes("no timezone")));
  assert.ok(issues(restored, "test", [restored]).some(issue => issue.includes("acquisition time")));
});
test("generated preview bytes and STAC thumbnail assets survive workspace save and import", () => {
  const thumbnail = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6foAAAAASUVORK5CYII=",
    width: 1, height: 1, method: "Fixture", href: "https://studio.example.test/thumbnails/test.png" };
  const draft = extractedDraft({ ...report, thumbnail }, "photo.jpg");
  draft.href = "https://imagery.example.test/photo.jpg";
  const restored = parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }).drafts[0];
  assert.deepEqual(restored.metadata.thumbnail, thumbnail);
  const item = buildItem(restored, "test");
  assert.equal(item.assets.thumbnail.href, thumbnail.href);
  assert.deepEqual(item.assets.thumbnail.roles, ["thumbnail"]);
  assert.equal(item.assets.thumbnail.type, "image/png");
  assert.ok(!JSON.stringify(item).includes(thumbnail.data), "Binary data does not belong in STAC JSON");
  assert.equal(importItems(item, "item.json")[0].assetKey, "data");
});
async function fixture(t, dependencies = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "studio-sources-test-")));
  const root = join(directory, "source");
  await mkdir(root);
  const config = validateSourceConfig({ image: "stac-studio-extractor:1", maxBytes: 1024, roots: [
    { kind: "server", location: root, targetId: "local", users: ["tester"], assetBase: "https://imagery.example.test/aerial/" },
    { kind: "s3", location: "s3://test-bucket/approved/", region: "eu-west-1", profile: "studio", targetId: "local", users: ["tester"] },
    { kind: "azure", location: "https://testaccount.blob.core.windows.net/imagery/approved/", targetId: "local", users: ["tester"] }
  ] });
  const staging = join(directory, "staging");
  const service = createSources(config, { directory: staging, worker: async () => report, ...dependencies });
  t.after(() => rm(directory, { recursive: true }));
  return { directory, root, staging, service };
}
test("hosted local subfolders produce encoded asset bases without user-entered URLs", async t => {
  const f = await fixture(t);
  const location = join(f.root, "area one");
  await mkdir(location);
  await writeFile(join(location, "photo.jpg"), "test");
  const listing = await f.service.list({ kind: "server", location }, "tester", "local");
  assert.equal(listing.assetBase, "https://imagery.example.test/aerial/area%20one/");
  assert.equal(listing.files[0].path, "photo.jpg");
  assert.equal((await f.service.list({ kind: "server", location: f.root }, "tester", "local")).assetBase, "https://imagery.example.test/aerial/");
});
test("NAS inventory and extraction are bounded, account-scoped, versioned and cleaned up", async t => {
  const workerCalls = [];
  const f = await fixture(t, { worker: async (file, product, filename, filenameTimezone) => {
    workerCalls.push({ file, product, filename, filenameTimezone });
    return report;
  } });
  await writeFile(join(f.root, "photo.jpg"), "test");
  await writeFile(join(f.root, "ignored.txt"), "test");
  const input = { kind: "server", location: f.root };
  assert.deepEqual(f.service.roots("outsider", "local"), { roots: [] });
  assert.deepEqual(f.service.roots("tester", "other"), { roots: [] });
  const approved = f.service.roots("tester", "local").roots;
  assert.equal(approved.length, 3);
  assert.ok(approved.every(root => !("profile" in root) && !("users" in root)));
  await assert.rejects(f.service.list(input, "outsider", "local"), /not approved/);
  await assert.rejects(f.service.list(input, "tester", "other"), /not approved/);
  await assert.rejects(f.service.list({ ...input, location: f.root + "/../" }, "tester", "local"), /canonical/);
  const listing = await f.service.list(input, "tester", "local");
  assert.equal(listing.files.length, 1);
  assert.equal(listing.skippedCount, 1);
  assert.equal(listing.readVerified, false);
  const file = listing.files[0];
  assert.equal((await f.service.extract({ ...input, ...file }, "tester", "local")).category, "photo");
  assert.equal(workerCalls.length, 1);
  assert.equal(workerCalls[0].product, false);
  assert.equal(workerCalls[0].filename, "photo.jpg");
  assert.equal(workerCalls[0].filenameTimezone, undefined);
  await f.service.extract({ ...input, ...file, filenameTimezone: "UTC" }, "tester", "local");
  assert.equal(workerCalls[1].filenameTimezone, "UTC");
  await assert.rejects(f.service.extract({ ...input, ...file, filenameTimezone: "local" }, "tester", "local"),
    /Filename timezone must be UTC/);
  assert.equal(workerCalls.length, 2);
  assert.deepEqual(await readdir(f.staging), []);
  await writeFile(join(f.root, "photo.jpg"), "changed");
  await assert.rejects(f.service.extract({ ...input, ...file }, "tester", "local"), /changed/);
  assert.deepEqual(await readdir(f.staging), []);
  await symlink(join(f.root, "photo.jpg"), join(f.root, "link.jpg"));
  await assert.rejects(f.service.list(input, "tester", "local"), /symlink/);
});
test("provider previews next to an image attach to it instead of becoming items", async t => {
  const f = await fixture(t);
  const location = join(f.root, "africa");
  await mkdir(location);
  for (const name of ["scene.tif", "scene.c1-thumbnail.jpg", "scene.l2a-thumbnail.jpg", "ortho.tif", "ortho.thumbnail.png", "photo.jpg", "orphan_thumb.jpg"])
    await writeFile(join(location, name), "test");
  await mkdir(join(location, "thumbnails"));
  await writeFile(join(location, "thumbnails", "scene_thumbnail.png"), "thumbnail");
  const listing = await f.service.list({ kind: "server", location }, "tester", "local");
  assert.deepEqual(listing.files.map(file => [file.path, file.previews]).sort(), [
    ["orphan_thumb.jpg", undefined], ["ortho.tif", ["ortho.thumbnail.png"]], ["photo.jpg", undefined],
    ["scene.tif", ["scene.c1-thumbnail.jpg", "scene.l2a-thumbnail.jpg", "thumbnails/scene_thumbnail.png"]]
  ]);
  const draft = extractedDraft(report, "scene.tif");
  draft.href = "https://imagery.example.test/aerial/africa/scene.tif";
  draft.previews = ["https://imagery.example.test/aerial/africa/scene.c1-thumbnail.jpg", "https://imagery.example.test/aerial/africa/scene.png-preview.png"];
  const restored = parseWorkspace({ version: 1, drafts: [draft], sources: [], collection: "test", catalog: "" }).drafts[0];
  const item = buildItem(restored, "test");
  assert.deepEqual(item.assets.preview, { href: draft.previews[0], type: "image/jpeg", roles: ["overview"], title: "Provider preview" });
  assert.equal(item.assets["preview-2"].type, "image/png");
  assert.throws(() => parseWorkspace({ version: 1, drafts: [{ ...draft, previews: ["https://x.test/a.jpg?sig=secret"] }], sources: [], collection: "test", catalog: "" }));
});
test("device extraction requires explicit consent, enforces size and cleans failed transfers", async t => {
  const f = await fixture(t);
  const input = { path: "photo.jpg", size: 4, consent: true };
  await assert.rejects(f.service.extract({ ...input, consent: false }, "tester", "local", Readable.from(["test"])), /consent/);
  await assert.rejects(f.service.extract({ ...input, size: 2048 }, "tester", "local", Readable.from(["test"])), /limit/);
  await assert.rejects(f.service.extract(input, "tester", "local", Readable.from([Buffer.from("too long")])), /exceeded/);
  await assert.rejects(f.service.extract(input, "tester", "local", Readable.from([Buffer.from("x")])), /incomplete/);
  assert.deepEqual(await readdir(f.staging), []);
  assert.deepEqual(await f.service.extract(input, "tester", "local", Readable.from([Buffer.from("test")])), report);
});
test("generated thumbnails remain preview assets even when their source is outside the listing", async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, "thumbnails"));
  await writeFile(join(f.root, "thumbnails", "scene_thumbnail.png"), "test");
  await writeFile(join(f.root, "photo.jpg"), "test");
  const listing = await f.service.list({ kind: "server", location: f.root }, "tester", "local");
  assert.deepEqual(listing.files.map(file => file.path), ["photo.jpg"]);
  await assert.rejects(f.service.extract({
    kind: "device", path: "thumbnails/scene_thumbnail.png", size: 4, consent: true
  }, "tester", "local", Readable.from(["test"])), /valid|source|file/i);
});
test("source extraction stages previews privately for the authenticated account and destination", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-source-previews-"));
  t.after(() => rm(directory, { recursive: true }));
  const thumbnails = createThumbnails("https://studio.example.test", { directory });
  const thumbnail = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6foAAAAASUVORK5CYII=",
    width: 1, height: 1, method: "Fixture", href: "https://untrusted.example.test/preview.png" };
  const f = await fixture(t, { thumbnails, worker: async () => ({ ...report, thumbnail }) });
  await writeFile(join(f.root, "photo.jpg"), "test");
  const source = { kind: "server", location: f.root };
  const listing = await f.service.list(source, "tester", "local");
  const metadata = await f.service.extract({ ...source, ...listing.files[0] }, "tester", "local");
  assert.match(metadata.thumbnail.href, /^https:\/\/studio\.example\.test\/thumbnails\/[a-f0-9]{64}\.png$/);
  assert.equal(metadata.thumbnail.data, thumbnail.data);
  const draft = extractedDraft(metadata, "photo.jpg");
  draft.href = "https://imagery.example.test/photo.jpg";
  const item = buildItem(draft, "test");
  assert.deepEqual(await thumbnails.check([item], "tester", "local"), [metadata.thumbnail.href]);
  await assert.rejects(thumbnails.check([item], "outsider", "local"), /not available/);
  await assert.rejects(thumbnails.check([item], "tester", "other"), /not available/);
  const sourceThumbnail = sourceThumbnailPath("photo.jpg");
  const expectedHref = `https://imagery.example.test/aerial/${sourceThumbnail}`;
  const write = { kind: "server", location: f.root, path: "photo.jpg", etag: listing.files[0].etag,
    thumbnailPath: sourceThumbnail, thumbnailHref: metadata.thumbnail.href, expectedHref };
  assert.deepEqual(await f.service.writeThumbnail(write, "tester", "local"), { href: expectedHref, existed: false });
  assert.deepEqual(await readFile(join(f.root, sourceThumbnail)), Buffer.from(thumbnail.data, "base64"));
  assert.deepEqual(await f.service.writeThumbnail(write, "tester", "local"), { href: expectedHref, existed: true });
  await writeFile(join(f.root, sourceThumbnail), "conflicting bytes");
  await assert.rejects(f.service.writeThumbnail(write, "tester", "local"), /not overwritten/);
  await assert.rejects(readdir(join(directory, "published")), { code: "ENOENT" });
  assert.deepEqual(await readdir(f.staging), []);
});
test("Azure and S3 write missing source thumbnails create-only and reuse identical bytes", async t => {
  const bytes = Buffer.from("generated PNG fixture");
  let azureThumbnail, azureVersion = '"v1"';
  const azure = () => ({
    listBlobsFlat() {
      return { byPage: async function* () { yield { segment: { blobItems: [
        { name: "approved/photo.jpg", properties: { contentLength: 4, lastModified: new Date(0), etag: '"v1"' } }
      ] } }; } };
    },
    getBlobClient(path) {
      return {
        async getProperties() {
          if (path === "approved/photo.jpg") return { etag: azureVersion };
          if (!azureThumbnail) throw Object.assign(new Error("not found"), { statusCode: 404 });
          return { etag: '"thumbnail-v1"', contentLength: azureThumbnail.length };
        },
        async download() { return { readableStreamBody: Readable.from([azureThumbnail]) }; }
      };
    },
    getBlockBlobClient(path) {
      return { async uploadData(value, options) {
        assert.equal(path, "approved/thumbnails/photo_thumbnail.png");
        assert.deepEqual(options.conditions, { ifNoneMatch: "*" });
        assert.equal(options.blobHTTPHeaders.blobContentType, "image/png");
        azureThumbnail = Buffer.from(value);
      } };
    }
  });
  let s3Thumbnail, s3Version = '"v1"';
  const s3 = () => ({
    async send(command) {
      const { name, input } = { name: command.constructor.name, input: command.input };
      if (name === "ListObjectsV2Command") return {
        Contents: [{ Key: "approved/photo.jpg", Size: 4, LastModified: new Date(0), ETag: '"v1"' }],
        IsTruncated: false
      };
      if (name === "HeadBucketCommand") return { BucketRegion: "eu-west-1" };
      if (name === "HeadObjectCommand") {
        if (input.Key === "approved/photo.jpg") return { ETag: s3Version };
        if (!s3Thumbnail) throw Object.assign(new Error("not found"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
        return { ETag: '"thumbnail-v1"', ContentLength: s3Thumbnail.length };
      }
      if (name === "GetObjectCommand") return { Body: Readable.from([s3Thumbnail]) };
      if (name === "PutObjectCommand") {
        assert.equal(input.Key, "approved/thumbnails/photo_thumbnail.png");
        assert.equal(input.IfNoneMatch, "*");
        assert.equal(input.ContentType, "image/png");
        s3Thumbnail = Buffer.from(input.Body);
        return {};
      }
      throw new Error(`Unexpected S3 command: ${name}`);
    }
  });
  for (const [kind, storage, getVersion, setVersion, getThumbnail, href] of [
    ["azure", { azure }, () => azureVersion, value => { azureVersion = value; }, () => azureThumbnail,
      "https://testaccount.blob.core.windows.net/imagery/approved/thumbnails/photo_thumbnail.png"],
    ["s3", { s3 }, () => s3Version, value => { s3Version = value; }, () => s3Thumbnail,
      "https://test-bucket.s3.eu-west-1.amazonaws.com/approved/thumbnails/photo_thumbnail.png"]
  ]) {
    const f = await fixture(t, { ...storage, thumbnails: { generatedBytes: async () => bytes } });
    const location = kind === "azure"
      ? "https://testaccount.blob.core.windows.net/imagery/approved/"
      : "s3://test-bucket/approved/";
    const listing = await f.service.list({ kind, location }, "tester", "local");
    const input = { kind, location, path: "photo.jpg", etag: listing.files[0].etag,
      thumbnailPath: sourceThumbnailPath("photo.jpg"), thumbnailHref: "https://studio.example.test/thumbnails/generated.png",
      expectedHref: href };
    assert.deepEqual(await f.service.writeThumbnail(input, "tester", "local"), { href, existed: false });
    assert.deepEqual(getThumbnail(), bytes);
    assert.deepEqual(await f.service.writeThumbnail(input, "tester", "local"), { href, existed: true });
    assert.deepEqual(getThumbnail(), bytes);
    setVersion('"v2"');
    await assert.rejects(f.service.writeThumbnail(input, "tester", "local"), /changed after extraction/);
    assert.equal(getVersion(), '"v2"');
  }
});
test("S3 thumbnail permission failures identify the exact operation without blaming credentials or masking writes", async t => {
  for (const phase of ["bucket", "source", "thumbnail-head", "thumbnail-read", "thumbnail-write"]) {
    const calls = [];
    const s3 = () => ({
      async send(command) {
        const name = command.constructor.name;
        const thumbnail = command.input.Key?.includes("thumbnails/");
        const current = name === "HeadBucketCommand" ? "bucket"
          : name === "HeadObjectCommand" ? thumbnail ? "thumbnail-head" : "source"
            : name === "GetObjectCommand" ? "thumbnail-read" : "thumbnail-write";
        calls.push(current);
        if (current === phase)
          throw Object.assign(new Error("secret provider body"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
        if (current === "bucket") return { BucketRegion: "eu-west-1" };
        if (current === "source") return { ETag: '"v1"' };
        if (current === "thumbnail-head") {
          if (phase === "thumbnail-write") throw Object.assign(new Error("absent"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
          return { ETag: '"thumb"', ContentLength: 3 };
        }
        throw new Error("Unexpected operation after failed step");
      }
    });
    const f = await fixture(t, { s3, thumbnails: { generatedBytes: async () => Buffer.from("png") } });
    const operation = { bucket: "HeadBucket", source: "HeadObject (source version check)",
      "thumbnail-head": "HeadObject (existing thumbnail check)", "thumbnail-read": "GetObject", "thumbnail-write": "PutObject" }[phase];
    const permission = phase === "bucket" ? "s3:ListBucket" : phase === "thumbnail-write" ? "s3:PutObject" : "s3:GetObject";
    await assert.rejects(f.service.writeThumbnail({
      kind: "s3", location: "s3://test-bucket/approved/", path: "photo.jpg", etag: '"v1"',
      thumbnailPath: sourceThumbnailPath("photo.jpg"), thumbnailHref: "https://studio.example.test/thumbnails/generated.png",
      expectedHref: "https://test-bucket.s3.eu-west-1.amazonaws.com/approved/thumbnails/photo_thumbnail.png"
    }, "tester", "local"), error => error.status === 403 && !error.needsKey
      && error.message.includes(operation) && error.message.includes(permission)
      && error.message.includes("Catalog publication has not started")
      && error.message.includes("does not establish") && !error.message.includes("secret provider"));
    assert.equal(calls.at(-1), phase, "Do not retry or mask a denied thumbnail write with another read");
  }
});
test("worker failures release the single extraction slot and remove staged bytes", async t => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { worker: async () => { entered(); await held; throw new Error("synthetic extractor failure"); } });
  const input = { path: "photo.jpg", size: 4, consent: true };
  const first = f.service.extract(input, "tester", "local", Readable.from([Buffer.from("test")]));
  await ready;
  await assert.rejects(f.service.extract(input, "tester", "local", Readable.from([Buffer.from("test")])),
    error => error.status === 429 && error.code === "extraction_busy");
  await assert.rejects(f.service.extractProduct({ key: "roads.gpkg" }, "tester", "local"),
    error => error.status === 429 && error.code === "extraction_busy");
  const listing = await f.service.productInventory({ kind: "server", location: f.root }, "tester", "local");
  assert.deepEqual(listing.packages, [], "Read-only discovery does not dispatch a worker");
  release();
  await assert.rejects(first, /synthetic extractor/);
  assert.deepEqual(await readdir(f.staging), []);
  await assert.rejects(f.service.extract(input, "tester", "local", Readable.from([Buffer.from("test")])), /synthetic extractor/);
  assert.deepEqual(await readdir(f.staging), []);
});
test("an unmarked 429 is an error, not permission to retry; logs omit provider bodies and signed paths", async () => {
  let calls = 0;
  const details = [];
  const result = await extractSequentially(["denied"], new AbortController().signal, () => true,
    async () => { calls++; throw extractionHttpError(429, false); }, event => details.push(event.detail));
  assert.equal(calls, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.drafts, []);
  assert.match(details.at(-1), /Extraction failed \(429\)/);
  assert.equal(extractionLabel("image.jpg?sig=synthetic-secret", 1), "Entry 2");
  assert.equal(extractionLabel("image%3Fsig%3Dsynthetic-secret.jpg", 2), "Entry 3");
});
test("busy worker backpressure is bounded; nothing later in the batch is submitted or claimed as failed", async t => {
  const waits = [];
  t.mock.method(globalThis, "setTimeout", (callback, ms) => { waits.push(ms); queueMicrotask(callback); return 0; });
  const calls = [];
  const result = await extractSequentially(["done", "busy", "later"], new AbortController().signal, () => true,
    async entry => { calls.push(entry); if (entry === "busy") throw new WorkerBusy(); return [entry]; }, () => {});
  assert.deepEqual(result.drafts, ["done"]);
  assert.equal(result.failed, 0);
  assert.equal(result.skipped, 2);
  assert.ok(waits.length && waits.length < 20 && waits.every(ms => ms >= 1000 && ms <= 8000));
  assert.ok(!calls.includes("later"));
});
test("a cancel during the NAS session check never starts that file or any following file", async t => {
  const run = new AbortController(), connection = new SourceConnection(), calls = [];
  connection.targetId = "local"; connection.targets = [{ id: "local" }];
  t.mock.method(globalThis, "fetch", async path => {
    calls.push(path);
    run.abort();
    return Response.json({ signedIn: true, username: "fixture", csrf: "fixture" });
  });
  const result = await extractSequentially(["a.jpg", "b.jpg"], run.signal, () => true,
    (path, guard) => connection.read({ kind: "server", location: "/approved" }, { path, size: 4 }, undefined, false, guard),
    () => {});
  assert.deepEqual(calls, ["/api/geoportal/local/session"]);
  assert.deepEqual(result.drafts, []);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0);
});
test("S3 paginates exact approved prefixes and uses version-conditioned reads", async t => {
  const calls = [];
  const f = await fixture(t, { s3: root => {
    assert.equal(root.profile, "studio");
    return { async send(command) {
      calls.push(command);
      if (command.constructor.name === "ListObjectsV2Command") {
        assert.equal(command.input.Bucket, "test-bucket");
        assert.equal(command.input.Prefix, "approved/");
        return command.input.ContinuationToken ? { Contents: [], IsTruncated: false }
          : { Contents: [{ Key: "approved/photo.jpg", Size: 4, LastModified: new Date(0), ETag: '"v1"' }],
              IsTruncated: true, NextContinuationToken: "page2" };
      }
      if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "us-west-2" };
      assert.equal(command.input.IfMatch, '"v1"');
      assert.equal(command.input.Key, "approved/photo.jpg");
      return { ContentLength: 4, ETag: '"v1"', Body: Readable.from([Buffer.from("test")]) };
    } };
  } });
  const source = { kind: "s3", location: "s3://test-bucket/approved/" };
  const listing = await f.service.list(source, "tester", "local");
  assert.equal(calls.filter(command => command.constructor.name === "ListObjectsV2Command").length, 2);
  assert.equal(listing.assetBase, "https://test-bucket.s3.us-west-2.amazonaws.com/approved/");
  await f.service.extract({ ...source, ...listing.files[0] }, "tester", "local");
  await assert.rejects(f.service.list({ ...source, location: "s3://test-bucket/approved-other/" }, "tester", "local"), /not approved/);
  assert.deepEqual(await readdir(f.staging), []);
});
test("Azure uses scoped container prefixes and If-Match, not client-provided URLs", async t => {
  const f = await fixture(t, { azure: url => {
    assert.equal(url, "https://testaccount.blob.core.windows.net/imagery");
    return {
      listBlobsFlat(options) {
        assert.equal(options.prefix, "approved/");
        return { byPage: async function* () { yield { segment: { blobItems: [
          { name: "approved/photo.jpg", properties: { contentLength: 4, lastModified: new Date(0), etag: '"v1"' } }
        ] } }; } };
      },
      getBlobClient(path) {
        assert.equal(path, "approved/photo.jpg");
        return { async download(offset, count, options) {
          assert.equal(options.conditions.ifMatch, '"v1"');
          return { contentLength: 4, etag: '"v1"', readableStreamBody: Readable.from([Buffer.from("test")]) };
        } };
      }
    };
  } });
  const source = { kind: "azure", location: "https://testaccount.blob.core.windows.net/imagery/approved/" };
  const listing = await f.service.list(source, "tester", "local");
  await f.service.extract({ ...source, ...listing.files[0] }, "tester", "local");
  await assert.rejects(f.service.list({ ...source, location: source.location.replace("approved/", "elsewhere/") }, "tester", "local"), /not approved/);
});
test("native Docker extracts real raster, photo, video, LAS, LAZ and E57 fixtures", {
  skip: process.env.STUDIO_TEST_EXTRACTOR !== "1", timeout: 180000
}, async t => {
  const root = resolve("test-results/extractor-native");
  const service = createSources(validateSourceConfig({ image: process.env.STUDIO_TEST_EXTRACTOR_IMAGE || "stac-studio-extractor:1", roots: [
    { kind: "server", location: root, targetId: "local", users: ["tester"] }
  ] }));
  const source = { kind: "server", location: root };
  const listing = await service.list(source, "tester", "local");
  const results = {};
  for (const file of listing.files) {
    try { results[file.path] = await service.extract({ ...source, ...file }, "tester", "local"); }
    catch (error) { throw new Error(`Native fixture ${file.path} failed: ${error.message}`, { cause: error }); }
    assert.doesNotThrow(() => extractedMetadata(results[file.path]));
  }
  assert.deepEqual(results["raster.tif"].properties["proj:shape"], [12, 16]);
  assert.equal(results["raster.tif"].properties["proj:epsg"], 32631);
  assert.equal(results["raster.tif"].asset["raster:bands"].length, 2);
  assert.equal(results["raster.tif"].asset["raster:bands"][0].nodata, 65535);
  for (const file of ["raster.jp2", "raster.img"]) {
    assert.deepEqual(results[file].properties["proj:shape"], [12, 16]);
    assert.equal(results[file].properties["proj:epsg"], 32631);
    assert.ok(results[file].geometry);
  }
  assert.equal(results["photo.jpg"].properties["oi:camera_heading"], 0);
  assert.equal(results["photo.jpg"].properties.datetime, "2024-06-19T10:23:21.000Z");
  assert.deepEqual(results["photo.jpg"].geometry, { type: "Point", coordinates: [4, 52] });
  assert.equal(results["missing-gps.png"].geometry, null);
  assert.equal(results["missing-gps.png"].properties.datetime, undefined);
  assert.deepEqual(results["video.mp4"].properties["video:shape"], [48, 64]);
  assert.equal(results["video.mp4"].properties["video:frame_rate"], 12);
  for (const file of ["cloud.las", "cloud.laz"]) {
    assert.equal(results[file].properties["pc:count"], 3);
    assert.equal(results[file].properties["proj:epsg"], 32631);
  }
  assert.equal(results["cloud.e57"].properties["pc:count"], 3);
  await writeFile("test-results/extractor-native-results.json", JSON.stringify(results, null, 2));
  assert.deepEqual(await readdir(".studio-extraction"), []);
});

test("cloud storage tries public access first and reports private paths clearly", async () => {
  const denied = Object.assign(new Error("denied"), { statusCode: 404, code: "ResourceNotFound" });
  const used = [];
  assert.equal(await withStorageAccess(["public", "identity"], async client => { used.push(client); return "listed"; }), "listed");
  assert.deepEqual(used, ["public"]);
  assert.equal(await withStorageAccess(["public", "identity"], async client => {
    if (client === "public") throw denied;
    return "identity";
  }), "identity");
  await assert.rejects(withStorageAccess(["public", "identity"], async client => {
    if (client === "public") throw denied;
    throw Object.assign(new Error("none"), { name: "CredentialUnavailableError" });
  }), error => error.status === 403 && /private or the path does not exist/.test(error.message));
  await assert.rejects(withStorageAccess(["public", "identity"], async () => { throw new Error("boom"); }), /boom/);
});

test("managed identity probe is bounded instead of stalling the request", async () => {
  const started = Date.now();
  const credential = boundedCredential({ getToken: () => new Promise(() => {}) }, 50);
  await assert.rejects(credential.getToken("scope"), error => error.name === "CredentialUnavailableError");
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(await boundedCredential({ getToken: async () => ({ token: "t", expiresOnTimestamp: 1 }) }, 50).getToken("scope"),
    { token: "t", expiresOnTimestamp: 1 });
});

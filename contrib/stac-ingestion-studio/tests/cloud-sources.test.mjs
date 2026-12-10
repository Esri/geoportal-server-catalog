import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createImageryLinks } from "../server/imagery-links.mjs";
import { createCloudSources } from "../server/cloud-sources.mjs";
import { createSdmaSource } from "../server/sdma-source.mjs";
import { createSources, SourceError, validateSourceConfig } from "../server/sources.mjs";

const registration = { method: "arcgis-oauth", portalUrl: "https://portal.example.test", clientId: "studio" };

test("SDMA inventory refuses endpoint overrides, redirects, out-of-project assets and repeating pages", async () => {
  const project = { id: "survey", accounts: ["org:reader"], profile: "test-role", libraryId: "library-" + "0".repeat(32),
    projectId: "project-" + "0".repeat(32), endpoint: "https://1234567890.execute-api.us-west-2.amazonaws.com/2025-04-18" };
  assert.equal(createSdmaSource(), null);
  for (const change of [{ endpoint: "https://site.test/2025-04-18" }, { endpoint: project.endpoint + "/../other" },
    { accounts: ["*"] }, { profile: undefined }, { roleArn: "caller-override" }])
    assert.throws(() => createSdmaSource(JSON.stringify([{ ...project, ...change }])), /SDMA/);
  let fetchPage, calls;
  const source = createSdmaSource(JSON.stringify([project]), {
    credentials: { accessKeyId: "test", secretAccessKey: "test", sessionToken: "test-session" },
    fetch: async () => { calls++; return fetchPage(); }
  });
  const harvest = () => source.harvest("survey", "org:reader");
  await assert.rejects(createSdmaSource(JSON.stringify([project]), {
    credentials: { accessKeyId: "test", secretAccessKey: "test" }, fetch: assert.fail
  }).harvest("survey", "org:reader"), /temporary AWS credentials/);
  calls = 0; fetchPage = () => new Response(null, { status: 307, headers: { location: "https://other.example.test/" } });
  await assert.rejects(harvest(), /HTTP 307/); assert.equal(calls, 1);
  fetchPage = () => Response.json({ assets: [{ assetId: "asset-" + "0".repeat(32), projectId: "other-project" }] });
  await assert.rejects(harvest(), /out-of-project/);
  calls = 0; fetchPage = () => Response.json({ assets: [], nextToken: "same" });
  await assert.rejects(harvest(), /repeated SDMA/); assert.equal(calls, 2);
  calls = 0; fetchPage = () => Response.json({ assets: [], nextToken: String(calls) });
  const bounded = await harvest();
  assert.equal(calls, 10); assert.equal(bounded.truncated, true); assert.equal(bounded.pagesFetched, calls);
  const selected = "asset-" + "a".repeat(32);
  fetchPage = () => Response.json({ projectId: project.projectId, libraryId: "another-library" });
  await assert.rejects(source.harvest("survey", "org:reader", selected), /different SDMA project/);
  calls = 0; fetchPage = () => calls === 1 ? Response.json(project) : Response.json({ files: [{ fileId: "file-" + "a".repeat(32),
    path: "file.tif", size: 13, objectKey: "content/real", assetId: "asset-" + "b".repeat(32) }] });
  await assert.rejects(source.harvest("survey", "org:reader", selected), /out-of-asset/);
});
const location = "https://testaccount.blob.core.windows.net/imagery/approved/";
const config = validateSourceConfig({ image: "worker:1", roots: [
  { kind: "azure", location, users: ["reader"], targetId: "same" },
  { kind: "s3", location: "s3://imagery-test/approved/", region: "us-east-1", profile: "runtime", users: ["reader"], targetId: "different" }
] });

test("direct cloud paths use runtime scope without per-user or Portal-root grants", () => {
  const sources = createSources(config);
  assert.equal(sources.cloudTarget({ kind: "azure", location: location + "sub/" }, "reader", "studio"), "studio");
  assert.equal(sources.cloudTarget({ kind: "s3", location: "s3://imagery-test/open/" }, "any-studio-user", "studio"), "studio");
  assert.throws(() => sources.cloudTarget({ kind: "server", location: "/etc" }, "reader", "studio"), /Choose Blob or S3/);
  assert.throws(() => sources.cloudTarget({ kind: "azure", location: "https://evil.example.test/container" }, "reader", "studio"), /unsigned Azure Blob/);
});

test("Azure and S3 inventory may use only the configured runtime identity", async () => {
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    azure: () => ({ listBlobsFlat: () => ({ byPage: async function* () {
      yield { segment: { blobItems: [{ name: "approved/area.tif", properties: {
        contentLength: 4, lastModified: new Date(0), etag: '"azure-version"'
      } }] } };
    } }) }),
    s3: () => ({ send: async command => {
      assert.equal(command.input.Bucket, "imagery-test");
      if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "eu-west-1" };
      assert.equal(command.input.Prefix, "approved/");
      return { Contents: [{ Key: "approved/area.tif", Size: 4, LastModified: new Date(0), ETag: '"s3-version"' }] };
    }, destroy() {} })
  });
  const azure = await sources.list({ kind: "azure", location }, "reader", "studio", { runtimeIdentity: true });
  assert.deepEqual(azure.files.map(file => file.path), ["area.tif"]);
  const s3 = await sources.list({ kind: "s3", location: "s3://imagery-test/approved/" }, "reader", "studio", { runtimeIdentity: true });
  assert.deepEqual(s3.files.map(file => file.path), ["area.tif"]);
  assert.equal(s3.assetBase, "https://imagery-test.s3.eu-west-1.amazonaws.com/approved/");
  await assert.rejects(sources.list({ kind: "azure", location }, "reader", "studio"), /not approved/);
});

test("S3 cloud browsing traverses more than 2,000 entries and 500 images without a total-folder cap", async () => {
  const total = 5507, paths = [], requests = [], writes = [];
  const source = { kind: "s3", location: "s3://imagery-test/approved/" };
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    keys: { get() { return null; }, async set(...args) { writes.push(args); } },
    s3: () => ({ async send(command) {
      if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "us-east-1" };
      requests.push(command.input);
      assert.equal(command.input.MaxKeys, 500);
      const start = Number(command.input.ContinuationToken || 0), end = Math.min(total, start + 500);
      return { Contents: Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        return { Key: `approved/${index}.${index < 2100 ? "txt" : "tif"}`, Size: 4, LastModified: new Date(0), ETag: `"v${index}"` };
      }), IsTruncated: end < total, ...(end < total ? { NextContinuationToken: String(end) } : {}) };
    }, destroy() {} })
  });
  let cursor, firstCursor, skipped = 0, pages = 0;
  do {
    const result = await sources.list({ ...source, ...(cursor ? { cursor } : {
      credential: { accessKeyId: "A".repeat(20), secretAccessKey: "test-secret" }
    }) }, "reader", "studio", { runtimeIdentity: true, paged: true });
    assert.ok(result.files.length <= 500);
    paths.push(...result.files.map(file => file.path)); skipped += result.skippedCount; pages++;
    cursor = result.nextCursor;
    firstCursor ||= cursor;
    assert.equal(result.assetBase, "https://imagery-test.s3.us-east-1.amazonaws.com/approved/");
  } while (cursor);
  assert.equal(pages, 12);
  assert.equal(paths.length, total - 2100);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(skipped, 2100);
  assert.equal(writes.length, 1, "The supplied key is saved once, not forwarded in continuation requests.");
  assert.equal(requests.length, pages);
  const before = requests.length;
  for (const [user, target, location, token] of [
    ["another-user", "studio", source.location, firstCursor],
    ["reader", "different", source.location, firstCursor],
    ["reader", "studio", "s3://imagery-test/outside/", firstCursor],
    ["reader", "studio", source.location, firstCursor + "tampered"],
    ["reader", "studio", source.location, 42]
  ]) await assert.rejects(sources.list({ ...source, location, cursor: token }, user, target,
    { runtimeIdentity: true, paged: true }), /page|connection/);
  await assert.rejects(sources.list({ ...source, cursor: firstCursor,
    credential: { accessKeyId: "A".repeat(20), secretAccessKey: "test-secret" } }, "reader", "studio",
  { runtimeIdentity: true, paged: true }), /cannot override/);
  assert.equal(requests.length, before, "Invalid continuations do not reach storage.");
  const restarted = createSources(validateSourceConfig({ image: "worker:1", roots: [] }));
  await assert.rejects(restarted.list({ ...source, cursor: firstCursor }, "reader", "studio",
    { runtimeIdentity: true, paged: true }), /no longer valid/);
  const now = Date.now;
  try {
    Date.now = () => now() + 3600001;
    await assert.rejects(sources.list({ ...source, cursor: firstCursor }, "reader", "studio",
      { runtimeIdentity: true, paged: true }), /expired/);
  } finally { Date.now = now; }
});

test("Azure cloud pages resume at the provider token, retain ETags and reject non-advancing pagination", async () => {
  const total = 2507;
  let repeat = false;
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    azure: () => ({ listBlobsFlat: () => ({ byPage: async function* (options) {
      assert.equal(options.maxPageSize, 500);
      const start = Number(options.continuationToken || 0), end = Math.min(total, start + 500);
      yield { continuationToken: repeat ? options.continuationToken : end < total ? String(end) : "",
        segment: { blobItems: Array.from({ length: end - start }, (_, index) => ({
          name: `approved/${start + index}.tif`,
          properties: { contentLength: 4, lastModified: new Date(0), etag: `version-${start + index}` }
        })) } };
      throw new Error("A paged request must stop after one provider page.");
    } }) })
  });
  const paths = [];
  let cursor, first;
  do {
    const result = await sources.list({ kind: "azure", location, ...(cursor ? { cursor } : {}) }, "reader", "studio",
      { runtimeIdentity: true, paged: true });
    assert.match(result.files[0].etag, /^"version-\d+"$/);
    paths.push(...result.files.map(file => file.path));
    cursor = result.nextCursor; first ||= cursor;
  } while (cursor);
  assert.equal(paths.length, total);
  assert.equal(new Set(paths).size, total);
  repeat = true;
  await assert.rejects(sources.list({ kind: "azure", location, cursor: first }, "reader", "studio",
    { runtimeIdentity: true, paged: true }), /did not advance/);
});

test("service continuations cannot fall back to path-first access after the configured role is removed", async () => {
  const root = { kind: "s3", location: "s3://imagery-test/approved/", region: "us-east-1",
    auth: "workload", users: ["reader"], targetId: "studio" };
  let requests = 0, repeated = false;
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [root] }), {
    s3: () => ({ async send(command) {
      if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "us-east-1" };
      requests++;
      return { Contents: [], IsTruncated: true, NextContinuationToken: repeated ? command.input.ContinuationToken : "next" };
    }, destroy() {} })
  });
  const source = { kind: "s3", location: root.location };
  const first = await sources.list(source, "reader", "studio", { runtimeIdentity: true, paged: true });
  assert.ok(first.nextCursor, "Unsupported or empty provider pages still expose the next page.");
  repeated = true;
  await assert.rejects(sources.list({ ...source, cursor: first.nextCursor }, "reader", "studio",
    { runtimeIdentity: true, paged: true }), /did not advance/);
  await sources.configureRoots([]);
  await assert.rejects(sources.list({ ...source, cursor: first.nextCursor }, "reader", "studio",
    { runtimeIdentity: true, paged: true }), /another connection/);
  assert.equal(requests, 2, "Removing a service cannot reuse its cursor with a different provider.");
});

test("S3 hierarchical listing uses delimiter prefixes, preserves source-relative paths and isolates folder cursors", async () => {
  const source = { kind: "s3", location: "s3://imagery-test/approved/" }, requests = [];
  let invalid;
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    s3: () => ({ async send(command) {
      if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "us-east-1" };
      requests.push(command.input);
      assert.equal(command.input.Delimiter, "/");
      const { Prefix: prefix, ContinuationToken: token } = command.input;
      if (invalid) return invalid;
      if (prefix === "approved/") {
        const start = Number(token || 0), end = Math.min(start + 500, 2507);
        return { CommonPrefixes: Array.from({ length: end - start }, (_, i) => ({ Prefix: `approved/scene-${start + i}/` })),
          IsTruncated: end < 2507, ...(end < 2507 ? { NextContinuationToken: String(end) } : {}) };
      }
      assert.equal(prefix, "approved/scene-0/");
      return { CommonPrefixes: [{ Prefix: prefix + "nested/" }], Contents: [
        { Key: prefix, Size: 0 },
        { Key: prefix + "image.tif", Size: 4, LastModified: new Date(0), ETag: '"v1"' },
        { Key: prefix + "readme.txt", Size: 4, LastModified: new Date(0), ETag: '"v1"' }
      ], IsTruncated: false };
    }, destroy() {} })
  });
  let cursor, first, count = 0;
  do {
    const result = await sources.list({ ...source, folder: "", ...(cursor ? { cursor } : {}) }, "reader", "studio",
      { runtimeIdentity: true, paged: true });
    assert.equal(result.files.length, 0);
    count += result.folders.length;
    cursor = result.nextCursor; first ||= cursor;
  } while (cursor);
  assert.equal(count, 2507);
  assert.ok(requests.every(input => input.Prefix === "approved/"), "Root discovery never scans descendants.");
  const before = requests.length;
  await assert.rejects(sources.list({ ...source, folder: "scene-0", cursor: first }, "reader", "studio",
    { runtimeIdentity: true, paged: true }), /another connection/);
  for (const folder of ["../escape", "/absolute", "nested/", "one//two", "one\\two", null, 2])
    await assert.rejects(sources.list({ ...source, folder }, "reader", "studio",
      { runtimeIdentity: true, paged: true }), /relative source folder/);
  assert.equal(requests.length, before);
  const child = await sources.list({ ...source, folder: "scene-0" }, "reader", "studio",
    { runtimeIdentity: true, paged: true });
  assert.deepEqual(child.folders, ["scene-0/nested"]);
  assert.deepEqual(child.files.map(file => file.path), ["scene-0/image.tif"]);
  assert.deepEqual(child.otherFiles, ["scene-0/readme.txt"]);
  assert.equal(child.assetBase, "https://imagery-test.s3.us-east-1.amazonaws.com/approved/");
  for (const result of [
    { CommonPrefixes: [{ Prefix: "outside/" }] },
    { CommonPrefixes: [{ Prefix: "approved/scene-0/nested/deeper/" }] },
    { Contents: [{ Key: "approved/scene-0/nested/image.tif" }] },
    { CommonPrefixes: [{ Prefix: "approved/scene-0/../" }] },
    { CommonPrefixes: [{ Prefix: "approved/scene-0/nested/" }, { Prefix: "approved/scene-0/nested/" }] }
  ]) {
    invalid = result;
    await assert.rejects(sources.list({ ...source, folder: "scene-0" }, "reader", "studio",
      { runtimeIdentity: true, paged: true }), /entry|child|duplicate/);
  }
});

test("Azure hierarchy uses the native one-level listing without flat descendant reads", async () => {
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    azure: () => ({ listBlobsByHierarchy: (delimiter, options) => {
      assert.equal(delimiter, "/"); assert.equal(options.prefix, "approved/aerial/");
      return { byPage: async function* (pageOptions) {
        assert.equal(pageOptions.maxPageSize, 500);
        assert.equal(pageOptions.continuationToken, undefined);
        yield { segment: { blobPrefixes: [{ name: "approved/aerial/nested/" }], blobItems: [
          { name: "approved/aerial/", properties: {} },
          { name: "approved/aerial/image.jp2", properties: { contentLength: 4, lastModified: new Date(0), etag: "v1" } },
          { name: "approved/aerial/info.xml", properties: { contentLength: 4, lastModified: new Date(0), etag: "v2" } }
        ] } };
        throw new Error("Do not read another page implicitly.");
      } };
    } })
  });
  const result = await sources.list({ kind: "azure", location, folder: "aerial" }, "reader", "studio",
    { runtimeIdentity: true, paged: true });
  assert.deepEqual(result.folders, ["aerial/nested"]);
  assert.deepEqual(result.files, [{ path: "aerial/image.jp2", size: 4, modified: 0, etag: '"v1"' }]);
  assert.deepEqual(result.otherFiles, ["aerial/info.xml"]);
});

test("path-only cloud requests use Studio identity and CSRF without Geoportal or caller credential forwarding", async () => {
  let authorizationError, calls = 0, productCalls = 0, supplied, extracted;
  const handler = createCloudSources({
    identity: {
      authorize: async () => { if (authorizationError) throw authorizationError; return { username: "reader", csrf: "csrf" }; },
      registration: () => registration
    },
    targets: () => [
      { id: "same", authentication: registration },
      { id: "different", authentication: { ...registration, clientId: "other" } }
    ],
    defaultTarget: () => "same",
    sources: {
    cloudTarget: (input, user, target) => {
      supplied = { input, user, target };
      return "same";
    },
    list: async (_input, user, target, options) => {
      calls++;
      assert.equal(user, "reader"); assert.equal(target, "same");
      assert.deepEqual(options, { runtimeIdentity: true, paged: true });
      return { files: [], location };
    },
    extract: async (_input, user, target, upload, consume, runtimeIdentity) => {
      calls++;
      extracted = _input;
      assert.equal(user, "reader"); assert.equal(target, "same");
      assert.equal(upload, undefined); assert.equal(consume, undefined); assert.equal(runtimeIdentity, true);
      return { version: 1 };
    },
    productInventory: async (_input, user, target, runtimeIdentity) => {
      productCalls++;
      assert.equal(user, "reader"); assert.equal(target, "same"); assert.equal(runtimeIdentity, true);
      return { packages: [], diagnostics: [], assetBase: "https://imagery.example.test/" };
    },
    extractProductForSource: async (_input, user, target, runtimeIdentity) => {
      productCalls++;
      assert.equal(user, "reader"); assert.equal(target, "same"); assert.equal(runtimeIdentity, true);
      return { items: [], facts: {}, warnings: [] };
    }
    }
  });
  async function request(input, { csrf = "csrf", path = "/api/sources/list", method = "POST", raw } = {}) {
    const req = Readable.from([Buffer.from(raw ?? JSON.stringify(input))]);
    req.method = method; req.headers = { "content-type": "application/json", "x-studio-csrf": csrf };
    let status, data;
    await handler(req, { writeHead: value => { status = value; }, end: value => { data = JSON.parse(value); } }, new URL(path, "https://studio.example.test"));
    return { status, data };
  }
  assert.equal((await request({ kind: "azure", location })).status, 200);
  assert.deepEqual(supplied, { input: { kind: "azure", location }, user: "reader", target: "same" });
  assert.equal((await request({ kind: "azure", location }, { path: "/api/sources/extract" })).status, 200);
  assert.equal((await request({ kind: "azure", location }, { path: "/api/sources/products-list" })).status, 200);
  assert.equal((await request({ kind: "azure", location, key: "roads.gpkg" },
    { path: "/api/sources/products-extract" })).status, 200);
  for (const path of ["/api/sources/products-list", "/api/sources/products-extract"])
    assert.equal((await request({ kind: "s3", location, runtimeIdentity: true }, { path })).status, 400);
  for (const kind of ["azure", "s3"]) {
    const input = { kind, location, path: "image.jpg", filenameTimezone: "UTC" };
    assert.equal((await request(input, { path: "/api/sources/extract" })).status, 200);
    assert.deepEqual(extracted, input);
    assert.equal((await request(input)).status, 400);
    assert.equal((await request({ ...input, filenameTimezone: "local" }, { path: "/api/sources/extract" })).status, 400);
    for (const key of ["targetId", "profile", "username", "authorization", "runtimeIdentity"])
      assert.equal((await request({ ...input, [key]: "override" }, { path: "/api/sources/extract" })).status, 400);
  }
  assert.equal((await request({ kind: "azure", location }, { csrf: "wrong" })).status, 403);
  assert.equal((await request({ kind: "server", location: "/etc" })).status, 400);
  for (const key of ["targetId", "profile", "username", "authorization", "personalBlob"])
    assert.equal((await request({ kind: "azure", location, [key]: "override" })).status, 400);
  assert.equal((await request({}, { raw: "invalid" })).status, 400);
  assert.equal((await request({}, { raw: "x".repeat(32769) })).status, 413);
  assert.equal((await request({}, { method: "GET" })).status, 405);
  authorizationError = Object.assign(new Error("Sign in"), { status: 401 });
  assert.equal((await request({ kind: "azure", location })).status, 401);
  assert.equal(calls, 4);
  assert.equal(productCalls, 2);
});

test("approved S3 roles are scoped to publisher, destination and prefix across listing, extraction and asset reads", async t => {
  const service = { kind: "s3", location: "s3://imagery-test/approved/", region: "eu-west-1", auth: "workload",
    roleArn: "arn:aws:iam::123456789012:role/StudioReader", label: "Imagery service", users: ["reader"], targetId: "same" };
  const config = validateSourceConfig({ image: "worker:1", roots: [service] });
  assert.throws(() => validateSourceConfig({ image: "worker:1", roots: [{ ...service, profile: "override" }] }), /profile|workload/);
  assert.throws(() => validateSourceConfig({ image: "worker:1", roots: [{ ...service, roleArn: "not-a-role" }] }), /roleArn/);
  assert.throws(() => validateSourceConfig({ image: "worker:1", roots: [{ ...service, auth: "arbitrary" }] }), /workload/);
  let requests = 0;
  const directory = await mkdtemp(join(tmpdir(), "studio-role-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sources = createSources(config, {
    directory,
    keys: { get() { throw new Error("Service reads must not consult personal keys"); } },
    s3: root => {
      assert.equal(root.roleArn, service.roleArn);
      return { send: async command => {
        requests++;
        if (command.constructor.name === "HeadBucketCommand") return { BucketRegion: "eu-west-1" };
        if (command.constructor.name === "ListObjectsV2Command") {
          assert.equal(command.input.Prefix, "approved/");
          return { Contents: [{ Key: "approved/area.tif", Size: 4, LastModified: new Date(0), ETag: '"v1"' }] };
        }
        assert.equal(command.input.Key, "approved/area.tif");
        if (command.constructor.name === "HeadObjectCommand")
          return { ContentLength: 4, ETag: '"v1"', ContentType: "image/tiff" };
        assert.equal(command.input.IfMatch, '"v1"');
        if (command.input.Range) {
          assert.equal(command.input.Range, "bytes=1-2");
          return { Body: Readable.from([Buffer.from("bc")]) };
        }
        return { ContentLength: 4, ETag: '"v1"', Body: Readable.from([Buffer.from("abcd")]) };
      }, destroy() {} };
    }
  });
  assert.deepEqual(sources.connections("reader", "same"), { connections: [{ location: service.location, label: service.label }] });
  assert.deepEqual(sources.connections("other", "same"), { connections: [] });
  assert.deepEqual(sources.connections("reader", "different"), { connections: [] });
  const listed = await sources.list({ kind: "s3", location: service.location }, "reader", "same", { runtimeIdentity: true });
  assert.equal(listed.files[0].path, "area.tif");
  const object = sources.privateAsset(listed.assetBase + "area.tif", "reader", "same");
  assert.deepEqual(object, { kind: "s3", location: service.location, path: "area.tif", service: true });
  const opened = await sources.openAsset(object, "reader", "same", "bytes=1-2");
  assert.deepEqual(opened.range, { start: 1, end: 2 });
  assert.equal((await opened.body.toArray()).map(buffer => buffer.toString()).join(""), "bc");
  await sources.extract({ kind: "s3", location: service.location, path: "area.tif", size: 4, etag: '"v1"' },
    "reader", "same", undefined, async file => assert.equal(await readFile(file, "utf8"), "abcd"), true);
  const links = await createImageryLinks({ origin: "https://studio.example.test", sources, secret: Buffer.alloc(32, 1),
    targetOrigin: () => "https://geoportal.example.test",
    identity: { async authorizeAsset(req) {
      if (req.headers.cookie !== "viewer=authorized") throw Object.assign(new Error("Sign in"), { status: 401 });
    } } });
  const items = [{ assets: { data: { href: listed.assetBase + "area.tif" },
    thumbnail: { href: listed.assetBase + "preview.png", type: "image/png", roles: ["thumbnail"] } } }];
  assert.equal(links.rewrite(items, "reader", "same", { owner: "org:reader", groups: [] }), 2);
  const assetUrl = new URL(items[0].assets.data.href);
  const claim = JSON.parse(Buffer.from(assetUrl.pathname.split("/")[2].split(".")[0], "base64url"));
  assert.equal(claim.s, true);
  assert.equal(claim.q.service, true);
  const server = createServer((req, res) => void links.handle(req, res, new URL(req.url, "http://localhost").pathname));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}${assetUrl.pathname}`;
  const response = await fetch(url, { headers: { Cookie: "viewer=authorized", Range: "bytes=1-2" } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), "bc");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const before = requests;
  assert.equal((await fetch(url)).status, 401);
  for (const [user, target, location] of [["other", "same", service.location],
    ["reader", "different", service.location], ["reader", "same", "s3://imagery-test/outside/"]])
    await assert.rejects(sources.list({ kind: "s3", location }, user, target, { runtimeIdentity: true }), /not approved/);
  for (const [user, target] of [["other", "same"], ["reader", "different"]])
    await assert.rejects(sources.openAsset(object, user, target), /no longer available/);
  await assert.rejects(sources.openAsset({ ...object, location: "s3://imagery-test/outside/" }, "reader", "same"), /no longer available/);
  await assert.rejects(sources.list({ kind: "s3", location: service.location,
    credential: { accessKeyId: "A".repeat(20), secretAccessKey: "secret" } }, "reader", "same", { runtimeIdentity: true }), /do not supply access keys/);
  assert.equal(requests, before);
  await sources.configureRoots([]);
  await assert.rejects(sources.openAsset(object, "reader", "same"), /no longer available/);
  assert.equal((await fetch(url, { headers: { Cookie: "viewer=authorized" } })).status, 404);
  assert.equal(requests, before, "Denied and revoked signed links must not read storage");
});

test("S3 connection discovery uses Studio identity and rejects client runtime overrides", async () => {
  const handler = createCloudSources({
    identity: { authorize: async () => ({ username: "reader", csrf: "csrf" }) },
    targets: () => [], defaultTarget: () => "same",
    sources: { connections(user, target) {
      assert.equal(user, "reader"); assert.equal(target, "same");
      return { connections: [{ location: "s3://imagery-test/approved/", label: "Imagery service" }] };
    } }
  });
  async function request(input, csrf = "csrf") {
    const req = Readable.from([Buffer.from(JSON.stringify(input))]);
    req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": csrf };
    let status, result;
    await handler(req, { writeHead(value) { status = value; }, end(value) { result = JSON.parse(value); } },
      new URL("https://studio.example.test/api/sources/connections"));
    return { status, result };
  }
  assert.equal((await request({ kind: "s3" })).status, 200);
  assert.equal((await request({ kind: "s3" }, "wrong")).status, 403);
  for (const field of ["profile", "roleArn", "username", "targetId"])
    assert.equal((await request({ kind: "s3", [field]: "override" })).status, 400);
});

test("static STAC catalog crawl is dispatched to the configured crawler behind the usual identity and CSRF checks", async () => {
  let authorizationError, calledWith;
  const handler = createCloudSources({
    identity: {
      authorize: async () => { if (authorizationError) throw authorizationError; return { username: "reader", csrf: "csrf" }; }
    },
    targets: () => [], defaultTarget: () => undefined,
    sources: {},
    staticStac: { crawl: async url => { calledWith = url; return { items: [], itemCount: 0, documentsFetched: 1, truncated: false }; } }
  });
  async function request(input, csrf = "csrf") {
    const req = Readable.from([Buffer.from(JSON.stringify(input))]);
    req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": csrf };
    let status, result;
    await handler(req, { writeHead(value) { status = value; }, end(value) { result = JSON.parse(value); } },
      new URL("https://studio.example.test/api/sources/stac-crawl"));
    return { status, result };
  }
  const ok = await request({ url: "https://example.test/catalog.json", consent: true });
  assert.equal(ok.status, 200);
  assert.equal(calledWith, "https://example.test/catalog.json");
  assert.deepEqual(ok.result, { items: [], itemCount: 0, documentsFetched: 1, truncated: false });

  calledWith = undefined;
  assert.equal((await request({ url: "https://example.test/catalog.json", consent: true }, "wrong")).status, 403);
  assert.equal((await request({ url: "https://example.test/catalog.json", runtimeIdentity: true, consent: true })).status, 400);
  assert.equal((await request({ url: "https://example.test/catalog.json" })).status, 400);
  authorizationError = new SourceError(401, "Please sign in.");
  assert.equal((await request({ url: "https://example.test/catalog.json", consent: true })).status, 401);
  assert.equal(calledWith, undefined);

  const noCrawler = createCloudSources({
    identity: { authorize: async () => ({ username: "reader", csrf: "csrf" }) },
    targets: () => [], defaultTarget: () => undefined, sources: {}
  });
  const req = Readable.from([Buffer.from(JSON.stringify({ url: "https://example.test/catalog.json" }))]);
  req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": "csrf" };
  let status;
  await noCrawler(req, { writeHead(value) { status = value; }, end() {} }, new URL("https://studio.example.test/api/sources/stac-crawl"));
  assert.equal(status, 503);
});

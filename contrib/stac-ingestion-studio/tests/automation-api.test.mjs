import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createAutomationApi } from "../server/automation-api.mjs";
import { createCloudSources } from "../server/cloud-sources.mjs";
import { createSdmaSource } from "../server/sdma-source.mjs";
import { crawlStaticStac } from "../server/static-stac-source.mjs";
import { buildItem, manualDraft } from "../src/domain.ts";

test("HTTP/OpenAPI and MCP harvest authorized STAC, SDMA assets and selected file pages without returning signed URLs", async t => {
  const origin = "https://studio.example.test", account = "org:reader";
  const identity = { async authorize(req) {
    if (!req.headers.cookie) throw Object.assign(new Error("Please sign in."), { status: 401 });
    req.studioAccount = { key: req.headers.cookie === "user=reader" ? account : "org:other" };
    return { csrf: "fixture-csrf" };
  } };
  const root = "https://catalog.example.test/stac/items";
  const source = { id: "survey", accounts: [account], profile: "fixture-role", libraryId: "library-" + "0".repeat(32),
    projectId: "project-" + "1".repeat(32), endpoint: "https://1234567890.execute-api.us-west-2.amazonaws.com/2025-04-18" };
  const assetUrl = `${source.endpoint}/iam/libraries/${source.libraryId}/projects/${source.projectId}/assets`;
  const assetId = "asset-" + "a".repeat(32);
  const requested = [];
  const sdma = createSdmaSource(JSON.stringify([source]), {
    credentials: { accessKeyId: "fixture-id", secretAccessKey: "fixture-key", sessionToken: "fixture-session" },
    fetch: async (url, opts) => {
      requested.push(url);
      assert.equal(opts.redirect, "manual"); assert.equal(opts.method, "GET"); assert.equal(opts.headers.cookie, undefined);
      assert.match(opts.headers.authorization, /^AWS4-HMAC-SHA256 Credential=fixture-id\/\d{8}\/us-west-2\/execute-api\/aws4_request,/);
      assert.equal(opts.headers["x-amz-security-token"], "fixture-session");
      const first = !new URL(url).searchParams.has("nextToken");
      if (url === assetUrl.slice(0, -"/assets".length)) return Response.json({ libraryId: source.libraryId,
        projectId: source.projectId, rootPrefix: "tenant/", s3BucketName: "project-data-example" });
      if (new URL(url).pathname.endsWith("/files")) return Response.json({
        files: [{ fileId: `file-${(first ? "1" : "2").repeat(32)}`, assetId, path: first ? "survey/scene.tif" : "/qa/mask.tif",
          size: 23, mtime: 12345, objectKey: first ? "tenant/store/real key" : "another-tenant/object",
          url: "https://bucket.example.test/private?X-Amz-Signature=private", previews: [{ previewUrl: "private-thumbnail" }] }],
        ...(first ? { nextToken: "files-next" } : {})
      });
      return Response.json({ assets: [{ assetId: `asset-${(first ? "a" : "b").repeat(32)}`, assetName: "Survey",
        projectId: source.projectId, libraryId: source.libraryId, fileCount: 2, thumbnailUrl: "private-thumbnail" }],
        ...(first ? { nextToken: "page +/2" } : {}) });
    }
  });
  let stacCalls = 0;
  const cloudSources = createCloudSources({ identity, sdma, staticStac: { crawl: url => crawlStaticStac(url, {
    fetch: async (href, opts) => {
      stacCalls++; assert.equal(href, root); assert.deepEqual(Object.keys(opts.headers), ["Accept"]);
      return Response.json({ type: "FeatureCollection", features: [{ type: "Feature", stac_version: "1.1.0", id: "upstream",
        assets: { data: { href: "/file.tif" } }, properties: {} }], links: [] });
    }
  }) } });
  const handler = createAutomationApi({ identity, cloudSources, publicOrigin: origin, geoportal: {
    handle() { assert.fail("Harvest must not establish a destination session or publish."); }
  } });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, origin)));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const headers = { origin, "content-type": "application/json", "x-studio-session-csrf": "fixture-csrf", cookie: "user=reader" };
  const post = (route, input, overrides = {}) => fetch(base + route, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(input)
  });
  const openapi = await (await fetch(base + "automation/v1/openapi.json")).json();
  for (const name of ["harvest-stac", "harvest-sdma"]) {
    const schema = openapi.paths["/api/automation/v1/" + name].post.requestBody.content["application/json"].schema.properties.input;
    assert.ok(schema.required.includes("consent")); assert.equal(schema.additionalProperties, false);
  }
  const input = { input: { connectionId: "survey", consent: true } }, api = "automation/v1/harvest-sdma";
  assert.equal((await post(api, input, { cookie: "" })).status, 401);
  assert.equal((await post(api, input, { cookie: "user=other" })).status, 403);
  assert.equal((await post(api, input, { origin: "https://other.example.test" })).status, 403);
  assert.equal((await post(api, input, { "x-studio-session-csrf": "" })).status, 403);
  assert.equal((await post(api, { input: { ...input.input, endpoint: "https://bad.example" } })).status, 400);
  assert.equal((await post(api, { input: { connectionId: "survey" } })).status, 400);
  assert.deepEqual(requested, []);
  const response = await post(api, input); const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result)); assert.equal(result.assetCount, 2);
  assert.equal(result.truncated, false); assert.ok(!JSON.stringify(result).includes("private-thumbnail"));
  assert.deepEqual(requested, [assetUrl + "?maxResults=50", assetUrl + "?maxResults=50&nextToken=page+%2B%2F2"]);
  const mcp = async (method, params) => (await (await post("mcp", { jsonrpc: "2.0", id: 1, method, params }, {
    "mcp-protocol-version": "2025-06-18", accept: "application/json, text/event-stream"
  })).json()).result;
  const listed = await mcp("tools/list", {});
  assert.deepEqual(listed.tools.filter(tool => tool.name.startsWith("studio_harvest_")).map(tool => tool.annotations),
    [1, 2].map(() => ({ readOnlyHint: true, destructiveHint: false, openWorldHint: true })));
  const call = args => mcp("tools/call", { name: "studio_harvest_stac", arguments: { input: args } });
  assert.equal((await call({ url: root, consent: false })).isError, true); assert.equal(stacCalls, 0);
  // Background reads belong to Studio's browser session, whose jobs an automation credential cannot poll.
  assert.equal((await post("automation/v1/harvest-stac", { input: { url: root, consent: true, background: true } })).status, 400);
  assert.equal(stacCalls, 0);
  const harvest = await call({ url: root, consent: true });
  assert.equal(harvest.structuredContent.items[0].assets.data.href, "https://catalog.example.test/file.tif");
  assert.equal(stacCalls, 1);
  requested.length = 0;
  assert.equal((await post(api, { input: { ...input.input, assetId: "../other" } })).status, 400);
  assert.equal((await post(api, { input: { ...input.input, assetId } }, { cookie: "user=other" })).status, 403);
  assert.deepEqual(requested, []);
  const fileResult = await mcp("tools/call", { name: "studio_harvest_sdma", arguments: { input: { ...input.input, assetId } } });
  const fileUrl = assetUrl + `/${assetId}/files?maxResults=50`;
  assert.deepEqual(requested, [assetUrl.slice(0, -"/assets".length), fileUrl, fileUrl + "&nextToken=files-next"]);
  const files = fileResult.structuredContent.files;
  assert.deepEqual([files[0].name, files[0].path, files[0].s3Bucket, files[0].objectKey, files[0].s3Uri],
    ["scene.tif", "survey/scene.tif", "project-data-example", "tenant/store/real key", "s3://project-data-example/tenant/store/real%20key"]);
  assert.equal(files[1].name, "mask.tif"); assert.equal(files[1].s3Uri, undefined); assert.ok(files[1].s3ReferenceNote);
  assert.doesNotMatch(JSON.stringify(fileResult), /private|X-Amz-|another-tenant|fixture-session/i);
});

test("automation dispatch preserves the real cloud schema, ArcGIS account scope, paged inventory and native product keys", async t => {
  const calls = [];
  const identity = { async authorize(req) {
    req.studioAccount = { key: "fixture-org:publisher", username: "publisher" };
    return { csrf: "studio-csrf", username: "publisher" };
  } };
  const cloudSources = createCloudSources({ identity, targets: () => [], defaultTarget: () => "", sources: {
    cloudTarget(input, user) { assert.equal(user, "publisher"); return "registered-cloud"; },
    async list(input, user, target, options) {
      calls.push({ input, user, target, options });
      return { files: [], nextCursor: "next-page" };
    },
    async productInventory(input) { return { packages: [{ key: "scene/metadata.xml" }] }; },
    async extractProductForSource(input, user, target) {
      calls.push({ input, user, target });
      return { items: [{ item: { id: "native", assets: { data: {}, qa: {}, metadata: {} } } }] };
    },
    async extract(input, user, target) { calls.push({ input, user, target }); return { version: 1 }; }
  } });
  const handler = createAutomationApi({ identity, cloudSources, publicOrigin: "https://studio.example.test",
    geoportal: { async handle() { throw new Error("Cloud operations must not inherit a Geoportal account."); } } });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (operation, input) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/automation/v1/${operation}`, {
      method: "POST", headers: { Origin: "https://studio.example.test", "Content-Type": "application/json",
        "X-Studio-Session-CSRF": "studio-csrf", "X-Studio-CSRF": "unrelated-geoportal-csrf" },
      body: JSON.stringify({ input })
    });
    return { status: response.status, value: await response.json() };
  };
  const source = { kind: "s3", location: "s3://approved-bucket/prefix" };
  assert.equal((await call("source-list", { ...source, folder: "", cursor: "reviewed-cursor" })).value.nextCursor, "next-page");
  assert.deepEqual(calls[0], { input: { ...source, folder: "", cursor: "reviewed-cursor" },
    user: "publisher", target: "registered-cloud", options: { runtimeIdentity: true, paged: true } });
  assert.equal((await call("source-products-list", source)).value.packages[0].key, "scene/metadata.xml");
  assert.equal((await call("extract-products", { ...source, key: "scene/metadata.xml" })).status, 400);
  const result = await call("extract-products", { ...source, key: "scene/metadata.xml", consent: true });
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.value.items[0].item.assets), ["data", "qa", "metadata"]);
  assert.equal(calls[1].input.key, "scene/metadata.xml");
  assert.equal("consent" in calls[1].input, false, "Facade consent is not sent as an unsupported cloud field.");
  assert.equal((await call("extract-source", { ...source, path: "scene.tif", size: 100, etag: '"version"', consent: true })).status, 200);
  assert.equal((await call("source-list", { ...source, username: "another-user" })).status, 400);
  assert.equal((await call("source-list", { ...source, credential: { key: "not-accepted" } })).status, 400);
  assert.equal((await call("source-list", { kind: "server", location: "/imagery" })).status, 400);
});

test("API bounds inputs, rejects invalid JSON and exposes exact machine-readable operation contracts", async t => {
  const identity = { async authorize() { return { csrf: "test-csrf" }; } };
  const handler = createAutomationApi({ identity, publicOrigin: "https://studio.example.test", geoportal: {} });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/automation/v1/`;
  const headers = { Origin: "https://studio.example.test", "Content-Type": "application/json", "X-Studio-Session-CSRF": "test-csrf" };
  const post = (data, type = "application/json") => fetch(base + "review", {
    method: "POST", headers: { ...headers, "Content-Type": type }, body: data
  });
  const schema = await (await fetch(base + "schema", { headers })).json();
  assert.ok(schema.operations.some(operation => operation.path.endsWith("confirm-publish")));
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("{}", "text/plain")).status, 415);
  assert.equal((await post("x".repeat(5 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await post(JSON.stringify({ collectionId: "bad/id", items: [{}] }))).status, 400);
  assert.equal((await post('{"collectionId":"valid","items":[{}],"__proto__":{}}')).status, 400);
  assert.equal((await post(JSON.stringify({ collectionId: "valid", items: Array(501).fill({}) }))).status, 400);
  const item = buildItem({ ...manualDraft(), id: "scene", title: "Scene", datetime: "2024-06-08T10:46:31Z",
    bbox: [4, 52, 5, 53], href: "https://imagery.example.test/scene.tif" }, "valid");
  item.properties.datetime = null;
  const review = await post(JSON.stringify({ collectionId: "valid", items: [item] }));
  assert.equal((await review.json()).ready, false);
  assert.equal((await fetch(base + "export-catalog", { method: "POST", headers,
    body: JSON.stringify({ collectionId: "valid", items: [item] }) })).status, 422);
});

test("MCP supports stateless 2026-07-28 discovery alongside the legacy protocol and validates mirrored headers", async t => {
  const identity = { async authorize() { return { csrf: "test-csrf" }; } };
  const handler = createAutomationApi({ identity, publicOrigin: "https://studio.example.test",
    publicAppUrl: "https://studio.example.test/studio/", geoportal: {} });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/mcp`;
  const send = async (method, params = {}, headers = {}) => {
    const body = { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    } } };
    const response = await fetch(endpoint, { method: "POST", headers: {
      Origin: "https://studio.example.test", "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method, "X-Studio-Session-CSRF": "test-csrf", ...headers
    }, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, value: await response.json() };
  };
  const discovery = await send("server/discover");
  assert.equal(discovery.status, 200);
  assert.deepEqual(discovery.value.result.supportedVersions, ["2026-07-28"]);
  assert.equal(discovery.value.result.ttlMs, 3600000);
  assert.equal(discovery.value.result.cacheScope, "public");
  assert.equal(discovery.value.result.resultType, "complete");
  assert.equal(discovery.value.result._meta["io.modelcontextprotocol/serverInfo"].name, "stac-ingestion-studio");
  const listed = await send("tools/list");
  assert.equal(listed.status, 200);
  assert.ok(listed.value.result.tools.some(tool => tool.name === "studio_review"));
  const mismatch = await send("tools/call", { name: "studio_review", arguments: {} },
    { "Mcp-Name": "studio_export_catalog" });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.value.error.code, -32020);
  const unsupported = await fetch(endpoint, { method: "POST", headers: {
    Origin: "https://studio.example.test", "Content-Type": "application/json",
    Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26",
    "Mcp-Method": "tools/list", "X-Studio-Session-CSRF": "test-csrf"
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: {
    "io.modelcontextprotocol/protocolVersion": "2025-03-26",
    "io.modelcontextprotocol/clientCapabilities": {}
  } } }) });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, -32022);
});

test("unauthenticated automation requests return OAuth discovery challenges while schema stays public", async t => {
  let authorizationChecks = 0;
  const identity = { async authorize() { authorizationChecks++; throw Object.assign(new Error("Sign in required."), { status: 401 }); } };
  const handler = createAutomationApi({ identity, publicOrigin: "https://studio.example.test",
    publicAppUrl: "https://studio.example.test/studio/", geoportal: {} });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const metadata = await fetch(base + "/.well-known/oauth-protected-resource/api/mcp");
  assert.equal(metadata.status, 200);
  const metadataValue = await metadata.json();
  assert.equal(metadataValue.resource, "https://studio.example.test/studio/api/mcp");
  assert.deepEqual(metadataValue.authorization_servers, ["https://studio.example.test/studio"]);
  assert.equal(authorizationChecks, 0, "OAuth discovery routes must not fall through to API authentication.");
  const schema = await fetch(base + "/api/automation/v1/schema");
  assert.equal(schema.status, 200);
  const invalidOrigin = await fetch(base + "/api/mcp", { method: "POST",
    headers: { Origin: "https://foreign.example.test", "Content-Type": "application/json",
      Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(invalidOrigin.status, 403);
  assert.equal(authorizationChecks, 0, "MCP Origin must be rejected before authentication.");
  const response = await fetch(base + "/api/automation/v1/review", { method: "POST",
    headers: { Origin: "https://studio.example.test", "Content-Type": "application/json" },
    body: JSON.stringify({ collectionId: "survey", items: [{}] }) });
  assert.equal(response.status, 401);
  assert.equal(authorizationChecks, 1);
  assert.match(response.headers.get("www-authenticate"),
    /resource_metadata="https:\/\/studio\.example\.test\/studio\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
});

test("HTTP API accepts a verified ArcGIS OAuth bearer principal without browser cookies or CSRF", async t => {
  const identity = {
    async authenticateArcGISBearer(token) {
      assert.equal(token, "verified-arcgis-oauth-token");
      return { username: "member", orgId: "organization-1", expires: Date.now() + 60000,
        authorization: { value: token, expires: Date.now() + 60000 } };
    },
    async authorize(req) {
      assert.equal(req.studioBearerPrincipal.username, "member");
      req.studioAccount = { key: "organization-1:member", username: "member" };
      return { username: "member" };
    }
  };
  const handler = createAutomationApi({ identity, publicOrigin: "https://studio.example.test", geoportal: {} });
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const item = buildItem({ ...manualDraft(), id: "scene", title: "Scene", datetime: "2024-06-08T10:46:31Z",
    bbox: [4, 52, 5, 53], href: "https://imagery.example.test/scene.tif" }, "survey");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/automation/v1/review`, {
    method: "POST", headers: { Authorization: "Bearer verified-arcgis-oauth-token", "Content-Type": "application/json" },
    body: JSON.stringify({ collectionId: "survey", items: [item] })
  });
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  assert.equal(value.collectionId, "survey");
});

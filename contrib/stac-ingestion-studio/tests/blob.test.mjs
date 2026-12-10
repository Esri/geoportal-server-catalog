import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { generateKeyPair, SignJWT } from "jose";
import { writeArrayBuffer } from "geotiff";
import { createBlobBackend, validateBlobConfig, approvedLocation } from "../server/blob.mjs";
import { parseBlobLocation } from "../src/blob-location.ts";
import { readRemoteTiff } from "../src/ingest.ts";
import { sameFile, parseWorkspace, inventoryState } from "../src/workspace.ts";

const tenantId = "11111111-1111-4111-8111-111111111111";
const browserClientId = "22222222-2222-4222-8222-222222222222";
const apiClientId = "33333333-3333-4333-8333-333333333333";
const root = "https://imagerydemo.blob.core.windows.net/imagery/approved";
const config = validateBlobConfig({ tenantId, browserClientId, apiClientId, publicOrigin: "https://studio.example.test", allowedRoots: [root] });
const { publicKey, privateKey } = await generateKeyPair("RS256");
const bytes = Buffer.from(writeArrayBuffer([10, 20, 30, 40], {
  width: 2, height: 2, GeographicTypeGeoKey: 4326, GTModelTypeGeoKey: 2,
  ModelPixelScale: [0.1, 0.1, 0], ModelTiepoint: [0, 0, 0, 4, 53, 0]
}));
const etag = '"test-version-1"';
async function token(overrides = {}) {
  return new SignJWT({ tid: tenantId, azp: browserClientId, scp: "access_as_user", roles: ["Imagery.Reader"], ...overrides })
    .setProtectedHeader({ alg: "RS256" }).setIssuer(overrides.iss ?? `https://login.microsoftonline.com/${tenantId}/v2.0`)
    .setAudience(overrides.aud ?? apiClientId).setSubject("fixture-user").setIssuedAt().setExpirationTime(overrides.exp ?? "5m").sign(privateKey);
}
async function fixture(t, options = {}) {
  const calls = [];
  const backend = createBlobBackend(options.disabled ? null : config, {
    resolveKey: publicKey, credential: {},
    containerClient: url => {
      calls.push({ action: "container", url });
      return {
        listBlobsFlat({ prefix }) {
          calls.push({ action: "list", prefix });
          return { byPage: () => (async function* () {
            if (options.listError) throw options.listError;
            yield { segment: { blobItems: (options.names || ["approved/scene a.tif", "approved/notes.txt"])
              .filter(name => name.startsWith(prefix)).map(name => ({
                name, properties: { contentLength: bytes.length, lastModified: new Date("2024-01-01Z"), etag }
              })) } };
          })() };
        },
        getBlobClient(name) {
          return { async download(offset, count, settings) {
            calls.push({ action: "read", name, offset, count, etag: settings.conditions.ifMatch });
            if (options.readError) throw options.readError;
            if (settings.conditions.ifMatch !== etag) throw { statusCode: 412 };
            if (offset >= bytes.length) throw { statusCode: 416 };
            const body = bytes.subarray(offset, offset + count);
            return { etag, contentRange: `bytes ${offset}-${offset + body.length - 1}/${bytes.length}`, readableStreamBody: Readable.from([body]) };
          } };
        }
      };
    }
  });
  const server = createServer((req, res) => void backend.handle(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, query = {}, headers = {}) => fetch(`${url}/api/blob/${path}?${new URLSearchParams(query)}`, { headers });
  return { request, calls, url };
}
test("Blob URLs canonicalize folder boundaries and reject credentials, traversal and unapproved roots", () => {
  assert.equal(parseBlobLocation(root + "/scene%20A/").prefix, "approved/scene A/");
  assert.equal(approvedLocation(config, root + "/child").prefix, "approved/child/");
  for (const value of [root + "?sig=FAKE", root + "#fragment", root + "/../private", root + "/%2e%2e/private",
    root + "/%2fprivate", root + "/a\\b", "http://127.0.0.1/container", "https://user:pass@imagerydemo.blob.core.windows.net/imagery"])
    assert.throws(() => parseBlobLocation(value));
  for (const value of [root + "-other", "https://different.blob.core.windows.net/imagery/approved", "https://imagerydemo.blob.core.windows.net/private"])
    assert.throws(() => approvedLocation(config, value), /outside the approved/);
  assert.throws(() => validateBlobConfig({ ...config, allowedRoots: [] }));
  assert.throws(() => validateBlobConfig({ ...config, publicOrigin: "http://studio.example.test", allowedRoots: [root] }));
});
test("unconfigured Blob API fails closed and never advertises live access", async t => {
  const { request, calls } = await fixture(t, { disabled: true });
  assert.equal((await (await request("config")).json()).enabled, false);
  assert.equal((await request("list", { location: root })).status, 503);
  assert.equal(calls.length, 0);
});
test("Blob authorization rejects unsigned, wrong-client, missing-role, expired and cross-origin requests before storage", async t => {
  const { request, calls } = await fixture(t);
  assert.equal((await request("list", { location: root })).status, 401);
  assert.equal((await request("list", { location: root }, { Authorization: "Bearer fake.token.signature" })).status, 401);
  for (const claims of [{ azp: apiClientId }, { tid: apiClientId }, { roles: [] }, { scp: "unrelated" }])
    assert.equal((await request("list", { location: root }, { Authorization: `Bearer ${await token(claims)}` })).status, 403);
  for (const claims of [{ aud: browserClientId }, { iss: "https://untrusted.example" }])
    assert.equal((await request("list", { location: root }, { Authorization: `Bearer ${await token(claims)}` })).status, 401);
  assert.equal((await request("list", { location: root }, { Authorization: `Bearer ${await token({ exp: 1 })}` })).status, 401);
  assert.equal((await request("list", { location: root }, { Authorization: `Bearer ${await token()}`, Origin: "https://untrusted.example" })).status, 403);
  assert.equal((await request("list", { location: root + "-other" }, { Authorization: `Bearer ${await token()}` })).status, 403);
  assert.equal(calls.length, 0);
});
test("Blob listing reports unsupported entries, verifies bounded bytes, and supports version-checked ranges", async t => {
  const { request, calls } = await fixture(t);
  const headers = { Authorization: `Bearer ${await token()}` };
  const response = await request("list", { location: root }, headers);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const listing = await response.json();
  assert.equal(listing.files[0].path, "scene a.tif");
  assert.equal(listing.skippedCount, 1);
  assert.equal(listing.skipped[0].path, "notes.txt");
  assert.equal(listing.readVerified, true);
  assert.equal(calls.find(call => call.action === "read").count, 16);
  const content = await request("content", { location: root, path: "scene a.tif" }, { ...headers, Range: "bytes=0-7", "If-Match": etag });
  assert.equal(content.status, 206);
  assert.equal(content.headers.get("content-range"), `bytes 0-7/${bytes.length}`);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes.subarray(0, 8));
  assert.equal((await request("content", { location: root, path: "../private.tif" }, headers)).status, 400);
  assert.equal((await request("content", { location: root, path: "scene a.tif" }, headers)).status, 416);
  assert.equal((await request("content", { location: root, path: "scene a.tif" }, { ...headers, Range: "bytes=0-1048576", "If-Match": etag })).status, 416);
  assert.equal((await request("content", { location: root, path: "scene a.tif" }, { ...headers, Range: "bytes=0-7", "If-Match": '"old"' })).status, 409);
});
test("Blob empty, denied, missing and over-capacity listings are distinct and do not return partial success", async t => {
  const headers = { Authorization: `Bearer ${await token()}` };
  for (const [options, status] of [
    [{ names: [] }, 200], [{ listError: { statusCode: 403 } }, 403], [{ listError: { statusCode: 404 } }, 404],
    [{ readError: { statusCode: 403 } }, 403], [{ names: Array.from({ length: 501 }, (_, i) => `approved/${i}.tif`) }, 422],
    [{ names: Array.from({ length: 2001 }, (_, i) => `approved/${i}.txt`) }, 422]
  ]) {
    const { request } = await fixture(t, options);
    const response = await request("list", { location: root }, headers);
    assert.equal(response.status, status);
    const body = await response.json();
    if (status === 200) { assert.deepEqual(body.files, []); assert.equal(body.readVerified, false); }
    else { assert.ok(body.error); assert.equal(body.files, undefined); }
  }
});

test("actual GeoTIFF metadata extraction uses authenticated, version-checked proxy ranges", async t => {
  const { url, calls } = await fixture(t);
  const items = await readRemoteTiff(`${url}/api/blob/content?${new URLSearchParams({ location: root, path: "scene a.tif" })}`, "scene a.tif", {
    Authorization: `Bearer ${await token()}`, "If-Match": etag
  });

  test("Blob versions survive workspace saving and detect same-size same-time replacements", () => {
    const original = { path: "scene.tif", size: 100, modified: 1000, etag: '"version-1"' };
    const replacement = { ...original, etag: '"version-2"' };
    assert.equal(sameFile(original, replacement), false);
    const saved = parseWorkspace({
      version: 1,
      sources: [{ id: "source", name: "Blob imagery", kind: "azure", location: root, assetBase: "", inventory: [original] }],
      drafts: [{
        key: "draft", id: "scene", title: "Scene", datetime: "", href: `${root}/scene.tif`,
        assetKey: "data", bbox: null, source: "geotiff", filename: "scene.tif", facts: [], warnings: [],
        origin: { ...original, sourceId: "source" }
      }],
      collection: "", catalog: ""
    });
    assert.equal(saved.sources[0].inventory[0].etag, original.etag);
    assert.equal(saved.drafts[0].origin.etag, original.etag);
    assert.equal(inventoryState("source", replacement, saved.drafts), "changed");
  });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].bbox, [4, 52.8, 4.2, 53]);
  assert.ok(items[0].facts.includes("2 x 2 pixels"));
  assert.ok(calls.filter(call => call.action === "read").every(call => call.count <= 1024 ** 2 && call.etag === etag));
  await assert.rejects(readRemoteTiff(`${url}/api/blob/content?${new URLSearchParams({ location: root, path: "scene a.tif" })}`, "scene a.tif", {
    Authorization: `Bearer ${await token()}`, "If-Match": '"stale"'
  }), /blob changed|fetch/i);
});

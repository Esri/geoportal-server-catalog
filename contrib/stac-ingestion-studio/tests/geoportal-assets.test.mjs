import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createGeoportalAssets, validateAssetBridge } from "../server/geoportal-assets.mjs";
import { createImageryLinks } from "../server/imagery-links.mjs";

const config = { version: 1, targetId: "age", publicBase: "https://catalog.test/geoportal/studio-assets/",
  portalUrl: "https://portal.test/portal", organizationId: "org" };
const group = "a".repeat(32);
test("Geoportal registers its custom AMD package on its own origin before startup", async () => {
  const script = await readFile(new URL("../integrations/geoportal/studio-assets-package.js", import.meta.url), "utf8");
  for (const context of ["geoportal", "catalog"]) {
    let configuration;
    runInNewContext(script, {
      document: { currentScript: { src: `https://catalog.test/${context}/custom/custom.js` } },
      URL, require(value) { configuration = value; }
    });
    const pkg = configuration.packages[0];
    assert.equal(pkg.name, "custom");
    assert.equal(new URL("studio-assets.js", pkg.location).href,
      `https://catalog.test/${context}/custom/studio-assets.js`);
  }
  assert.throws(() => runInNewContext(script, { document: { currentScript: null }, URL }),
    /must load from a script element/);
});
test("asset bridge configuration is explicit, destination pinned and fail closed", () => {
  const targets = [{ id: "age", target: "https://catalog.test/geoportal",
    authentication: { method: "arcgis-oauth", portalUrl: config.portalUrl } }];
  assert.deepEqual(validateAssetBridge(config, targets), config);
  const enterpriseConfig = { ...config, targetId: "enterprise",
    publicBase: "https://agency.example.org/catalog/studio-assets/", portalUrl: "https://gis.agency.example.org/portal" };
  const portableTargets = [{ id: "enterprise", target: "https://agency.example.org/catalog",
    authentication: { method: "arcgis-oauth", portalUrl: enterpriseConfig.portalUrl } }];
  assert.deepEqual(validateAssetBridge(enterpriseConfig, portableTargets), enterpriseConfig);
  for (const portalUrl of ["https://www.arcgis.com", "https://agency.maps.arcgis.com"])
    assert.throws(() => validateAssetBridge({ ...enterpriseConfig, portalUrl }, [
      { ...portableTargets[0], authentication: { method: "arcgis-oauth", portalUrl } }
    ]), /ArcGIS Enterprise Portals only/);
  for (const change of [{ publicBase: "https://elsewhere.test/geoportal/studio-assets/" },
    { portalUrl: "https://elsewhere.test" }, { publicBase: "https://catalog.test/api/" },
    { organizationId: "" }, { secret: "not-allowed" }, { targetId: "other" }])
    assert.throws(() => validateAssetBridge({ ...config, ...change }, targets));
  assert.equal(createGeoportalAssets(null), null);
});

test("Geoportal sessions enforce current publisher/group identity before any storage read", async t => {
  let time = Date.now(), user = { username: "publisher", orgId: "org", groups: [] }, unavailable = false;
  let pause = null, verificationStarted = null, reads = 0, storageDenied = false;
  const bridge = createGeoportalAssets(config, { now: () => time, fetch: async (url, init) => {
    assert.equal(url, config.portalUrl + "/sharing/rest/community/self");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer synthetic-portal-credential");
    if (pause) { verificationStarted(); await pause; }
    if (unavailable) throw new Error("provider unreachable");
    return Response.json(user);
  } });
  const links = await createImageryLinks({ origin: "https://studio.test", bridge, secret: randomBytes(32),
    identity: { authorizeAsset() { throw new Error("Must not use Studio identity"); } },
    targetOrigin: id => id === "age" ? "https://catalog.test" : "https://other.test",
    sources: { enabled: true, async openAsset(object, owner, target, range, head) {
      reads++;
      if (storageDenied) throw Object.assign(new Error("Storage denied"), { status: 403 });
      if (object.path.endsWith("thumbnail.png")) {
        const pixels = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQiJoGAAGWAQl3aPEZAAAAAElFTkSuQmCC", "base64");
        return { size: pixels.length, body: head ? undefined : Readable.from([pixels]) };
      }
      return { size: 4, range: range ? { start: 1, end: 2 } : null,
        body: head ? undefined : Readable.from([range ? "at" : "data"]) };
    } } });
  const policy = { owner: "org:publisher", groups: [group] };
  const object = { kind: "azure", location: "https://storage.test/private/", path: "area/a.tif" };
  const signed = links.link(object, "publisher", "age", policy);
  assert.ok(signed.startsWith(config.publicBase + "imagery/"));
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://local").pathname;
    if (await bridge.handle(req, res, path) || await links.handle(req, res, path)) return;
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}`;
  const sessionUrl = local + new URL(config.publicBase).pathname + "session";
  const assetUrl = local + new URL(signed).pathname;
  const thumbnail = { ...object, path: "area/thumbnail.png" };
  const thumbnailUrl = local + new URL(links.link(thumbnail, "publisher", "age", policy, thumbnail)).pathname;
  const imageHeaders = { "Sec-Fetch-Dest": "image" };
  const deniedThumbnail = await fetch(thumbnailUrl, { headers: imageHeaders });
  assert.equal(deniedThumbnail.status, 401);
  assert.equal(deniedThumbnail.headers.get("content-type"), "image/gif");
  assert.equal(deniedThumbnail.headers.get("x-studio-asset-error"), "sign-in-required");
  assert.equal(deniedThumbnail.headers.get("cache-control"), "private, no-store");
  assert.match(deniedThumbnail.headers.get("vary"), /Sec-Fetch-Dest/);
  assert.equal(Buffer.from(await deniedThumbnail.arrayBuffer()).subarray(0, 6).toString(), "GIF89a");
  assert.equal(reads, 0, "Blank authorization responses must not read storage");
  const invalidThumbnail = await fetch(local + "/geoportal/studio-assets/imagery/invalid.signature/thumbnail.jpg", { headers: imageHeaders });
  assert.equal(invalidThumbnail.status, 404);
  assert.match(invalidThumbnail.headers.get("content-type"), /^text\/plain/);
  for (const [url, method, extra] of [
    [thumbnailUrl, "GET", {}],
    [thumbnailUrl + "?download=1", "GET", imageHeaders],
    [thumbnailUrl + "?info=1", "GET", imageHeaders],
    [thumbnailUrl, "HEAD", imageHeaders],
    [thumbnailUrl, "GET", { ...imageHeaders, Range: "bytes=0-15" }],
    [assetUrl, "GET", imageHeaders],
    [local + new URL(links.link(thumbnail, "publisher", "age", policy)).pathname, "GET", imageHeaders]
  ]) {
    const response = await fetch(url, { method, headers: extra });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("content-type"), /^text\/plain/);
  }
  const headers = { Origin: "https://catalog.test", "X-Geoportal-Assets": "1",
    Authorization: "Bearer synthetic-portal-credential" };
  async function bootstrap(overrides = {}) {
    return fetch(sessionUrl, { method: "POST", headers: { ...headers, ...overrides } });
  }
  assert.equal((await bootstrap({ Origin: "https://evil.test" })).status, 403);
  assert.equal((await bootstrap({ Authorization: "" })).status, 401);
  assert.equal((await fetch(assetUrl)).status, 401);
  const session = await bootstrap();
  assert.equal(session.status, 200);
  const setCookie = session.headers.get("set-cookie");
  assert.match(setCookie, /Path=\/geoportal\/studio-assets\/; Secure; HttpOnly; SameSite=Strict; Max-Age=300/);
  const cookie = setCookie.split(";")[0];
  const viewer = { Cookie: cookie };
  const native = await fetch(assetUrl, { redirect: "manual", headers: { ...viewer, "Sec-Fetch-Mode": "navigate" } });
  assert.equal(native.status, 200, "Bridge navigation never redirects to a Studio page");
  assert.equal(native.headers.get("location"), null);
  const foreign = new URL(links.link(object, "publisher", "other", policy)).pathname;
  assert.equal((await fetch(local + new URL(config.publicBase).pathname.slice(0, -1) + foreign,
    { headers: viewer })).status, 403, "A destination cannot reuse another target's signed link");
  const original = await fetch(assetUrl + "?download=1", { headers: viewer });
  assert.equal(await original.text(), "data");
  assert.match(original.headers.get("content-disposition"), /^attachment/);
  assert.equal(original.headers.get("cache-control"), "private, no-store");
  const range = await fetch(assetUrl, { headers: { ...viewer, Range: "bytes=1-2" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "at");
  assert.equal((await fetch(assetUrl, { method: "HEAD", headers: viewer })).status, 200);
  assert.equal((await fetch(assetUrl + "?info=1", { headers: viewer })).status, 200);
  const count = reads;
  user = { username: "unrelated", orgId: "org", groups: [] };
  assert.equal((await fetch(assetUrl, { headers: viewer })).status, 401, "Identity must not change in a session");
  const memberSession = await bootstrap();
  const member = { Cookie: memberSession.headers.get("set-cookie").split(";")[0] };
  assert.equal((await fetch(assetUrl, { headers: member })).status, 403, "No admin or generic user bypass");
  const forbiddenThumbnail = await fetch(thumbnailUrl, { headers: { ...member, ...imageHeaders } });
  assert.equal(forbiddenThumbnail.status, 403);
  assert.equal(forbiddenThumbnail.headers.get("x-studio-asset-error"), "access-denied");
  assert.equal(reads, count);
  user.groups = [{ id: group }];
  assert.equal((await fetch(assetUrl, { headers: member })).status, 200);
  const memberThumbnail = await fetch(thumbnailUrl, { headers: { ...member, ...imageHeaders } });
  assert.equal(memberThumbnail.status, 200);
  assert.equal(memberThumbnail.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await memberThumbnail.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  user.groups = [];
  assert.equal((await fetch(assetUrl, { headers: member })).status, 403);
  user.orgId = "other-org";
  assert.equal((await fetch(assetUrl, { headers: member })).status, 403);
  user.orgId = "org"; user.groups = [{ id: group }];
  user.disabled = true;
  assert.equal((await fetch(assetUrl, { headers: member })).status, 403);
  user.disabled = false;
  unavailable = true;
  assert.equal((await fetch(assetUrl, { headers: member })).status, 503);
  const unavailableThumbnail = await fetch(thumbnailUrl, { headers: { ...member, ...imageHeaders } });
  assert.equal(unavailableThumbnail.status, 503);
  assert.match(unavailableThumbnail.headers.get("content-type"), /^text\/plain/);
  unavailable = false;
  storageDenied = true;
  const brokenThumbnail = await fetch(thumbnailUrl, { headers: { ...member, ...imageHeaders } });
  assert.equal(brokenThumbnail.status, 404);
  assert.match(brokenThumbnail.headers.get("content-type"), /^text\/plain/);
  storageDenied = false;
  const before = reads;
  let release;
  pause = new Promise(resolve => { release = resolve; });
  const verifying = new Promise(resolve => { verificationStarted = resolve; });
  const inFlight = fetch(assetUrl, { headers: member });
  await verifying;
  const logout = await fetch(sessionUrl, { method: "DELETE", headers: { ...headers, ...member } });
  assert.equal(logout.status, 200);
  release(); pause = null;
  assert.equal((await inFlight).status, 401);
  assert.equal(reads, before);
  time += 300001;
  assert.equal((await fetch(assetUrl, { headers: viewer })).status, 401);
  assert.equal(reads, before);
  assert.equal(bridge.linkBase("other"), null);
});

test("Geoportal browser hook uses active Portal credential, not Geoportal token, and revokes before sign-out", async () => {
  const code = await readFile(new URL("../integrations/geoportal/studio-assets.js", import.meta.url), "utf8");
  const calls = [], subscribers = new Map(), listeners = new Map(), messages = [];
  function AppUser() {}
  AppUser.prototype.whenAppStarted = () => Promise.resolve();
  AppUser.prototype.signOut = () => { calls.push("application-logout"); };
  AppUser.prototype.isSignedIn = () => true;
  let result, release;
  const bootstrap = new Promise(resolve => { release = resolve; });
  const ctx = { appUser: new AppUser(), geoportal: { arcgisOAuth: { portalUrl: config.portalUrl } } };
  runInNewContext(code, {
    URL, Promise,
    document: { querySelectorAll: () => [], addEventListener: (name, fn) => listeners.set(name, fn) },
    window: { AppContext: ctx, clearTimeout, location: { href: "https://catalog.test/geoportal/", origin: "https://catalog.test" },
      alert: message => messages.push(message) },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (init.method === "POST") await bootstrap;
      return { ok: true, json: async () => ({ expiresIn: 300 }) };
    },
    define(deps, factory) {
      result = factory(AppUser, { findCredential(url) {
        assert.equal(url, config.portalUrl + "/sharing");
        return { token: "synthetic-portal-credential" };
      } }, { subscribe: (name, fn) => subscribers.set(name, fn) }, { SignedIn: "signed-in" },
      { uri: "https://catalog.test/geoportal/custom/studio-assets.js" });
    }
  });
  const opening = result.establish();
  assert.equal(calls[0].url, "/geoportal/studio-assets/session");
  assert.equal(calls[0].init.headers.Authorization, "Bearer synthetic-portal-credential");
  const logout = ctx.appUser.signOut();
  assert.equal(calls.length, 1, "Logout waits for bootstrap so it cannot recreate the session afterwards");
  release();
  await opening; await logout;
  assert.equal(calls[1].init.method, "DELETE");
  assert.equal(calls[2], "application-logout");
  assert.equal(messages.length, 0);
  assert.ok(listeners.has("click"));
  assert.ok(subscribers.has("signed-in"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGeoportalBackend, loadGeoportalConfig, mapLayerLinks, preparePublication, validateGeoportalConfig } from "../server/geoportal.mjs";
import { buildItem, exportBatch, exportStaticCatalog, importItems, manualDraft, samples } from "../src/domain.ts";
import { createSources, validateSourceConfig } from "../server/sources.mjs";
import { isoMetadata, xmlText } from "../src/iso-metadata.ts";
import { AuthenticationError } from "../server/geoportal-auth.mjs";
import { createAutomationApi } from "../server/automation-api.mjs";
import { destinationRequests } from "../server/destination-requests.mjs";
import { vaultDocument } from "../server/document-store.mjs";
import { vaultReceipts } from "../server/receipt-store.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { createJobs } from "../server/jobs.mjs";

const config = validateGeoportalConfig({ publicOrigin: "https://studio.example.test", target: "https://geoportal.example.test/geoportal" });

function mappedFields(value, prefix = "", paths = new Set()) {
  if (Array.isArray(value)) value.forEach(entry => mappedFields(entry, prefix, paths));
  else if (value && typeof value === "object") for (const [key, entry] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    paths.add(path);
    mappedFields(entry, path, paths);
  }
  return paths.size;
}

test("saved import history is authenticated, account/destination scoped, paginated and read-only across restart", async t => {
  const options = {};
  const f = await fixture(t, options);
  assert.equal((await f.call("jobs")).status, 401);
  await f.login();
  assert.deepEqual((await f.call("jobs")).value, { jobs: [], nextOffset: null });
  const ids = [];
  for (let index = 0; index < 23; index++) {
    const id = randomUUID();
    ids.push(id);
    await writeFile(join(f.directory, `${id}.json`), JSON.stringify({
      id, owner: "fixture-user", target: config.target, collectionId: `collection-${index}`,
      state: index === 22 ? "running" : "completed", startedAt: new Date(1700000000000 + index * 1000).toISOString(),
      expectedCollection: { private: "must not appear" },
      items: [{ id: "scene", expected: { properties: { private: "must not appear" } }, submitted: true }]
    }));
  }
  for (const [owner, target] of [["different-user", config.target], ["fixture-user", "https://other.example.test/geoportal"]]) {
    const id = randomUUID();
    await writeFile(join(f.directory, `${id}.json`), JSON.stringify({
      id, owner, target, collectionId: "private-other-account", state: "completed",
      startedAt: new Date().toISOString(), items: []
    }));
  }
  f.restart();
  await f.login();
  const first = await f.call("jobs");
  assert.equal(first.status, 200);
  assert.equal(first.value.jobs.length, 20);
  assert.equal(first.value.nextOffset, 20);
  assert.equal(first.value.jobs[0].id, ids[22]);
  assert.equal(first.value.jobs[0].state, "interrupted");
  assert.deepEqual(Object.keys(first.value.jobs[0]).sort(), ["collectionId", "id", "itemCount", "startedAt", "state"]);
  const second = await f.call("jobs?offset=20");
  assert.equal(second.value.jobs.length, 3);
  assert.equal(second.value.nextOffset, null);
  const all = [...first.value.jobs, ...second.value.jobs];
  assert.equal(new Set(all.map(job => job.id)).size, 23);
  assert.equal(JSON.stringify(all).includes("private"), false);
  assert.equal((await f.call("jobs?offset=-1")).status, 400);
  assert.equal((await f.call("jobs?offset=1.5")).status, 400);
  assert.equal((await f.call("job?id=" + ids[22])).value.state, "interrupted");
  assert.equal(f.writes.length, 0);
  assert.equal(JSON.parse(await readFile(join(f.directory, `${ids[22]}.json`))).state, "running", "History does not rewrite receipts");
  await f.call("logout", {});
  options.identity = "different-user";
  await f.login();
  const otherAccount = await f.call("jobs");
  assert.equal(otherAccount.value.jobs.length, 1);
  assert.equal(otherAccount.value.jobs[0].collectionId, "private-other-account");
  assert.equal((await f.call("job?id=" + ids[22])).status, 403);
});

test("import history skips links and refuses corrupt receipts instead of claiming an empty history", async t => {
  const f = await fixture(t);
  await f.login();
  const id = randomUUID();
  const outside = join(f.directory, "not-a-receipt.txt");
  await writeFile(outside, "not JSON");
  await symlink(outside, join(f.directory, `${id}.json`));
  assert.deepEqual((await f.call("jobs")).value, { jobs: [], nextOffset: null });
  await rm(join(f.directory, `${id}.json`));
  await writeFile(join(f.directory, `${id}.json`), JSON.stringify({
    id, owner: "fixture-user", target: config.target, collectionId: "broken",
    state: "running", startedAt: "invalid date", items: []
  }));
  const broken = await f.call("jobs");
  assert.equal(broken.status, 500);
  assert.match(broken.value.error, /saved import receipt is invalid/i);
  assert.equal(f.writes.length, 0);
});
const COG = "image/tiff; application=geotiff; profile=cloud-optimized";
function batch(count = 2) {
  return { collectionId: "reviewed-imagery", items: Array.from({ length: count }, (_, index) => {
    const item = buildItem({ ...manualDraft(), id: `scene-${index}`, title: `Scene ${index}`, datetime: "2024-06-08T10:46:31Z",
      bbox: [4, 52, 5, 53], href: `https://imagery.example.test/${index}.tif` }, "old-collection", "https://old.example.test/stac");
    item.assets.data.type = COG;
    item.properties["proj:epsg"] = 4326;
    return item;
  }) };
}
test("Geoportal map links advertise only openable georeferenced COG layers", () => {
  const item = batch(1).items[0];
  assert.deepEqual(mapLayerLinks(item), [item.assets.data.href]);
  const variant = change => { const copy = structuredClone(item); change(copy); return mapLayerLinks(copy); };
  assert.deepEqual(variant(copy => { copy.assets.data.type = "image/tiff; application=geotiff"; }), [], "unconfirmed COG");
  assert.deepEqual(variant(copy => { delete copy.properties["proj:epsg"]; }), [], "missing CRS");
  assert.deepEqual(variant(copy => { copy.assets.data.href += "?sig=1"; }), [], "query string hides the extension");
  assert.deepEqual(variant(copy => { copy.geometry = { type: "Point", coordinates: [4, 52] }; }), [], "camera point");
  assert.deepEqual(variant(copy => { copy.assets.data = { href: "https://imagery.example.test/FC_216.jpeg", type: "image/jpeg", roles: ["data"] }; }), [], "photo");
  assert.deepEqual(variant(copy => { copy.assets.data = { href: "https://imagery.example.test/scan.laz", type: "application/vnd.laszip", roles: ["data"] }; }), [], "point cloud");
  assert.deepEqual(variant(copy => {
    copy.assets.data.roles = ["data"];
    copy.assets.visual = { href: "https://imagery.example.test/visual.tif", type: COG, roles: ["visual"] };
  }), ["https://imagery.example.test/visual.tif"], "visual layer preferred");
  const photo = batch(1);
  photo.items[0].assets.data = { href: "https://imagery.example.test/FC_216.jpeg", type: "image/jpeg", roles: ["data"] };
  const prepared = preparePublication(photo, config.target).items[0];
  assert.equal(prepared.links_s, undefined);
  assert.equal(prepared.assets.data.href, "https://imagery.example.test/FC_216.jpeg");
});
test("portable item batches receive server links only for the selected publishing destination", () => {
  const drafts = importItems({ type: "FeatureCollection", features: batch().items }, "source.json");
  const portable = exportBatch(drafts, "reviewed-imagery");
  const before = structuredClone(portable);
  for (const target of ["https://local.example.test/addon-test", "https://azure.example.test/geoportal"]) {
    const published = preparePublication({ collectionId: "reviewed-imagery", items: portable.features }, target);
    assert.equal(published.collection.links.find(link => link.rel === "self").href, target + "/stac/collections/reviewed-imagery");
    for (const [index, item] of published.items.entries()) {
      assert.deepEqual(item.links, [{ rel: "collection", href: target + "/stac/collections/reviewed-imagery", type: "application/json" }]);
      assert.deepEqual(item.assets, portable.features[index].assets);
      assert.deepEqual(item.geometry, portable.features[index].geometry);
    }
  }
  assert.deepEqual(portable, before);
});
test("loadGeoportalConfig derives the reverse-proxy app path from STUDIO_PUBLIC_APP_URL and defaults to none", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-apppath-"));
  t.after(() => rm(directory, { recursive: true }));
  const base = { STUDIO_PUBLIC_ORIGIN: config.publicOrigin, STUDIO_GEOPORTAL_DESTINATIONS: join(directory, "destinations.json") };
  assert.equal((await loadGeoportalConfig(base)).appPath, "");
  assert.equal((await loadGeoportalConfig({ ...base, STUDIO_PUBLIC_APP_URL: `${config.publicOrigin}/studio/` })).appPath, "/studio");
  await assert.rejects(loadGeoportalConfig({ ...base, STUDIO_PUBLIC_APP_URL: "https://other.example.test/studio" }), /origin/i);
});
test("a fresh installation saves and restores its first destination without a seed configuration", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-empty-connections-"));
  const env = { STUDIO_PUBLIC_ORIGIN: config.publicOrigin,
    STUDIO_GEOPORTAL_DESTINATIONS: join(directory, "destinations.json") };
  const initial = await loadGeoportalConfig(env);
  assert.deepEqual(initial.targets, []);
  assert.deepEqual(initial.trustedTargetIds, []);
  assert.equal(await loadGeoportalConfig({}), null);
  await assert.rejects(loadGeoportalConfig({ ...env, STUDIO_PUBLIC_ORIGIN: "http://localhost" }), /HTTPS/);
  const dependencies = {
    studioIdentity: { async authorize(req, level) {
      assert.equal(level, "admin");
      if (req.headers["x-studio-csrf"] !== "fixture-owner")
        throw Object.assign(new Error("Studio operator required."), { status: 403 });
    } },
    fetch: () => { throw new Error("Saving a destination must not contact it."); }
  };
  let backend = createGeoportalBackend(initial, dependencies);
  const server = createServer((req, res) => void backend.handle(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    backend.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/geoportal/`;
  const before = await (await fetch(base + "config")).json();
  assert.equal(before.enabled, true);
  assert.deepEqual(before.targets, []);
  const input = { label: "First Geoportal", target: "https://first.example.test/geoportal", confirm: true };
  const save = headers => fetch(base + "setup/destinations", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(input)
  });
  assert.equal((await save({})).status, 403);
  const response = await save({ "X-Studio-CSRF": "fixture-owner" });
  assert.equal(response.status, 201);
  const saved = await response.json();
  const after = await (await fetch(base + "config")).json();
  assert.equal(after.targets.length, 1);
  assert.equal(after.defaultTarget, saved.added);
  assert.equal(after.target, input.target);
  assert.equal(after.label, input.label);
  assert.equal((await fetch(base + "session")).status, 200, "single-destination compatibility routing works immediately");
  const restored = await loadGeoportalConfig(env);
  assert.equal(restored.defaultTarget, saved.added);
  assert.deepEqual(restored.targets, initial.targets);
  backend.close();
  backend = createGeoportalBackend(restored, dependencies);
  assert.equal((await fetch(base + saved.added + "/session")).status, 200);
});
async function fixture(t, options = {}) {
  const settings = structuredClone(options.config || config);
  const directory = await mkdtemp(join(tmpdir(), "studio-publish-test-"));
  if (options.manageDestinations) {
    settings.destinationFile = join(directory, "destinations.json");
    settings.authenticationFile = settings.destinationFile + ".authentication.json";
    settings.trustedTargetIds = settings.targets.map(target => target.id);
  }
  // Vault mode: saved destinations, sign-in settings, requests and receipts live in the encrypted vault instead of files.
  const receipts = options.vault ? vaultReceipts(options.vault) : undefined;
  if (options.vault) {
    settings.destinationStore = vaultDocument(options.vault, "geoportal", "destinations");
    settings.authenticationStore = vaultDocument(options.vault, "geoportal", "authentication");
    settings.requestsStore = vaultDocument(options.vault, "geoportal", "requests");
    settings.trustedTargetIds = settings.targets.map(target => target.id);
  }
  const writes = [], calls = [];
  const destinations = new Map(settings.targets.map(target => [target.id, { collections: new Map(), items: new Map() }]));
  const { collections, items } = destinations.get(settings.defaultTarget);
  let time = Date.now(), paused, collectionListReads = 0;
  const json = (value, status = 200) => Response.json(value, { status });
  const remote = async (target, init) => {
    if (options.discoveryTarget && target === options.discoveryTarget + "/rest/geoportal") {
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.headers.Cookie, undefined);
      assert.equal(init.redirect, "error");
      calls.push({ destination: "discovery", target, method: init.method });
      return json({ version: "4.0.0", arcgisOAuth: { portalUrl: "https://organization.example.test/portal", appId: "do-not-copy" } });
    }
    const destination = settings.targets.find(entry => target.startsWith(entry.target + "/"));
    assert.ok(destination, "Only the selected approved destination may receive credentials");
    if (!destinations.has(destination.id)) destinations.set(destination.id, { collections: new Map(), items: new Map() });
    const { collections, items } = destinations.get(destination.id);
    calls.push({ destination: destination.id, target, method: init.method });
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Accept, target.endsWith("/xml") ? "application/xml" : target.endsWith("/html") ? "text/html" : "application/geo+json, application/json");
    const url = new URL(target), path = url.pathname.slice(new URL(destination.target).pathname.length);
    const early = await options.onRequest?.(init.method || "GET", path);
    if (early) return early;
    if (path === "/rest/geoportal") {
      if (init.headers.Authorization !== "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64")) return json({}, 401);
      await options.beforeIdentity?.();
      return json({ user: { username: options.identity || "fixture-user", isPublisher: !options.noRole, isAdmin: options.admin === true, isAnonymous: false } });
    }
    if (init.method === "PUT" && /^\/rest\/metadata\/item\/[^/]+\/owner\/[^/]+$/.test(path)) {
      writes.push({ path, method: "PUT", destination: destination.id });
      await options.beforeOwnerWrite?.();
      if (options.denyOwnerAssignment) return json({}, 403);
      if (options.ownerNotImplemented) return new Response("Not Implemented", { status: 501 });
      const item = items.get(decodeURIComponent(path.split("/")[4]));
      assert.ok(item, "Owner assignment may only follow a confirmed item creation");
      if (!options.ignoreOwnerAssignment) item.sys_owner_s = decodeURIComponent(path.split("/")[6]);
      if (options.timeoutAfterOwnerWrite) throw new Error("Synthetic connection loss after owner update");
      return json({ success: true });
    }
    if (init.method === "PUT" && /^\/rest\/metadata\/item\/[^/]+$/.test(path)) {
      const { xml, ...feature } = JSON.parse(init.body);
      const previous = items.get(feature.id);
      assert.equal(path, `/rest/metadata/item/${feature.id}`);
      assert.equal(previous?.sys_owner_s, "fixture-user");
      assert.ok(!Object.keys(feature).some(key => key.startsWith("sys_")));
      writes.push({ path, method: "PUT", destination: destination.id });
      items.set(feature.id, { ...previous, ...feature, sys_xml_clob: xml.replace(/\?>\s*</, ' standalone="no"?><').replaceAll("&quot;", '"') });
      return json({ id: feature.id, status: "updated" });
    }
    if (init.method === "PUT" && path === "/stac/collections") {
      const payload = JSON.parse(init.body);
      writes.push({ path, method: "PUT", payload, destination: destination.id });
      await options.beforeCollectionUpdate?.();
      if (options.denyCollectionUpdate) return json({}, options.denyCollectionUpdate === true ? 403 : options.denyCollectionUpdate);
      if (!options.dropCollectionUpdate) collections.set(payload.id, payload);
      if (options.nonJsonCollectionUpdate)
        return new Response("<html>fixture server error</html>", { status: 500, headers: { "Content-Type": "text/html" } });
      return json({ code: "200", message: "Stac Collection has been updated successfully." });
    }
    if (init.method === "POST") {
      const payload = JSON.parse(init.body);
      writes.push({ path, payload, destination: destination.id });
      if (path === "/stac/collections") {
        if (options.collectionFieldLimit && mappedFields(payload) > options.collectionFieldLimit)
          return new Response("<html>fixture server error</html>", { status: 500, headers: { "Content-Type": "text/html" } });
        collections.set(payload.id, payload);
        if (options.nonJsonCollectionFailure)
          return new Response("<html>fixture server error</html>", { status: 500, headers: { "Content-Type": "text/html" } });
        if (options.pauseCollection) await new Promise(resolve => { paused = resolve; });
        return json({ code: "201" }, 201);
      }
      if (options.collectionIndexLag) assert.ok(collectionListReads > options.collectionIndexLag, "Items must wait for the collection index");
      if (options.requirePointEnvelope && payload.geometry?.type === "Point") {
        assert.deepEqual(payload.envelope_geo, [{ type: "Point", coordinates: payload.geometry.coordinates }]);
        assert.deepEqual(payload.bbox, [...payload.geometry.coordinates, ...payload.geometry.coordinates]);
      }
      if (options.rejectItemResponse) return json(options.rejectItemResponse, 500);
      if (options.rejectItem) return json({ code: "400", message: options.rejectItem }, 400);
      if (options.failSecond && payload.id === "scene-1") return json({ code: "500" }, 500);
      items.set(payload.id, { ...payload, sys_owner_s: options.itemOwner || (options.clearOwner ? null : "fixture-user"),
        ...(options.dropThumbnail ? { thumbnail_s: undefined } : {}) });
      if (options.timeoutAfterWrite) throw new Error("synthetic transport loss after write");
      return json(payload, 201);
    }
    if (path === "/stac/collections") {
      collectionListReads++;
      if (options.invalidCollectionList) return json({ message: "Invalid collection index response" });
      return json({ collections: collectionListReads <= (options.collectionIndexLag || 0) ? [] : [...collections.values()] });
    }
    if (/^\/stac\/collections\/[^/]+\/items$/.test(path)) {
      const members = [...items.values()].filter(item => item.collection === path.split("/")[3]);
      return json({ type: "FeatureCollection", features: members.slice(0, 1),
        ...(options.missingCount ? {} : { numberMatched: String(members.length) }) });
    }
    if (path.startsWith("/rest/metadata/item/")) {
      if (path.endsWith("/xml") || path.endsWith("/html")) {
        const item = items.get(path.split("/").at(-2));
        if (path.endsWith("/xml")) return new Response(options.emptyXml ? "" : item.sys_xml_clob, { headers: { "Content-Type": "application/xml" } });
        if (options.failedHtml) return json({ error: { message: "Empty item XML." } }, 501);
        return new Response(`<html><body>${xmlText(item.properties.title)}</body></html>`, { headers: { "Content-Type": "text/html" } });
      }
      if (options.rejectRead) return json({ code: "400", message: options.rejectRead }, 400);
      const item = items.get(path.split("/").at(-1));
      if (options.unknownItem === path.split("/").at(-1)) return json({ message: "Lookup unavailable" });
      if (options.deniedItem === path.split("/").at(-1)) return json({}, 403);
      if (!item && options.missingHttp) return json({ error: { message: "Id not found." } }, 404);
      return json(item ? { found: true, _source: options.mismatch ? { ...item, bbox: [0, 0, 1, 1] }
        : options.dropProperty ? { ...item, properties: Object.fromEntries(Object.entries(item.properties).filter(([key]) => key !== options.dropProperty)) } : item } : { found: false });
    }
    if (path.startsWith("/stac/allCollections/")) {
      if (options.rawCollection === "redirect") throw new TypeError("Geoportal redirected to its sign-in page");
      if (options.rawCollection === "denied") return json({}, 403);
      const stored = collections.get(path.split("/").at(-1));
      if (stored && options.rawCollectionText)
        return new Response(options.rawCollectionText(stored), { headers: { "Content-Type": "application/json" } });
      return stored ? json(options.rawRecord ? options.rawRecord(stored) : stored) : json({}, 404);
    }
    if (path.startsWith("/stac/collections/")) return collections.has(path.split("/").at(-1))
      ? json(collections.get(path.split("/").at(-1))) : json({}, 404);
    if (path === "/stac/search") {
      if (options.nonJsonSearch) return new Response("<html>Not Acceptable</html>", { status: 406, headers: { "Content-Type": "text/html" } });
      return json({ features: options.noSearch ? [] : [...items.values()].filter(item => item.id === url.searchParams.get("ids"))
        .map(item => options.searchDateMismatch ? { ...item, properties: { ...item.properties, datetime: "2026-11-02T11:52:02.736Z" } } : item) });
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  };
  const readReceipt = async (...args) => {
    const content = await readFile(...args);
    if (options.staleRunningRead && JSON.parse(content).state !== "running") {
      options.staleRunningRead = false;
      return JSON.stringify({ ...JSON.parse(content), state: "running" });
    }
    return content;
  };
  let ownerSignedIn = false;
  const studioIdentity = {
    registration: () => options.studioRegistration || null,
    async assetPolicy(req, groups = []) {
      if (options.assetPolicyError) throw new AuthenticationError(403, "Group access changed.");
      return { owner: req.studioAccount.key, groups };
    },
    // false: any signed-in account; "admin": operator or a named administrator; true: operator only.
    async authorize(req, level) {
      const reject = (status, message) => { throw Object.assign(new Error(message), { status }); };
      if (!ownerSignedIn) reject(401, "Studio ArcGIS sign-in required.");
      if (req.headers.origin !== settings.publicOrigin || req.headers["x-studio-csrf"] !== "owner-csrf") reject(403, "Invalid owner request.");
      options.levels?.push(level);
      if (level === true && options.studioOwner === false) reject(403, "Studio owner required.");
      if (level === "admin" && options.studioOwner === false && !options.studioAdmin) reject(403, "Studio administrator required.");
      return { csrf: "owner-csrf", username: (options.studioAccount || "org:operator").split(":").at(-1) };
    }
  };
  let backend = createGeoportalBackend(options.disabled ? null : settings, { fetch: remote, readReceipt, directory, receipts, studioIdentity, imageryLinks: options.imageryLinks, now: () => time, delay: async () => {}, sources: options.sources, thumbnails: options.thumbnails, automation: options.automation, jobs: options.jobs });
  const server = createServer((req, res) => {
    const account = options.studioAccount || (options.api ? "fixture-org:fixture-user" : "");
    if (account) req.studioAccount = { key: account, username: account.split(":").at(-1) };
    const url = new URL(req.url, "http://localhost");
    if (options.api && (url.pathname.startsWith("/api/automation/") || url.pathname === "/api/mcp")) {
      const api = createAutomationApi({ geoportal: backend, publicOrigin: settings.publicOrigin, identity: {
        async authorize() {
          if (!ownerSignedIn) throw Object.assign(new Error("Studio ArcGIS sign-in required."), { status: 401 });
          return { csrf: "studio-api-csrf" };
        }
      } });
      void api(req, res, url);
    } else void backend.handle(req, res, url);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { backend.close(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api/geoportal/`;
  let cookie = "", csrf = "";
  async function call(path, data, headers = {}) {
    const response = await fetch(base + path, { method: data === undefined ? "GET" : "POST", headers: {
      Origin: settings.publicOrigin, Cookie: cookie, "X-Studio-CSRF": csrf, "Content-Type": "application/json", ...headers
    }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const value = await response.json();
    return { status: response.status, value, headers: response.headers };
  }
  async function login(targetId) {
    const result = await call(targetId ? `${targetId}/login` : "login", { username: "fixture-user", password: "fixture-password" });
    assert.equal(result.status, 200);
    cookie = result.headers.get("set-cookie").split(";")[0]; csrf = result.value.csrf;
    return result;
  }
  async function upload(path, bytes) {
    const response = await fetch(base + path, { method: "POST",
      headers: { Origin: settings.publicOrigin, Cookie: cookie, "X-Studio-CSRF": csrf, "Content-Type": "application/octet-stream" },
      body: bytes });
    return { status: response.status, value: await response.json() };
  }
  async function plan(count = 2, targetId, assignOwner = false) {
    await login(targetId);
    const result = await call(targetId ? `${targetId}/plan` : "plan", { ...batch(count), assignOwner });
    assert.equal(result.status, 200, JSON.stringify(result.value));
    return result.value;
  }
  async function wait(id, targetId) {
    // A generous attempt budget: it only detects a hung job, and returns the moment the job finishes.
    for (let attempt = 0; attempt < (options.waitAttempts || 2000); attempt++) {
      const result = await call(`${targetId ? targetId + "/" : ""}job?id=${id}`);
      assert.equal(result.status, 200);
      if (result.value.state !== "running") return result.value;
      await new Promise(resolve => setTimeout(resolve, options.waitDelay || 10));
    }
    throw new Error("Fixture import did not finish.");
  }
  return { call, upload, login, plan, wait, writes, calls, items, collections, destinations, directory, settings,
    apiCall: (path, input, headers = {}) => call(`../automation/v1/${path}`, input,
      { "X-Studio-Session-CSRF": "studio-api-csrf", ...headers }),
    mcpCall: (input, headers = {}) => call("../mcp", input,
      { "X-Studio-Session-CSRF": "studio-api-csrf", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18", ...headers }),
    ownerSignIn: () => { ownerSignedIn = true; },
    ownerSignOut: () => { ownerSignedIn = false; },
    ownerCall: (path, data, headers = {}) => call(`setup/${path}`, data, { "X-Studio-CSRF": "owner-csrf", ...headers }),
    assetOrigins: () => backend.assetOrigins(),
    automaticIdentity: (...args) => backend.automaticIdentity(...args),
    automaticPublish: (...args) => backend.automaticPublish(...args),
    automaticReconcile: (...args) => backend.automaticReconcile(...args),
    advance: milliseconds => { time += milliseconds; },
    resume: () => paused?.(),
    restart: () => { backend.close(); backend = createGeoportalBackend(settings, { fetch: remote, directory, receipts, now: () => time, delay: async () => {} }); }
  };
}
test("confirmed future imports assign only newly created unowned items using durable intent and exact account identity", async t => {
  const options = { clearOwner: true };
  const f = await fixture(t, options);
  const plan = await f.plan(2, undefined, true);
  assert.equal(plan.assignOwner, true);
  assert.equal(f.writes.length, 0, "Review never changes ownership");
  options.beforeOwnerWrite = async () => {
    const saved = JSON.parse(await readFile(join(f.directory, `${plan.id}.json`), "utf8"));
    const id = decodeURIComponent(f.writes.at(-1).path.split("/")[4]);
    const item = saved.items.find(item => item.id === id);
    assert.equal(item.created, true);
    assert.equal(item.ownerAssignmentAttempted, true);
    assert.equal(item.ownerVerified, undefined);
  };
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed");
  assert.ok(job.items.every(item => item.ownerVerified && item.ownerAssignmentAttempted));
  assert.deepEqual(f.writes.filter(write => write.method === "PUT").map(write => write.path),
    ["/rest/metadata/item/scene-0/owner/fixture-user", "/rest/metadata/item/scene-1/owner/fixture-user"]);
  const count = f.writes.length;
  await f.call(`reconcile?id=${plan.id}`, {});
  assert.equal(f.writes.length, count);
});

test("automation API inherits Studio and publisher sessions, exact origin and both CSRF scopes through durable plan/confirm receipts", async t => {
  const f = await fixture(t, { api: true });
  assert.equal((await f.apiCall("review", batch())).status, 401);
  f.ownerSignIn();
  assert.equal((await f.apiCall("review", batch(), { Origin: "https://wrong.example.test" })).status, 403);
  assert.equal((await f.apiCall("review", batch(), { "X-Studio-Session-CSRF": "wrong" })).status, 403);
  const review = await f.apiCall("review", batch());
  assert.equal(review.status, 200);
  assert.equal(review.value.ready, true);
  assert.ok(review.value.items[0].metadataGaps.includes("License / usage rights"));
  const exported = await f.apiCall("export-catalog", batch());
  assert.equal(exported.status, 200);
  assert.equal(exported.value.files["items/000001.json"].assets.data.type, COG);
  assert.equal(exported.value.files["items/000001.json"].links.find(link => link.rel === "describedby").href, "./000001.xml");
  assert.ok(exported.value.iso["items/000001.xml"].includes("EPSG:4326"));
  assert.equal(f.writes.length, 0);
  const targetId = f.settings.defaultTarget;
  assert.equal((await f.apiCall("plan-publish", { targetId, input: batch() })).status, 401);
  await f.login();
  assert.equal((await f.apiCall("plan-publish", { targetId, input: batch() }, { "X-Studio-CSRF": "wrong" })).status, 403);
  const plan = await f.apiCall("plan-publish", { targetId, input: batch() });
  assert.equal(plan.status, 200);
  assert.equal(plan.value.target, config.target);
  assert.equal(plan.value.username, "fixture-user");
  assert.equal(f.writes.length, 0);
  assert.equal((await f.apiCall("confirm-publish", { targetId, input: { planId: plan.value.id, confirm: false } })).status, 400);
  assert.equal((await f.apiCall("confirm-publish", { targetId, input: { planId: "wrong", confirm: true } })).status, 409);
  const input = { targetId, input: { planId: plan.value.id, confirm: true } };
  const submitted = await f.apiCall("confirm-publish", input);
  assert.equal(submitted.status, 202);
  const finished = await f.wait(submitted.value.id);
  assert.equal(finished.state, "completed");
  const writes = f.writes.length;
  assert.equal((await f.apiCall("confirm-publish", input)).value.id, submitted.value.id);
  assert.equal((await f.apiCall("reconcile", { targetId, id: submitted.value.id })).value.state, "completed");
  assert.equal(f.writes.length, writes);
  assert.equal((await f.apiCall("job", { targetId, id: submitted.value.id })).value.items.length, 2);
  assert.equal((await f.apiCall("jobs", { targetId })).value.jobs[0].id, submitted.value.id);
  assert.equal((await f.apiCall("delete", {})).status, 404);
  assert.equal((await f.apiCall("plan-publish", { targetId: "unknown", input: batch() })).status, 404);
  f.ownerSignOut();
  assert.equal((await f.apiCall("jobs", { targetId })).status, 401);
});

test("MCP initialization, tools, review/export and approved publication use the same verified backend without deletion", async t => {
  const f = await fixture(t, { api: true });
  const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  assert.equal((await f.mcpCall(rpc(1, "tools/list"))).status, 401);
  f.ownerSignIn();
  const initialized = await f.mcpCall(rpc(1, "initialize", {
    protocolVersion: "2025-06-18", clientInfo: { name: "fixture", version: "1" }, capabilities: {}
  }));
  assert.equal(initialized.value.result.protocolVersion, "2025-06-18");
  const tools = (await f.mcpCall(rpc(2, "tools/list"))).value.result.tools;
  assert.ok(tools.some(tool => tool.name === "studio_confirm_publish" && tool.annotations.destructiveHint));
  assert.ok(!tools.some(tool => /delete|remove|credentials|login/.test(tool.name)));
  assert.equal((await f.mcpCall(rpc(3, "tools/list"), { "MCP-Protocol-Version": "wrong" })).status, 400);
  assert.equal((await f.mcpCall(rpc(3, "tools/list"), { Accept: "application/json" })).status, 406);
  assert.equal((await f.mcpCall(rpc(4, "unsupported"))).value.error.code, -32601);
  assert.equal((await f.mcpCall(rpc(5, "tools/call", { name: "studio_delete", arguments: {} }))).value.error.code, -32602);
  const callTool = (name, args) => f.mcpCall(rpc(6, "tools/call", { name, arguments: args }));
  assert.equal((await callTool("studio_review", batch())).value.result.structuredContent.ready, true);
  assert.ok((await callTool("studio_export_catalog", batch())).value.result.structuredContent.files["collection.json"]);
  await f.login();
  const targetId = f.settings.defaultTarget;
  const sessionStatus = (await callTool("studio_publisher_session", { targetId })).value.result;
  assert.equal(sessionStatus.structuredContent.signedIn, true);
  assert.equal("csrf" in sessionStatus.structuredContent, false);
  assert.equal(sessionStatus.content[0].text.includes("csrf"), false);
  const plan = (await callTool("studio_plan_publish", { targetId, input: batch(1) })).value.result.structuredContent;
  assert.ok(plan.id);
  assert.equal(f.writes.length, 0);
  const denied = await callTool("studio_confirm_publish", { targetId, input: { planId: plan.id } });
  assert.equal(denied.value.result.isError, true);
  const receipt = (await callTool("studio_confirm_publish", { targetId, input: { planId: plan.id, confirm: true } })).value.result.structuredContent;
  assert.equal((await f.wait(receipt.id)).state, "completed");
  assert.equal((await callTool("studio_job", { targetId, id: receipt.id })).value.result.structuredContent.state, "completed");
});

test("API and MCP report uncertain publication using its existing receipt across restart without repeating writes", async t => {
  const f = await fixture(t, { api: true, timeoutAfterWrite: true });
  f.ownerSignIn(); await f.login();
  const targetId = f.settings.defaultTarget;
  const plan = (await f.apiCall("plan-publish", { targetId, input: batch(1) })).value;
  const receipt = (await f.apiCall("confirm-publish", { targetId, input: { planId: plan.id, confirm: true } })).value;
  assert.equal((await f.wait(receipt.id)).state, "partial");
  const writes = f.writes.length;
  f.restart(); await f.login();
  const reconciled = await f.mcpCall({ jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "studio_reconcile", arguments: { targetId, id: receipt.id } } });
  assert.equal(reconciled.value.result.structuredContent.state, "completed");
  assert.equal(f.writes.length, writes);
});
test("ownership assignment never takes over another owner or touches mismatched records", async t => {
  for (const options of [{ itemOwner: "another-user" }, { clearOwner: true, mismatch: true }]) {
    const f = await fixture(t, options);
    const plan = await f.plan(2, undefined, true);
    await f.call("publish", { planId: plan.id, confirm: true });
    const job = await f.wait(plan.id);
    assert.equal(job.state, "partial");
    assert.match(job.error, /Ownership was not changed/);
    assert.equal(f.writes.filter(write => write.method === "PUT").length, 0);
    assert.equal(job.items[1].submitted, false);
  }
});
test("a Geoportal without owner reassignment (HTTP 501) completes the import with the default owner", async t => {
  const f = await fixture(t, { clearOwner: true, ownerNotImplemented: true });
  const plan = await f.plan(2, undefined, true);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed", job.error);
  assert.ok(job.items.every(item => item.created && item.ownerUnsupported && item.ownerVerified !== true));
  assert.equal(f.writes.filter(write => write.method === "PUT").length, 2);
});
test("denied or unretained ownership stops the batch without retrying or claiming completion", async t => {
  for (const options of [{ clearOwner: true, denyOwnerAssignment: true }, { clearOwner: true, ignoreOwnerAssignment: true }]) {
    const f = await fixture(t, options);
    const plan = await f.plan(2, undefined, true);
    await f.call("publish", { planId: plan.id, confirm: true });
    const job = await f.wait(plan.id);
    assert.equal(job.state, "partial");
    assert.equal(job.items[0].ownerAssignmentAttempted, true);
    assert.notEqual(job.items[0].ownerVerified, true);
    assert.equal(job.items[1].submitted, false);
    await f.call(`reconcile?id=${plan.id}`, {});
    assert.equal(f.writes.filter(write => write.method === "PUT").length, 1);
  }
});
test("uncertain owner writes reconcile after restart without repeating assignment or importing old receipts", async t => {
  const f = await fixture(t, { clearOwner: true, timeoutAfterOwnerWrite: true });
  const plan = await f.plan(1, undefined, true);
  await f.call("publish", { planId: plan.id, confirm: true });
  const interrupted = await f.wait(plan.id);
  assert.equal(interrupted.state, "partial");
  assert.equal(interrupted.items[0].ownerAssignmentAttempted, true);
  assert.equal(f.writes.filter(write => write.method === "PUT").length, 1);
  f.restart();
  await f.login();
  const result = await f.call(`reconcile?id=${plan.id}`, {});
  assert.equal(result.value.state, "completed");
  assert.equal(result.value.items[0].ownerVerified, true);
  assert.equal(f.writes.filter(write => write.method === "PUT").length, 1);
});
test("already-correct owners and older import plans do not gain ownership writes", async t => {
  const f = await fixture(t);
  const plan = await f.plan(1, undefined, true);
  await f.call("publish", { planId: plan.id, confirm: true });
  const result = await f.wait(plan.id);
  assert.equal(result.state, "completed");
  assert.equal(result.items[0].ownerVerified, true);
  assert.equal(f.writes.filter(write => write.method === "PUT").length, 0);
  const older = await fixture(t, { clearOwner: true });
  const oldPlan = await older.plan(1);
  await older.call("publish", { planId: oldPlan.id, confirm: true });
  assert.equal((await older.wait(oldPlan.id)).state, "unverified");
  await older.call(`reconcile?id=${oldPlan.id}`, {});
  assert.equal(older.writes.filter(write => write.method === "PUT").length, 0);
});
test("members propose but cannot trust destinations or see another member's proposal", async t => {
  const options = { manageDestinations: true, studioOwner: false, studioAccount: "org:member" };
  const f = await fixture(t, options);
  f.ownerSignIn();
  const proposal = { label: "Team catalog", target: "https://team.example.test/geoportal" };
  assert.equal((await f.ownerCall("request", proposal, { "X-Studio-CSRF": "invalid" })).status, 403);
  assert.equal((await f.ownerCall("request", { ...proposal, target: proposal.target + "?secret=not-stored" })).status, 400);
  assert.equal((await f.ownerCall("request", proposal)).status, 201);
  assert.equal((await f.ownerCall("request", { ...proposal, label: "Revised" })).status, 201);
  assert.equal((await f.ownerCall("requests", {})).status, 403);
  assert.equal((await f.ownerCall("destinations", { ...proposal, confirm: true })).status, 403);
  assert.equal(f.calls.length, 0);
  options.studioOwner = true; options.studioAccount = "org:operator";
  const { requests } = (await f.ownerCall("requests", {})).value;
  assert.deepEqual(requests.map(({ username, label }) => ({ username, label })), [{ username: "member", label: "Revised" }]);
  assert.deepEqual((await f.ownerCall("dismiss-request", { id: requests[0].id })).value.requests, []);
  assert.ok(!f.assetOrigins().includes("https://team.example.test"));
});
test("named Studio administrators manage shared connections without being the operator; plain members only propose", async t => {
  const levels = [];
  const options = { manageDestinations: true, studioOwner: false, studioAdmin: true, studioAccount: "org:delegate", levels };
  const f = await fixture(t, options);
  f.ownerSignIn();
  const proposal = { label: "Team catalog", target: "https://team.example.test/geoportal" };
  assert.equal((await f.ownerCall("request", proposal)).status, 201);
  const listed = await f.ownerCall("requests", {});
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.value.requests.map(({ username, label }) => ({ username, label })), [{ username: "delegate", label: "Team catalog" }]);
  assert.equal((await f.ownerCall("dismiss-request", { id: listed.value.requests[0].id })).status, 200);
  const added = await f.ownerCall("destinations", { ...proposal, confirm: true });
  assert.equal(added.status, 201);
  assert.equal(JSON.parse(await readFile(f.settings.destinationFile, "utf8")).length, 1);
  assert.deepEqual(levels, [false, "admin", "admin", "admin"], "management is administrator-level; proposing stays member-level");
  options.studioAdmin = false;
  assert.equal((await f.ownerCall("requests", {})).status, 403);
  assert.equal((await f.ownerCall("destinations", { label: "Second", target: "https://second.example.test/geoportal", confirm: true })).status, 403);
  assert.equal((await f.ownerCall("authentication", { id: added.value.added, label: "Team catalog", confirm: true,
    authentication: { method: "unsupported" } })).status, 403);
  assert.equal((await f.ownerCall("request", { label: "Another", target: "https://another.example.test/geoportal" })).status, 201,
    "a removed administrator can still propose");
  assert.equal(JSON.parse(await readFile(f.settings.destinationFile, "utf8")).length, 1, "revocation takes effect on the next request");
});
test("ArcGIS Studio owners save durable destinations without Geoportal sign-in or changing existing bindings", async t => {
  const f = await fixture(t, { manageDestinations: true, admin: true });
  f.ownerSignIn();
  const before = f.calls.length;
  const result = await f.ownerCall("destinations", { label: "New Geoportal", target: "https://new.example.test/geoportal", confirm: true });
  assert.equal(result.status, 201);
  assert.equal(f.calls.length, before, "Setup does not depend on or contact a Geoportal administrator account");
  assert.equal(f.writes.length, 0);
  assert.equal((await f.call("default/session")).value.signedIn, false);
  assert.equal(f.assetOrigins().includes("https://new.example.test"), true);
  const saved = JSON.parse(await readFile(f.settings.destinationFile, "utf8"));
  assert.equal(saved.length, 1);
  assert.deepEqual(Object.keys(saved[0]).sort(), ["addedAt", "addedBy", "authentication", "id", "label", "target"]);
  const publicConfig = (await f.call("config")).value;
  assert.equal(publicConfig.defaultTarget, "default");
  assert.equal(publicConfig.targets.length, 2);
  assert.equal(publicConfig.destinationFile, undefined);
  const file = join(f.directory, "geoportal.json");
  await writeFile(file, JSON.stringify(config));
  const restored = await loadGeoportalConfig({ STUDIO_GEOPORTAL_CONFIG: file, STUDIO_GEOPORTAL_DESTINATIONS: f.settings.destinationFile });
  assert.deepEqual(restored.targets, publicConfig.targets.map(({ configured, ...target }) => target));
  assert.deepEqual(restored.trustedTargetIds, ["default"]);
  const customLogin = await f.login(result.value.added);
  assert.equal(customLogin.value.canManageDestinations, false, "A custom server cannot grant Studio configuration authority");
  assert.equal((await f.call(`${result.value.added}/destinations`, { label: "Untrusted admin", target: "https://bad.example.test/geoportal", confirm: true })).status, 403);
});
test("saved destinations record which Studio account added them and when; deployment-configured ones are marked as such", async t => {
  const f = await fixture(t, { manageDestinations: true, studioOwner: false, studioAdmin: true, studioAccount: "org:delegate" });
  f.ownerSignIn();
  f.advance(86400000);
  const result = await f.ownerCall("destinations", { label: "Team catalog", target: "https://team.example.test/geoportal", confirm: true,
    addedBy: "someone-else", addedAt: "2001-01-01T00:00:00.000Z" });
  assert.equal(result.status, 201);
  const id = result.value.added;
  const [saved] = JSON.parse(await readFile(f.settings.destinationFile, "utf8"));
  assert.equal(saved.addedBy, "delegate", "the signed-in Studio account is recorded, whatever the request claims");
  assert.ok(Math.abs(Date.parse(saved.addedAt) - (Date.now() + 86400000)) < 10000, "the backend's own clock stamps the record");
  const listed = async () => (await f.call("config")).value.targets.map(({ id, configured, addedBy, addedAt }) => ({ id, configured: configured === true, addedBy, addedAt }));
  assert.deepEqual(await listed(), [{ id: "default", configured: true, addedBy: undefined, addedAt: undefined },
    { id, configured: false, addedBy: "delegate", addedAt: saved.addedAt }]);
  assert.equal((await f.ownerCall("authentication", { id, label: "Renamed", confirm: true, authentication: { method: "basic" } })).status, 200);
  assert.deepEqual((await listed())[1], { id, configured: false, addedBy: "delegate", addedAt: saved.addedAt },
    "renaming a destination keeps its provenance");
  const file = join(f.directory, "geoportal.json");
  await writeFile(file, JSON.stringify(config));
  const restored = await loadGeoportalConfig({ STUDIO_GEOPORTAL_CONFIG: file, STUDIO_GEOPORTAL_DESTINATIONS: f.settings.destinationFile });
  assert.deepEqual([restored.targets[1].addedBy, restored.targets[1].addedAt], ["delegate", saved.addedAt]);
});
test("destinations saved before ownership was recorded still load, and malformed ownership records are refused", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-provenance-"));
  t.after(() => rm(directory, { recursive: true }));
  const destinations = join(directory, "destinations.json");
  const env = { STUDIO_PUBLIC_ORIGIN: config.publicOrigin, STUDIO_GEOPORTAL_DESTINATIONS: destinations };
  const older = { id: "saved-0001", label: "Older", target: "https://older.example.test/geoportal", authentication: { method: "basic" } };
  await writeFile(destinations, JSON.stringify([older]));
  const [loaded] = (await loadGeoportalConfig(env)).targets;
  assert.deepEqual([loaded.addedBy, loaded.addedAt], [undefined, undefined]);
  const recorded = { addedBy: "jane", addedAt: "2026-12-10T08:00:00.000Z" };
  await writeFile(destinations, JSON.stringify([{ ...older, ...recorded }]));
  assert.deepEqual((await loadGeoportalConfig(env)).targets[0].addedBy, "jane");
  for (const bad of [{ addedBy: 5 }, { addedBy: "" }, { addedBy: "x".repeat(201) }, { addedBy: "line\nbreak" },
    { addedAt: "yesterday" }, { addedAt: 1765353600000 }, { addedAt: "2026-12-10" }]) {
    await writeFile(destinations, JSON.stringify([{ ...older, ...recorded, ...bad }]));
    await assert.rejects(loadGeoportalConfig(env), /who added/i, JSON.stringify(bad));
  }
});
test("destination saves require Studio ownership, same origin, CSRF, explicit consent and valid unique URLs", async t => {
  const options = { manageDestinations: true, admin: false };
  const f = await fixture(t, options);
  const input = { label: "Another portal", target: "https://new.example.test/geoportal", confirm: true };
  assert.equal((await f.ownerCall("destinations", input)).status, 401);
  assert.equal((await f.login("default")).value.canManageDestinations, false);
  assert.equal((await f.call("default/destinations", input)).status, 403);
  options.admin = true;
  await f.login("default");
  assert.equal((await f.ownerCall("destinations", input)).status, 401, "Geoportal admin does not grant Studio ownership");
  f.ownerSignIn();
  assert.equal((await f.ownerCall("destinations", input, { Origin: "https://attacker.example.test" })).status, 403);
  assert.equal((await f.ownerCall("destinations", input, { "X-Studio-CSRF": "wrong" })).status, 403);
  for (const target of ["http://new.example.test/geoportal", "https://user:pass@new.example.test/geoportal",
    "https://new.example.test/geoportal?token=secret", "https://new.example.test/geoportal#fragment",
    "https://new.example.test/geoportal/stac", "https://new.example.test/geoportal/rest", config.target, "not a URL"]) {
    assert.equal((await f.ownerCall("destinations", { ...input, target })).status, 400, target);
  }
  assert.equal((await f.ownerCall("destinations", { ...input, confirm: false })).status, 400);
  options.studioOwner = false;
  assert.equal((await f.ownerCall("destinations", input)).status, 403);
  await assert.rejects(readFile(f.settings.destinationFile), { code: "ENOENT" });
});
test("Studio owners persist public OAuth settings independently of Geoportal administrator authority", async t => {
  const options = { manageDestinations: true, admin: true };
  const f = await fixture(t, options);
  await f.login("default");
  f.ownerSignIn();
  const authentication = { method: "arcgis-oauth", clientId: "separate-studio-client", portalUrl: "https://organization.example.test/portal" };
  const result = await f.ownerCall("destinations", { label: "Organization", target: "https://sso.example.test/geoportal",
    confirm: true, authentication });
  assert.equal(result.status, 201);
  const saved = JSON.parse(await readFile(f.settings.destinationFile, "utf8"))[0];
  assert.deepEqual(saved.authentication, authentication);
  assert.equal(result.value.targets.at(-1).authentication.callbackUrl,
    `${config.publicOrigin}/api/geoportal/oauth-callback`);
  assert.equal(saved.authentication.callbackUrl, undefined, "Derived public callbacks are not stored configuration");
  options.admin = false;
  assert.equal((await f.call("default/session")).value.canManageDestinations, false);
  assert.equal((await f.call("default/destinations", { label: "Another", target: "https://another.example.test/geoportal", confirm: true })).status, 403);
});
test("destination callback URLs are prefixed with the app path when Studio is served behind a reverse-proxy subpath", async t => {
  const options = { manageDestinations: true, admin: true, config: { ...config, appPath: "/studio" } };
  const f = await fixture(t, options);
  await f.login("default");
  f.ownerSignIn();
  const authentication = { method: "arcgis-oauth", clientId: "separate-studio-client", portalUrl: "https://organization.example.test/portal" };
  const result = await f.ownerCall("destinations", { label: "Organization", target: "https://sso.example.test/geoportal",
    confirm: true, authentication });
  assert.equal(result.status, 201);
  assert.equal(result.value.targets.at(-1).authentication.callbackUrl,
    `${config.publicOrigin}/studio/api/geoportal/oauth-callback`);
});
test("dynamic destination discovery accepts a domain-root URL, requires Studio owner, Origin and CSRF, never sends credentials, and never saves", async t => {
  const options = { manageDestinations: true, admin: true, discoveryTarget: "https://new.example.test" };
  const f = await fixture(t, options);
  const input = { target: options.discoveryTarget, confirm: true };
  assert.equal((await f.ownerCall("discovery", input)).status, 401);
  f.ownerSignIn();
  assert.equal((await f.ownerCall("discovery", input, { Origin: "https://foreign.test" })).status, 403);
  assert.equal((await f.ownerCall("discovery", input, { "X-Studio-CSRF": "" })).status, 403);
  assert.equal((await f.ownerCall("discovery", { ...input, confirm: false })).status, 400);
  const found = await f.ownerCall("discovery", input);
  assert.equal(found.status, 200);
  assert.deepEqual(found.value.authentication, { method: "arcgis-oauth", portalUrl: "https://organization.example.test/portal" });
  assert.equal(found.value.callbackUrl, `${config.publicOrigin}/api/geoportal/oauth-callback`);
  assert.equal(f.calls.filter(call => call.destination === "discovery").length, 1);
  assert.equal(f.writes.length, 0);
  await assert.rejects(readFile(f.settings.destinationFile), { code: "ENOENT" });
  options.studioOwner = false;
  assert.equal((await f.ownerCall("discovery", input)).status, 403);
  assert.equal(f.calls.filter(call => call.destination === "discovery").length, 1);
});
test("Studio owner can repair an existing pending sign-in without changing its URL or receiver", async t => {
  const settings = structuredClone(config);
  settings.targets[0].authentication = { method: "unsupported" };
  const f = await fixture(t, { manageDestinations: true, config: settings });
  f.ownerSignIn();
  const authentication = { method: "arcgis-oauth", clientId: "studio-client", portalUrl: "https://organization.example.test/portal" };
  const result = await f.ownerCall("authentication", { id: "default", label: "Organization Geoportal", authentication, confirm: true });
  assert.equal(result.status, 200);
  assert.equal(result.value.updated, "default");
  assert.equal(result.value.targets[0].target, config.target);
  assert.equal(result.value.targets[0].authentication.clientId, "studio-client");
  assert.equal(f.calls.length, 0);
  assert.equal((await f.call("default/login", { username: "fixture-user", password: "fixture-password" })).status, 409);
  assert.equal((await f.ownerCall("authentication", { id: "default", label: "Bad", authentication, target: "https://other.test/portal", confirm: true })).status, 400);
  const file = join(f.directory, "geoportal.json");
  await writeFile(file, JSON.stringify(config));
  const loaded = await loadGeoportalConfig({ STUDIO_GEOPORTAL_CONFIG: file, STUDIO_GEOPORTAL_DESTINATIONS: f.settings.destinationFile });
  assert.deepEqual(loaded.targets[0].authentication, authentication);
  assert.equal(loaded.targets[0].label, "Organization Geoportal");
  assert.equal(loaded.targets[0].target, config.target);
});
test("authentication edits wait for active imports and revoke old Geoportal sessions only after durable save", async t => {
  const f = await fixture(t, { manageDestinations: true, pauseCollection: true });
  f.ownerSignIn();
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const input = { id: "default", label: "Updated", authentication: { method: "unsupported" }, confirm: true };
  assert.equal((await f.ownerCall("authentication", input)).status, 409);
  for (let attempt = 0; attempt < 100 && !f.collections.size; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.collections.size, 1);
  f.resume();
  assert.equal((await f.wait(plan.id)).state, "completed");
  assert.equal((await f.ownerCall("authentication", input)).status, 200);
  assert.equal((await f.call("default/session")).value.signedIn, false);
  const failed = await fixture(t, { manageDestinations: true });
  failed.ownerSignIn(); await failed.login();
  await mkdir(failed.settings.authenticationFile);
  assert.equal((await failed.ownerCall("authentication", input)).status, 500);
  assert.equal((await failed.call("session")).value.signedIn, true);
});
test("Geoportal sessions cannot cross Studio ArcGIS identities in the same browser", async t => {
  const options = { studioAccount: "org:alice" };
  const f = await fixture(t, options);
  await f.login();
  assert.equal((await f.call("session")).value.signedIn, true);
  options.studioAccount = "org:bob";
  assert.equal((await f.call("session")).value.signedIn, false);
  assert.equal((await f.call("plan", batch(1))).status, 401);
});
test("connection edits cannot race an automatic workflow identity check", async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { manageDestinations: true, beforeIdentity: async () => { entered(); await paused; } });
  f.ownerSignIn();
  const checking = f.automaticIdentity({ targetId: "default" },
    { authorization: "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64") });
  await started;
  const input = { id: "default", label: "Updated", authentication: { method: "unsupported" }, confirm: true };
  try { assert.equal((await f.ownerCall("authentication", input)).status, 409); }
  finally { release(); }
  assert.equal(await checking, "fixture-user");
  assert.equal((await f.ownerCall("authentication", input)).status, 200);
});
test("destination persistence failures do not activate an unsaved destination", async t => {
  const f = await fixture(t, { manageDestinations: true, admin: true });
  f.ownerSignIn();
  await mkdir(f.settings.destinationFile);
  const result = await f.ownerCall("destinations", { label: "Unsaved", target: "https://unsaved.example.test/geoportal", confirm: true });
  assert.equal(result.status, 500);
  assert.equal((await f.call("config")).value.targets.length, 1);
  assert.equal(f.assetOrigins().includes("https://unsaved.example.test"), false);
  assert.equal((await readdir(f.directory)).some(file => file.endsWith(".tmp")), false);
});
test("vault-backed destinations, sign-in settings and connection requests are sealed, survive a restart and create no files", async t => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const f = await fixture(t, { vault, studioOwner: false, studioAdmin: true, studioAccount: "org:delegate" });
  f.ownerSignIn();
  const proposal = { label: "Team catalog", target: "https://team.example.test/geoportal" };
  assert.equal((await f.ownerCall("request", proposal)).status, 201);
  const added = await f.ownerCall("destinations", { ...proposal, confirm: true });
  assert.equal(added.status, 201);
  assert.equal((await f.ownerCall("authentication", { id: added.value.added, label: "Renamed catalog", confirm: true,
    authentication: { method: "basic" } })).status, 200);
  for (const key of ["destinations", "authentication", "requests"]) {
    const sealed = await engine.get("geoportal", key);
    assert.match(sealed, /^v1\./, key);
    assert.ok(!sealed.includes("team.example.test") && !sealed.includes("Renamed catalog") && !sealed.includes("delegate"), key);
  }
  assert.deepEqual(await readdir(f.directory), [], "no destination, override or request file is written");
  assert.equal((await f.ownerCall("requests", {})).value.requests.length, 1);
  assert.equal((await destinationRequests(vaultDocument(vault, "geoportal", "requests")).list()).length, 1, "requests survive a restart");
  const file = join(f.directory, "geoportal.json");
  await writeFile(file, JSON.stringify(config));
  const restored = await loadGeoportalConfig({ STUDIO_GEOPORTAL_CONFIG: file }, { vault });
  assert.equal(restored.destinationFile, undefined);
  assert.deepEqual(restored.targets.map(target => target.label), ["Geoportal", "Renamed catalog"]);
  assert.equal(restored.targets[1].addedBy, "delegate");
  assert.deepEqual(restored.trustedTargetIds, ["default"]);
  await vault.put("geoportal", "destinations", {});
  await assert.rejects(loadGeoportalConfig({ STUDIO_GEOPORTAL_CONFIG: file }, { vault }), /must be an array/);
});

test("a failed vault write reports an error without activating the destination, then recovers", async t => {
  const inner = vaultDocument(createVault({ master: randomBytes(32), engine: createMemoryEngine() }), "geoportal", "destinations");
  let failing = true;
  const f = await fixture(t, { vault: createVault({ master: randomBytes(32), engine: createMemoryEngine() }), studioOwner: false, studioAdmin: true });
  f.settings.destinationStore = { read: () => inner.read(), write: async value => {
    if (failing) throw new Error("vault unavailable");
    return inner.write(value);
  } };
  f.ownerSignIn();
  const input = { label: "Team catalog", target: "https://team.example.test/geoportal", confirm: true };
  assert.equal((await f.ownerCall("destinations", input)).status, 500);
  assert.equal(f.settings.targets.length, 1, "nothing is activated when persistence fails");
  failing = false;
  assert.equal((await f.ownerCall("destinations", input)).status, 201);
  assert.equal((await inner.read()).length, 1);
});

test("vault-backed import receipts are sealed, serve history and reconcile, and never leave a file", async t => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const f = await fixture(t, { vault });
  const plan = await f.plan();
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed");
  assert.deepEqual(await readdir(f.directory), []);
  assert.deepEqual(await vault.list("receipts"), [plan.id]);
  const sealed = await engine.get("receipts", plan.id);
  assert.match(sealed, /^v1\./);
  assert.ok(!sealed.includes("reviewed-imagery") && !sealed.includes("fixture-user"));
  f.restart();
  await f.login();
  assert.deepEqual((await f.call("jobs")).value.jobs.map(entry => [entry.id, entry.state]), [[plan.id, "completed"]]);
  const count = f.writes.length;
  assert.equal((await f.call(`reconcile?id=${plan.id}`, {})).status, 200);
  assert.equal(f.writes.length, count, "reconciliation is read-only");
  assert.equal((await f.call(`job?id=${randomUUID()}`)).status, 404);
});

test("a vault receipt records each item before Studio writes it, keeps one item's progress to its own row, and browses without items", async t => {
  const engine = createMemoryEngine(), rows = [], reads = [];
  const watching = { ...engine,
    async get(ns, key) { reads.push(ns); return engine.get(ns, key); },
    async list(ns, prefix, after, limit) { reads.push(ns); return engine.list(ns, prefix, after, limit); },
    async scan(ns, prefix, after, limit) { reads.push(ns); return engine.scan(ns, prefix, after, limit); },
    async put(ns, key, value) { rows.push(ns); return engine.put(ns, key, value); },
    async batch(steps) { rows.push(...steps.map(step => step.ns)); return engine.batch(steps); } };
  const vault = createVault({ master: randomBytes(32), engine: watching });
  const stored = vaultReceipts(vault), options = { vault, clearOwner: true }, count = 60;
  const f = await fixture(t, options);
  const plan = await f.plan(count, undefined, true);
  const beforeWrite = [], beforeOwner = [];
  const progress = async () => (await stored.read(plan.id)).items;
  options.onRequest = async (method, path) => {
    if (method === "POST" && /^\/stac\/collections\/[^/]+\/items$/.test(path)) {
      const items = await progress();
      beforeWrite.push({ submitted: items.filter(item => item.submitted).length, created: items.filter(item => item.created).length });
    }
  };
  options.beforeOwnerWrite = async () => {
    const id = decodeURIComponent(f.writes.at(-1).path.split("/")[4]);
    const item = (await progress()).find(item => item.id === id);
    beforeOwner.push(item.created === true && item.ownerAssignmentAttempted === true);
  };
  rows.length = 0;
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed");
  assert.equal(beforeWrite.length, count);
  beforeWrite.forEach((seen, index) => assert.deepEqual(seen, { submitted: index + 1, created: index }, `item ${index} is durably submitted before its write`));
  assert.deepEqual(beforeOwner, Array(count).fill(true), "each owner write is preceded by a durable record that its item was created");
  const sealedRows = rows.filter(ns => ns.startsWith("receipts")).length;
  assert.ok(sealedRows < 20 * count, `${sealedRows} sealed rows for ${count} items grows with the batch, not with its square`);
  reads.length = 0;
  const history = await f.call("jobs");
  assert.deepEqual(history.value.jobs.map(entry => [entry.id, entry.state, entry.itemCount]), [[plan.id, "completed", count]]);
  assert.ok(!reads.includes("receipts_items"), "browsing history reads receipt headers, never their items");
});

test("vault-backed history marks an unfinished receipt interrupted without rewriting it, and refuses a damaged one", async t => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const f = await fixture(t, { vault });
  await f.login();
  const id = randomUUID(), saved = { id, owner: "fixture-user", target: config.target, collectionId: "unfinished", state: "running",
    startedAt: new Date().toISOString(), items: [] };
  await vault.put("receipts", id, saved);
  f.restart();
  await f.login();
  assert.equal((await f.call("job?id=" + id)).value.state, "interrupted");
  assert.equal((await f.call("jobs")).value.jobs[0].state, "interrupted");
  assert.deepEqual(await vault.get("receipts", id), saved, "history does not rewrite receipts");
  await engine.put("receipts", id, await engine.get("receipts", id) + "x");
  const damaged = await f.call("jobs");
  assert.equal(damaged.status, 500, "a damaged receipt is an error, never an empty history");
  assert.match(damaged.value.error, /could not be decrypted/i);
  assert.equal((await f.call("job?id=" + id)).status, 500);
});

test("a vault receipt ID is never reused by automatic publication", async t => {
  const vault = createVault({ master: randomBytes(32), engine: createMemoryEngine() });
  const f = await fixture(t, { vault });
  const payload = batch(1);
  const w = { targetId: config.defaultTarget, owner: "fixture-user",
    collection: preparePublication(payload, config.target, "fixture-user").collection };
  const auth = { authorization: "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64") };
  const id = randomUUID();
  await vault.put("receipts", id, { id, owner: "fixture-user", target: config.target, collectionId: "earlier", state: "completed",
    startedAt: new Date().toISOString(), items: [] });
  await assert.rejects(f.automaticPublish(w, payload.items[0], id, auth), error => error.code === "EEXIST");
  assert.equal(f.writes.length, 0, "nothing is written to Geoportal after the receipt already exists");
});

test("saved destination configuration rejects corrupted stores instead of silently losing destinations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-destinations-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configFile = join(directory, "config.json"), saved = join(directory, "saved.json");
  await writeFile(configFile, JSON.stringify(config));
  const env = { STUDIO_GEOPORTAL_CONFIG: configFile, STUDIO_GEOPORTAL_DESTINATIONS: saved };
  assert.equal((await loadGeoportalConfig(env)).targets.length, 1);
  await writeFile(saved, "{}");
  await assert.rejects(loadGeoportalConfig(env), /must be an array/);
  await writeFile(saved, JSON.stringify([config.targets[0]]));
  await assert.rejects(loadGeoportalConfig(env), /unique/);
});
test("automatic publication appends new scenes to its approved collection without receiver modifications or overwrites", async t => {
  const f = await fixture(t);
  const payload = batch(2);
  const collection = preparePublication(payload, config.target, "fixture-user").collection;
  collection.extent.temporal.interval = [[null, null]];
  const w = { targetId: config.defaultTarget, owner: "fixture-user", collection };
  const auth = { authorization: "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64") };
  assert.equal(await f.automaticIdentity(w, auth), "fixture-user");
  const first = await f.automaticPublish(w, payload.items[0], crypto.randomUUID(), auth);
  assert.equal(first.state, "completed");
  const secondId = crypto.randomUUID();
  const second = await f.automaticPublish(w, payload.items[1], secondId, auth);
  assert.equal(second.state, "completed");
  assert.equal(second.mode, "append");
  assert.equal(f.writes.filter(write => write.path === "/stac/collections").length, 1);
  assert.equal(f.items.size, 2);
  await assert.rejects(f.automaticPublish(w, payload.items[1], crypto.randomUUID(), auth), /already exists/);
  await f.automaticReconcile(w, secondId, auth);
  assert.equal(f.writes.length, 3, "reconciliation is read-only");
});
test("automatic publication preserves full multi-product STAC assets and reports unchanged receiver ownership limitations", async t => {
  const f = await fixture(t, { clearOwner: true });
  const payload = batch(1), item = payload.items[0];
  item.properties["processing:level"] = "L2A";
  item.properties["eo:cloud_cover"] = 0;
  item.assets.scl = { href: "https://imagery.example.test/SCL.jp2", type: "image/jp2", roles: ["data"], "raster:bands": [{ data_type: "uint8" }] };
  item.assets.thumbnail = { href: "https://imagery.example.test/preview.png", type: "image/png", roles: ["thumbnail"] };
  const w = { targetId: config.defaultTarget, owner: "fixture-user",
    collection: preparePublication(payload, config.target, "fixture-user").collection };
  const auth = { authorization: "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64") };
  const result = await f.automaticPublish(w, item, crypto.randomUUID(), auth);
  assert.equal(result.state, "unverified");
  assert.ok(result.items[0].storedDifferences.includes("sys_owner_s"));
  assert.deepEqual(f.items.get(item.id).assets, item.assets);
  assert.equal(f.items.get(item.id).properties["processing:level"], "L2A");
  assert.equal(f.items.get(item.id).thumbnail_s, item.assets.thumbnail.href);
});
test("publisher validates configuration and canonicalizes bounded safe batches", () => {
  for (const publicOrigin of ["http://studio.example.test", "https://studio.example.test/path"])
    assert.throws(() => validateGeoportalConfig({ ...config, publicOrigin }));
  for (const target of ["http://geoportal.example.test", "https://geoportal.example.test/app?token=fixture"])
    assert.throws(() => validateGeoportalConfig({ publicOrigin: config.publicOrigin, target }));
  const input = batch();
  const many = preparePublication(batch(21), config.target);
  assert.equal(many.items.length, 21);
  assert.equal(many.collection.extent.spatial.bbox.length, 1);
  assert.throws(() => preparePublication(batch(501), config.target));
  input.items[0].sys_owner_s = "not-allowed";
  input.items[0].metadataURL = "https://untrusted.example.test/metadata";
  input.items[0].sys_xml_clob = "<untrusted>Not reviewed</untrusted>";
  input.items[0].sys_metadatatype_s = "untrusted";
  const result = preparePublication(input, config.target);
  assert.equal(result.collection.id, input.collectionId);
  assert.equal(result.items[0].collection, input.collectionId);
  assert.equal(result.items[0].sys_owner_s, undefined);
  assert.equal(result.items[0].metadataURL, undefined);
  assert.equal(result.items[0].sys_xml_clob, isoMetadata(result.items[0]));
  assert.equal(result.items[0].sys_metadatatype_s, "iso19115");
  assert.equal(result.items[0].description, input.items[0].properties.description);
  assert.deepEqual(result.items[0].links_s, [input.items[0].assets.data.href]);
  assert.equal(input.items[0].links_s, undefined);
  const visual = batch(1);
  visual.items[0].assets.data.roles = ["visual"];
  visual.items[0].assets.thumb = { href: "https://imagery.example.test/thumbnail.jpg", roles: ["thumbnail"] };
  assert.deepEqual(preparePublication(visual, config.target).items[0].links_s, [visual.items[0].assets.data.href]);
  assert.ok(result.items[0].links.at(-1).href.startsWith(config.target));
  const signedBatch = batch(1);
  const privateHref = signedBatch.items[0].assets.data.href;
  const signed = preparePublication(signedBatch, config.target, "fixture-user", items => {
    for (const item of items) item.assets.data.href = "https://studio.example.test/imagery/token/scene.tif";
    return items.length;
  });
  assert.equal(signed.privateAssets, 1);
  const canonical = preparePublication({ ...signedBatch, canonicalAssets: true }, config.target, "fixture-user", () => {
    assert.fail("Canonical mode must not invoke the signed-link rewrite.");
  });
  assert.equal(canonical.privateAssets, 0);
  assert.equal(canonical.items[0].assets.data.href, privateHref);
  assert.deepEqual(canonical.items[0].links_s, [privateHref]);
  assert.equal(canonical.items[0].sys_xml_clob, isoMetadata(canonical.items[0]));
  assert.equal(canonical.collection.assets, undefined);
  assert.equal(canonical.legacyCollectionAssets[signedBatch.items[0].id].href, privateHref);
  assert.throws(() => preparePublication({ ...signedBatch, canonicalAssets: "true" }, config.target), /boolean/);
  assert.deepEqual(signed.items[0].links_s, ["https://studio.example.test/imagery/token/scene.tif"]);
  assert.ok(!JSON.stringify(signed.items).includes(privateHref), "Private href leaked into derived fields");
  assert.match(signed.items[0].sys_xml_clob, /studio\.example\.test\/imagery\/token\/scene\.tif/);
  const sourceBatch = batch(1);
  sourceBatch.items[0].assets.data.href = "https://storage.example.test/container/scene.tif";
  sourceBatch.items[0].assets.preview = { href: "https://storage.example.test/container/scene-preview.png", type: "image/png", roles: ["overview"] };
  sourceBatch.items[0].assets.thumbnail = { href: "https://storage.example.test/container/thumbnails/scene_thumbnail.png", type: "image/png", roles: ["thumbnail"] };
  const sourceItem = preparePublication({ ...sourceBatch, sourceItems: [sourceBatch.items[0].id] }, config.target, "fixture-user", items => {
    for (const item of items) item.assets.data.href = "https://studio.example.test/imagery/token/scene.tif";
    return items.length;
  });
  assert.equal(sourceItem.privateAssets, 0);
  assert.equal(sourceItem.items[0].assets.data.href, sourceBatch.items[0].assets.data.href);
  assert.equal(sourceItem.items[0].assets.preview.href, sourceBatch.items[0].assets.preview.href);
  assert.equal(sourceItem.items[0].assets.thumbnail.href, sourceBatch.items[0].assets.thumbnail.href);
  assert.deepEqual(sourceItem.items[0].links_s, [sourceBatch.items[0].assets.data.href]);
  const browserItem = preparePublication({ ...sourceBatch, sourceItems: [sourceBatch.items[0].id], browserAssets: true },
    config.target, "fixture-user", items => {
      items[0].assets.data.href = "https://studio.example.test/imagery/token/scene.tif";
      return 1;
    });
  assert.equal(browserItem.privateAssets, 1);
  assert.equal(browserItem.collection.assets, undefined);
  assert.equal(browserItem.legacyCollectionAssets[sourceBatch.items[0].id].href, browserItem.items[0].assets.data.href);
  assert.deepEqual(browserItem.items[0].links_s, [browserItem.items[0].assets.data.href]);
  assert.match(browserItem.items[0].sys_xml_clob, /studio\.example\.test\/imagery/);
  assert.throws(() => preparePublication({ ...sourceBatch, browserAssets: true, canonicalAssets: true }, config.target), /not both/);
  assert.throws(() => preparePublication({ ...sourceBatch, sourceItems: ["unrelated"] }, config.target), /references/);
  assert.throws(() => preparePublication({ ...input, collectionId: "x".repeat(26) }, config.target));
  assert.throws(() => preparePublication({ ...input, items: [input.items[0], input.items[0]] }, config.target));
  input.items[0].assets.data.href += "?sig=fixture";
  assert.throws(() => preparePublication(input, config.target));
  assert.throws(() => preparePublication({ collectionId: "sample", items: [buildItem(samples()[0], "sample", config.target + "/stac")] }, config.target), /samples/);
});
test("private browser plans bind the verified Studio publisher and reviewed group policy without publishing", async t => {
  const seen = [];
  const group = "a".repeat(32);
  const options = { studioAccount: "org:studio-publisher", imageryLinks: {
    supportsGeoportal: () => !options.missingBridge,
    rewrite(items, user, target, policy) {
      seen.push({ user, target, policy });
      items[0].assets.data.href = "https://studio.example.test/imagery/fixture/scene.tif";
      return options.noPrivateAssets ? 0 : 1;
    }
  } };
  const f = await fixture(t, options);
  await f.login();
  const input = { ...batch(1), browserAssets: true, sourceItems: ["scene-0"], assetGroups: [group] };
  const plan = await f.call("plan", input);
  assert.equal(plan.status, 200);
  assert.equal(plan.value.browserAssets, true);
  assert.deepEqual(plan.value.assetGroups, [group]);
  assert.deepEqual(seen, [{ user: "studio-publisher", target: "default",
    policy: { owner: "org:studio-publisher", groups: [group] } }]);
  assert.equal(f.writes.length, 0);
  options.assetPolicyError = true;
  assert.equal((await f.call("plan", input)).status, 403);
  assert.equal(seen.length, 1);
  options.assetPolicyError = false; options.noPrivateAssets = true;
  const none = await f.call("plan", input);
  assert.equal(none.status, 422);
  assert.equal(none.value.code, "private_viewing");
  options.missingBridge = true;
  const bridge = await f.call("plan", input);
  assert.match(bridge.value.error, /same-origin asset bridge/);
  assert.equal(bridge.value.code, "private_viewing");
  assert.equal(f.writes.length, 0);
});
test("private viewing names every item outside the connected sources and stays recoverable", async t => {
  const outside = new Set(["scene-1", "scene-2", "scene-3", "scene-4"]);
  const options = { studioAccount: "org:studio-publisher", imageryLinks: {
    supportsGeoportal: () => true,
    rewrite(items, user, target, policy, unmatched) {
      let matched = 0;
      for (const item of items) { if (outside.has(item.id)) unmatched?.(item); else matched++; }
      return matched;
    }
  } };
  const f = await fixture(t, options);
  await f.login();
  const mixed = { ...batch(5), browserAssets: true };
  const refused = await f.call("plan", mixed);
  assert.equal(refused.status, 422);
  assert.equal(refused.value.code, "private_viewing");
  assert.deepEqual(refused.value.details, { unmatched: 4, total: 5, examples: ["scene-1", "scene-2", "scene-3"] });
  assert.match(refused.value.error, /^4 of 5 items link to files outside your connected private sources/);
  assert.match(refused.value.error, /original links/);
  assert.doesNotMatch(JSON.stringify(refused.value), /imagery\.example\.test/, "refusals must not echo asset URLs");
  const single = await f.call("plan", { ...batch(1), items: [batch(5).items[1]], browserAssets: true });
  assert.equal(single.status, 422);
  assert.match(single.value.error, /^1 of 1 item links to files outside/);
  const original = await f.call("plan", { ...mixed, browserAssets: false });
  assert.equal(original.status, 200, "the same batch is reviewable with the original links");
  assert.equal(original.value.browserAssets, undefined);
  assert.equal(f.writes.length, 0);
});
test("one confirmed Geoportal job imports more than twenty items sequentially", async t => {
  const f = await fixture(t);
  const plan = await f.plan(21);
  assert.equal(plan.itemCount, 21);
  const started = await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal(started.status, 202);
  const result = await f.wait(plan.id);
  assert.equal(result.state, "completed");
  assert.equal(result.items.length, 21);
  assert.equal(f.items.size, 21);
  assert.equal(f.writes.filter(write => write.path.endsWith("/items")).length, 21);
});
test("ISO companions escape content and retain reviewed metadata without inventing rights or dates", () => {
  const item = batch(1).items[0];
  item.properties.title = 'Scene <script>& "test"';
  item.properties["proj:epsg"] = 4326;
  item.properties["proj:shape"] = [13066, 8959];
  item.assets.data["raster:bands"] = [{ data_type: "uint8" }];
  const xml = isoMetadata(item);
  assert.match(xml, /Scene &lt;script&gt;&amp; &quot;test&quot;/);
  assert.match(xml, /EPSG:4326/);
  assert.match(xml, /13066/);
  assert.match(xml, /raster:bands/);
  assert.match(xml, /uint8/);
  assert.match(xml, /2024-06-08T10:46:31Z/);
  assert.match(xml, /gmd:contact gco:nilReason="missing"/);
  assert.match(xml, /grants no usage rights/);
  assert.doesNotMatch(xml, /<script>|<!DOCTYPE|<!ENTITY/);
  item.properties.title = "illegal\u0000text";
  assert.throws(() => isoMetadata(item), /XML 1.0/);
});
test("publication attributes metadata only to the authenticated publisher, including ISO and owner", async t => {
  const f = await fixture(t);
  await f.login();
  const input = batch(1);
  input.items[0].sys_owner_s = "spoofed-owner";
  input.items[0].properties["studio:publisher"] = "spoofed-publisher";
  const plan = await f.call("plan", input);
  await f.call("publish", { planId: plan.value.id, confirm: true });
  const job = await f.wait(plan.value.id);
  assert.equal(job.state, "completed", job.error);
  assert.equal(job.publisher, "fixture-user");
  const item = f.items.get(input.items[0].id);
  assert.equal(item.sys_owner_s, "fixture-user");
  assert.equal(item.properties["studio:publisher"], "fixture-user");
  assert.match(item.sys_xml_clob, /<gco:CharacterString>fixture-user<\/gco:CharacterString>/);
  assert.match(item.sys_xml_clob, /codeListValue="publisher"/);
  assert.doesNotMatch(item.sys_xml_clob, /spoofed/);
});
test("owner clearing by Geoportal is unverified even when publisher metadata survives", async t => {
  const f = await fixture(t, { clearOwner: true });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "unverified");
  assert.equal(job.items[0].verified, false);
  assert.deepEqual(job.items[0].storedDifferences, ["sys_owner_s"]);
  assert.match(job.error, /sys_owner_s/);
  assert.equal(f.items.get("scene-0").properties["studio:publisher"], "fixture-user");
  assert.equal(f.writes.length, 2, "Owner verification must not retry or repair writes");
});
test("Geoportal thumbnail presentation is derived from reviewed assets and verified after persistence", async t => {
  for (const dropThumbnail of [false, true]) {
    const f = await fixture(t, { dropThumbnail });
    await f.login();
    const input = batch(1);
    input.items[0].thumbnail_s = "https://unreviewed.example.test/other.png";
    input.items[0].assets.thumbnail = { href: "https://imagery.example.test/preview.png", type: "image/png", roles: ["thumbnail"] };
    const plan = await f.call("plan", input);
    await f.call("publish", { planId: plan.value.id, confirm: true });
    const job = await f.wait(plan.value.id);
    const submitted = f.writes.find(write => write.payload.id === "scene-0").payload;
    assert.equal(submitted.thumbnail_s, input.items[0].assets.thumbnail.href);
    assert.deepEqual(submitted.links_s, [input.items[0].assets.data.href]);
    assert.equal(job.state, dropThumbnail ? "unverified" : "completed");
    if (dropThumbnail) assert.match(job.error, /thumbnail_s/);
  }
});
test("only confirmed imports publish generated previews and partial receipts disclose that exposure", async t => {
  const calls = [];
  const href = config.publicOrigin + "/thumbnails/" + "a".repeat(64) + ".png";
  const f = await fixture(t, { rejectItem: "synthetic refusal", thumbnails: {
    async check(items, user, target) {
      assert.equal(user, "fixture-user"); assert.equal(target, config.defaultTarget);
      assert.equal(items[0].assets.thumbnail.href, href); calls.push("check"); return [href];
    },
    async publish(items, user, target) {
      assert.equal(user, "fixture-user"); assert.equal(target, config.defaultTarget);
      calls.push("publish"); return [href];
    }
  } });
  await f.login();
  const input = batch(1);
  input.items[0].assets.thumbnail = { href, type: "image/png", roles: ["thumbnail"] };
  const plan = await f.call("plan", input);
  assert.deepEqual(calls, ["check"]);
  const refused = await f.call("publish", { planId: plan.value.id, confirm: false });
  assert.equal(refused.status, 409);
  assert.deepEqual(calls, ["check"]);
  await f.call("publish", { planId: plan.value.id, confirm: true });
  const job = await f.wait(plan.value.id);
  assert.equal(job.state, "partial");
  assert.deepEqual(calls, ["check", "check", "publish"]);
  assert.equal(job.items[0].previewPublicationAttempted, true);
  assert.deepEqual(job.items[0].publishedPreviews, [href]);
});
test("new imports require nonempty matching XML and rendered HTML, not only searchable STAC", async t => {
  for (const options of [{}, { emptyXml: true }, { failedHtml: true }]) {
    const f = await fixture(t, options);
    const plan = await f.plan(1);
    await f.call("publish", { planId: plan.id, confirm: true });
    const job = await f.wait(plan.id);
    assert.equal(job.state === "completed", !options.emptyXml && !options.failedHtml);
    assert.equal(job.items[0].xmlVerified, !options.emptyXml);
    assert.equal(job.items[0].htmlVerified, !options.failedHtml);
    assert.equal(f.writes.length, 2, "Views must never trigger write retries");
  }
});
test("source operations reuse the verified destination session and require origin and CSRF before worker access", async t => {
  const operations = [];
  const f = await fixture(t, { sources: {
    enabled: true, publicConfig: { enabled: true, maxBytes: 1024 },
    async list(input, user, target) { operations.push({ input, user, target }); return { files: [] }; },
    async extract(input, user, target) { operations.push({ input, user, target }); return { version: 1 }; }
  } });
  const input = { kind: "s3", location: "s3://test-bucket/approved/" };
  assert.equal((await f.call("source-list", input)).status, 401);
  await f.login();
  assert.equal((await f.call("source-list", input, { "X-Studio-CSRF": "" })).status, 403);
  assert.equal((await f.call("source-list", input, { Origin: "https://unrelated.example.test" })).status, 403);
  assert.equal(operations.length, 0);
  assert.equal((await f.call("source-list", input)).status, 200);
  assert.deepEqual(operations, [{ input, user: "fixture-user", target: "default" }]);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.call("extract-source", input)).status, 200);
  assert.equal(f.writes.length, 0);
});
test("reviewed extension properties are preserved and their loss blocks verification", async t => {
  for (const dropProperty of [undefined, "proj:shape"]) {
    const f = await fixture(t, { dropProperty });
    await f.login();
    const input = batch(1);
    input.items[0].properties["proj:shape"] = [12, 16];
    input.items[0].properties["proj:epsg"] = 32631;
    input.items[0].stac_extensions = ["https://stac-extensions.github.io/projection/v1.1.0/schema.json"];
    input.items[0].assets.data["raster:bands"] = [{ data_type: "uint16", nodata: 65535 }];
    const plan = await f.call("plan", input);
    assert.equal(plan.status, 200);
    await f.call("publish", { planId: plan.value.id, confirm: true });
    const job = await f.wait(plan.value.id);
    assert.equal(job.state, dropProperty ? "unverified" : "completed");
    const sent = f.writes.find(write => write.path.endsWith("/items")).payload;
    assert.deepEqual(sent.properties["proj:shape"], [12, 16]);
    assert.deepEqual(sent.stac_extensions, input.items[0].stac_extensions);
    assert.deepEqual(sent.links_s, [input.items[0].assets.data.href]);
    assert.equal(f.writes.length, 2);
  }
});
test("authenticated binary uploads reach only the extraction worker and are removed without catalog writes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-upload-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const metadata = { version: 1, category: "photo", geometry: null, bbox: null, properties: {},
    asset: { type: "image/jpeg", roles: ["data"], "file:size": 4 }, extensions: [], facts: [], warnings: [], missing: ["geometry", "time"] };
  const workerCalls = [];
  const sources = createSources(validateSourceConfig({ image: "stac-studio-extractor:1", roots: [] }), {
    directory, worker: async (path, product, filename, filenameTimezone) => {
      assert.equal(await readFile(path, "utf8"), "test");
      workerCalls.push({ product, filename, filenameTimezone });
      return metadata;
    }
  });
  const f = await fixture(t, { sources });
  await f.login();
  assert.equal((await f.upload("extract-upload?path=photo.jpg&size=4&consent=false", Buffer.from("test"))).status, 400);
  const result = await f.upload("extract-upload?path=photo.jpg&size=4&consent=true", Buffer.from("test"));
  assert.equal(result.status, 200);
  assert.deepEqual(result.value, metadata);
  assert.deepEqual(workerCalls, [{ product: false, filename: "photo.jpg", filenameTimezone: undefined }]);
  const utc = await f.upload("extract-upload?path=photo.jpg&size=4&consent=true&filenameTimezone=UTC", Buffer.from("test"));
  assert.equal(utc.status, 200);
  assert.deepEqual(workerCalls[1], { product: false, filename: "photo.jpg", filenameTimezone: "UTC" });
  const invalid = await f.upload("extract-upload?path=photo.jpg&size=4&consent=true&filenameTimezone=local", Buffer.from("test"));
  assert.equal(invalid.status, 400);
  assert.equal(workerCalls.length, 2);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(await readdir(directory), []);
});
test("item writes wait for collection search visibility without repeating collection creation", async t => {
  const f = await fixture(t, { collectionIndexLag: 3 });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed", job.error);
  assert.equal(f.writes.filter(write => write.path === "/stac/collections").length, 1);
  assert.equal(f.writes.length, 2);
  assert.equal(f.calls.filter(call => call.target.endsWith("/stac/collections?limit=10000")).length, 4);
});
test("missing or malformed collection index prevents all item submissions", async t => {
  for (const options of [{ collectionIndexLag: 100 }, { invalidCollectionList: true }]) {
    const f = await fixture(t, options);
    const plan = await f.plan(1);
    await f.call("publish", { planId: plan.id, confirm: true });
    const job = await f.wait(plan.id);
    assert.equal(job.state, "partial");
    assert.equal(job.collectionCreated, true);
    assert.equal(job.items[0].submitted, false);
    assert.equal(f.writes.length, 1);
    assert.match(job.error, /No items were submitted/);
  }
});
test("point imagery publishes a point index envelope without enlarging its STAC bounds", () => {
  const input = batch(1);
  input.items[0].geometry = { type: "Point", coordinates: [4, 52] };
  input.items[0].bbox = [4, 52, 4, 52];
  input.items[0].envelope_geo = [{ type: "Point", coordinates: [0, 0] }];
  const original = structuredClone(input);
  const result = preparePublication(input, config.target, "fixture-user");
  assert.deepEqual(result.items[0].envelope_geo, [{ type: "Point", coordinates: [4, 52] }]);
  assert.deepEqual(result.items[0].geometry, original.items[0].geometry);
  assert.deepEqual(result.items[0].bbox, original.items[0].bbox);
  assert.deepEqual(input, original, "Publication must not mutate the saved draft");
  assert.deepEqual(result.collection.extent.spatial.bbox, [[4, 52, 4, 52]]);
  const polygon = preparePublication(batch(1), config.target).items[0];
  assert.equal(polygon.envelope_geo, undefined);
  input.items[0].bbox = [3, 51, 5, 53];
  assert.throws(() => preparePublication(input, config.target), /invalid STAC/);
});

test("point-item publication completes with unchanged geometry and no write retries", async t => {
  const f = await fixture(t, { requirePointEnvelope: true });
  const input = batch(1);
  input.items[0].geometry = { type: "Point", coordinates: [4, 52] };
  input.items[0].bbox = [4, 52, 4, 52];
  await f.login();
  const plan = await f.call("plan", input);
  assert.equal(plan.status, 200);
  await f.call("publish", { planId: plan.value.id, confirm: true });
  const job = await f.wait(plan.value.id);
  assert.equal(job.state, "completed");
  assert.equal(job.items[0].verified, true);
  assert.equal(f.writes.length, 2);
});

test("Geoportal item failures retain allowlisted index diagnosis without leaking raw detail or retrying", async t => {
  const f = await fixture(t, { rejectItemResponse: { code: "500", message: "Stac Item could not be added.",
    detail: [{ error: { type: "mapper_parsing_exception", reason: "private source bytes",
      root_cause: [{ type: "untrusted_secret", reason: "fixture-password" }] } }] } });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "partial");
  assert.match(job.error, /mapper_parsing_exception: Search index rejected an item field or its type/);
  assert.doesNotMatch(job.error, /private source|untrusted_secret|fixture-password/);
  assert.equal(f.writes.length, 2);
});
test("upstream validation errors identify the failed request, preserve safe detail and never retry writes", async t => {
  const f = await fixture(t, { rejectItem: "Missing required field properties.datetime. password=private token=private fixture-password https://example.test/?access_token=private" });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "partial");
  assert.equal(job.collectionCreated, true);
  assert.match(job.error, /POST \/stac\/collections\/reviewed-imagery\/items/);
  assert.match(job.error, /Missing required field properties.datetime/);
  assert.doesNotMatch(job.error, /private|fixture-password|access_token/);
  assert.equal(f.writes.length, 2);
  const stored = JSON.parse(await readFile(join(f.directory, `${job.id}.json`), "utf8"));
  assert.equal(stored.error, job.error);
  const readFailure = await fixture(t, { rejectRead: "Invalid metadata lookup." });
  await readFailure.login();
  const rejected = await readFailure.call("plan", batch(1));
  assert.equal(rejected.status, 502);
  assert.match(rejected.value.error, /GET \/rest\/metadata\/item\/scene-0/);
  assert.match(rejected.value.error, /Invalid metadata lookup/);
  assert.equal(readFailure.writes.length, 0);
});
test("non-JSON STAC responses identify HTTP status and path instead of blaming stored metadata", async t => {
  const f = await fixture(t, { nonJsonSearch: true });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.collectionCreated, true);
  assert.equal(job.items[0].created, true);
  assert.equal(job.items[0].verified, true);
  assert.match(job.error, /non-JSON response to GET \/stac\/search \(HTTP 406\)/);
  assert.equal(f.writes.length, 2);
});
test("non-JSON HTTP 500 after collection POST stops all item writes and reconciles only collection evidence after restart", async t => {
  const f = await fixture(t, { nonJsonCollectionFailure: true });
  const plan = await f.plan(185);
  await f.call("publish", { planId: plan.id, confirm: true });
  const stopped = await f.wait(plan.id);
  assert.equal(stopped.state, "partial");
  assert.equal(stopped.collectionSubmitted, true);
  assert.equal(stopped.collectionCreated, false);
  assert.ok(stopped.items.every(item => !item.submitted && !item.created));
  assert.match(stopped.error, /non-JSON response to POST \/stac\/collections \(HTTP 500\)/);
  assert.doesNotMatch(stopped.error, /fixture server error/);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true })).value.id, plan.id);
  f.restart(); await f.login();
  for (const status of ["matching", "different", "not-found"]) {
    if (status === "different") f.collections.get(stopped.collectionId).title = "Someone else's collection";
    if (status === "not-found") f.collections.clear();
    const calls = f.calls.length;
    const checked = await f.call(`reconcile?id=${plan.id}`, {});
    assert.equal(checked.status, 200);
    assert.equal(checked.value.state, "unverified");
    assert.equal(checked.value.error, stopped.error, "receiver diagnosis survives reconciliation");
    assert.equal(checked.value.collectionCheck.status, status);
    assert.equal(checked.value.collectionVerified, status === "matching");
    assert.equal(checked.value.collectionCreated, false);
    assert.ok(checked.value.items.every(item => !item.submitted && !item.verified));
    assert.deepEqual(f.calls.slice(calls).map(({ method, target }) => [method, target]),
      [["GET", `${config.target}/stac/collections/${stopped.collectionId}`]]);
    assert.deepEqual((await f.call(`job?id=${plan.id}`)).value.collectionCheck, checked.value.collectionCheck);
  }
  assert.deepEqual(f.writes.map(write => write.path), ["/stac/collections"]);
});
test("a 185-item collection avoids per-item dynamic fields and retains every imagery asset on its Item", async t => {
  const input = batch(185);
  const prepared = preparePublication(input, config.target);
  assert.ok(mappedFields({ ...prepared.collection, assets: prepared.legacyCollectionAssets }) > 1000);
  assert.ok(mappedFields(prepared.collection) < 1000);
  const f = await fixture(t, { collectionFieldLimit: 1000 });
  const plan = await f.plan(185);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed");
  assert.equal(job.items.length, 185);
  assert.ok(job.items.every(item => item.created && item.verified && item.searchable));
  assert.equal(f.writes.filter(write => write.path === "/stac/collections").length, 1);
  assert.equal(f.writes[0].payload.assets, undefined);
  assert.equal(f.writes[0].payload.legacyCollectionAssets, undefined);
  assert.deepEqual(f.writes[0].payload.extent, prepared.collection.extent);
  assert.equal(f.items.size, 185);
  for (const [id, item] of f.items)
    assert.deepEqual(item.assets, input.items.find(candidate => candidate.id === id).assets);
});
for (const listing of ["legacy", "empty"]) test(`a matching empty collection preserves its ${listing} asset listing and rejects changed imagery`, async t => {
  const f = await fixture(t);
  const payload = preparePublication(batch(2), config.target);
  const existing = { ...payload.collection, assets: listing === "legacy" ? payload.legacyCollectionAssets : {} };
  f.collections.set(existing.id, structuredClone(existing));
  f.collections.get(existing.id).assets["scene-0"] = { href: "https://different.example.test/other.tif" };
  await f.login();
  assert.equal((await f.call("plan", batch(2))).status, 409);
  assert.equal(f.writes.length, 0);
  f.collections.set(existing.id, structuredClone(existing));
  const plan = await f.plan(2);
  assert.equal(plan.mode, "complete-empty");
  await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal((await f.wait(plan.id)).state, "completed");
  assert.deepEqual(f.collections.get(existing.id), existing);
  assert.equal(f.writes.filter(write => write.path === "/stac/collections").length, 0);
});
test("search rewriting the acquisition date is not reported as full verification or automatically republished", async t => {
  const f = await fixture(t, { searchDateMismatch: true });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "unverified");
  assert.equal(job.items[0].verified, true);
  assert.equal(job.items[0].searchable, true);
  assert.deepEqual(job.items[0].searchDifferences, ["datetime"]);
  assert.match(job.error, /search shows different datetime/);
  const reconciled = await f.call(`reconcile?id=${plan.id}`, {});
  assert.equal(reconciled.status, 200);
  assert.deepEqual(reconciled.value.items[0].searchDifferences, ["datetime"]);
  assert.equal(f.writes.length, 2);
});
test("publisher is disabled without configuration; origin, sign-in, role and CSRF fail closed", async t => {
  const disabled = await fixture(t, { disabled: true });
  assert.equal((await disabled.call("config")).value.enabled, false);
  assert.equal((await disabled.call("login", {})).status, 503);
  const f = await fixture(t);
  assert.equal((await f.call("session")).value.signedIn, false);
  assert.equal((await f.call("login", {}, { Origin: "https://studio.example.test:8447" })).status, 403);
  assert.equal((await f.call("login", { username: "fixture-user", password: "wrong" })).status, 401);
  const loggedIn = await f.login();
  assert.match(loggedIn.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict; Path=\//);
  assert.equal((await f.call("plan", batch(), { "X-Studio-CSRF": "wrong" })).status, 403);
  const denied = await fixture(t, { noRole: true });
  assert.equal((await denied.call("login", { username: "fixture-user", password: "fixture-password" })).status, 403);
  assert.equal(f.writes.length, 0);
});
test("review and sign-in never write; confirmation imports the entire batch and verifies persisted/searchable items", async t => {
  const f = await fixture(t);
  const plan = await f.plan();
  assert.equal(f.writes.length, 0);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: false })).status, 409);
  const [first, duplicate] = await Promise.all([
    f.call("publish", { planId: plan.id, confirm: true }),
    f.call("publish", { planId: plan.id, confirm: true })
  ]);
  assert.equal(first.value.id, plan.id);
  assert.equal(duplicate.value.id, plan.id);
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed");
  assert.equal(job.collectionVerified, true);
  assert.ok(job.items.every(item => item.verified && item.searchable));
  assert.equal(job.assetAccessVerified, false);
  assert.equal(f.writes.length, 3);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true })).value.id, plan.id);
  assert.equal(f.writes.length, 3);
  const receipt = await readFile(join(f.directory, `${plan.id}.json`), "utf8");
  assert.ok(!receipt.includes("fixture-password") && !receipt.includes("Basic "));
  assert.equal((await readdir(f.directory)).length, 1);
});
test("collection and global item conflicts prevent all writes", async t => {
  const f = await fixture(t);
  await f.login();
  f.collections.set("reviewed-imagery", { id: "reviewed-imagery" });
  assert.equal((await f.call("plan", batch())).status, 409);
  f.collections.clear();
  f.items.set("scene-1", { id: "scene-1", collection: "unrelated" });
  assert.equal((await f.call("plan", batch())).status, 409);
  assert.equal(f.writes.length, 0);
});
test("expiry and conflicts appearing after review block publication without overwrites", async t => {
  const f = await fixture(t);
  let plan = await f.plan();
  f.advance(11 * 60000);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true })).status, 409);
  plan = (await f.call("plan", batch())).value;
  f.collections.set("reviewed-imagery", { id: "reviewed-imagery" });
  await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal((await f.wait(plan.id)).state, "failed");
  assert.equal((await f.call(`reconcile?id=${plan.id}`, {})).value.state, "failed");
  assert.equal(f.writes.length, 0);
  f.advance(30 * 60000);
  assert.equal((await f.call("job?id=" + plan.id)).status, 401);
});
test("partial failure stops the batch and read-only reconciliation never resubmits", async t => {
  const f = await fixture(t, { failSecond: true });
  const plan = await f.plan(3);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "partial");
  assert.equal(job.items[0].created, true);
  assert.equal(job.items[1].submitted, true);
  assert.equal(job.items[2].submitted, false);
  const calls = f.calls.length;
  const checked = await f.call(`reconcile?id=${job.id}`, {});
  assert.equal(checked.value.state, "unverified");
  assert.equal(checked.value.items[0].searchable, true);
  assert.ok(f.calls.slice(calls).every(call => !call.target.includes("scene-2")), "never attribute an unsent record to this job");
  assert.equal(f.writes.length, 3);
});
test("manual batch continues after an item rejection and a read-only check never repeats the write", async t => {
  const f = await fixture(t, { failSecond: true, missingHttp: true });
  await f.login();
  const plan = await f.call("plan", { ...batch(3), individual: true, collectionAction: "detect" });
  assert.deepEqual(plan.value.exceptions, []);
  await f.call("publish", { planId: plan.value.id, confirm: true });
  const job = await f.wait(plan.value.id);
  assert.equal(job.state, "partial");
  assert.deepEqual(job.items.map(i => [i.created, i.verified, i.searchable]), [[true,true,true], [false,false,false], [true,true,true]]);
  assert.match(job.items[1].error, /HTTP 500/);
  const before = f.writes.length;
  assert.equal((await f.call(`reconcile?id=${job.id}`, {})).value.state, "partial");
  assert.equal(f.writes.length, before);
});
test("manual review distinguishes a cross-collection collision from an inconclusive lookup and imports the eligible ID", async t => {
  const f = await fixture(t, { unknownItem: "scene-1" });
  await f.login();
  f.items.set("scene-0", { id: "scene-0", type: "Feature", collection: "another", sys_owner_s: "fixture-user" });
  const { value: plan } = await f.call("plan", { ...batch(3), individual: true });
  assert.deepEqual(plan.exceptions.map(i => [i.id, i.canOverwrite]), [["scene-0", false], ["scene-1", false]]);
  assert.match(plan.exceptions[0].error, /exists/);
  assert.match(plan.exceptions[1].error, /did not confirm/);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true, overwriteIds: ["scene-0"] })).status, 409);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.deepEqual(job.items.map(i => i.submitted), [false, false, true]);
  assert.equal(f.items.get("scene-0").collection, "another");
  assert.equal(f.writes.length, 2);
});
test("manual overwrite binds each selection to the reviewed record, collection, owner and permissions", async t => {
  const f = await fixture(t, { admin: true });
  const input = { ...batch(3), individual: true, collectionAction: "detect" };
  const payload = preparePublication(input, config.target, "fixture-user");
  await f.login();
  f.collections.set(payload.collection.id, payload.collection);
  for (const [index, item] of payload.items.entries())
    f.items.set(item.id, { ...item, sys_owner_s: index === 1 ? "someone-else" : "fixture-user",
      sys_access_s: "private", sys_access_groups_s: ["private-group"], sys_approval_status_s: "pending" });
  input.items[0].properties.title = "Reviewed replacement";
  assert.equal((await f.call("plan", input)).value.code, "collection_exists");
  const { value: plan } = await f.call("plan", { ...input, collectionAction: "append" });
  assert.deepEqual(plan.exceptions.map(i => i.canOverwrite), [true, false, true]);
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true, overwriteIds: ["scene-1"] })).status, 409);
  assert.equal(f.writes.length, 0);
  f.items.get("scene-2").description = "external edit";
  await f.call("publish", { planId: plan.id, confirm: true, overwriteIds: ["scene-0", "scene-2"] });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "partial");
  assert.equal(job.items[0].updated, true);
  assert.equal(job.items[0].verified, true);
  assert.equal(job.items[0].xmlVerified, true);
  assert.equal(job.items[1].submitted, false);
  assert.match(job.items[2].error, /changed since review/);
  assert.equal(f.items.get("scene-0").properties.title, "Reviewed replacement");
  assert.deepEqual(f.items.get("scene-0").sys_access_groups_s, ["private-group"]);
  assert.deepEqual(f.writes.map(w => [w.method, w.path]), [["PUT", "/rest/metadata/item/scene-0"]]);
  const updated = f.items.get("scene-0");
  updated.sys_xml_clob = updated.sys_xml_clob.replace("Reviewed replacement", "Unexpected change");
  updated.sys_approval_status_s = "different";
  const checked = await f.call(`reconcile?id=${job.id}`, {});
  assert.deepEqual(checked.value.items[0].storedDifferences.sort(), ["record access or approval", "sys_xml_clob"]);
  assert.equal(checked.value.items[0].verified, false);
  assert.equal(f.writes.length, 1);
});
test("item-level denial skips that ID only while this account is still a verified publisher", async t => {
  const options = { deniedItem: "scene-0" };
  const f = await fixture(t, options);
  await f.login();
  const { value: plan } = await f.call("plan", { ...batch(), individual: true });
  assert.deepEqual(plan.exceptions.map(i => [i.id, i.canOverwrite]), [["scene-0", false]]);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.items[0].submitted, false);
  assert.equal(job.items[1].verified, true);
  assert.deepEqual(f.writes.map(w => w.payload.id), ["reviewed-imagery", "scene-1"]);
  options.noRole = true;
  assert.equal((await f.call("plan", { ...batch(), individual: true })).status, 403);
  assert.equal(f.writes.length, 2);
});
test("timeout after a write is uncertain; a saved receipt survives restart and can verify without retry", async t => {
  const f = await fixture(t, { timeoutAfterWrite: true });
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal((await f.wait(plan.id)).state, "partial");
  f.restart();
  await f.login();
  const checked = await f.call(`reconcile?id=${plan.id}`, {});
  assert.equal(checked.value.state, "completed");
  assert.equal(f.writes.length, 2);
  assert.equal((await f.call("job?id=../../config")).status, 400);
});
test("in-flight receipt recovery is explicit; other accounts cannot read or reconcile it", async t => {
  const options = {};
  const f = await fixture(t, options);
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  await f.wait(plan.id);
  const file = join(f.directory, `${plan.id}.json`);
  const receipt = JSON.parse(await readFile(file, "utf8"));
  receipt.state = "running";
  await writeFile(file, JSON.stringify(receipt));
  f.restart();
  await f.login();
  assert.equal((await f.call(`job?id=${plan.id}`)).value.state, "interrupted");
  options.identity = "different-user";
  await f.login();
  assert.equal((await f.call(`job?id=${plan.id}`)).status, 403);
  assert.equal((await f.call(`reconcile?id=${plan.id}`, {})).status, 403);
  assert.equal(f.writes.length, 2);
});
test("a stale pre-rename receipt read cannot overwrite the finished job as interrupted", async t => {
  const options = { timeoutAfterWrite: true };
  const f = await fixture(t, options);
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal((await f.wait(plan.id)).state, "partial");
  options.staleRunningRead = true;
  assert.equal((await f.call(`job?id=${plan.id}`)).value.state, "partial");
  const stored = JSON.parse(await readFile(join(f.directory, `${plan.id}.json`), "utf8"));
  assert.equal(stored.state, "partial");
});
test("sign-out invalidates the session and repeated failed logins are bounded", async t => {
  const f = await fixture(t);
  await f.login();
  assert.equal((await f.call("logout", {})).status, 200);
  assert.equal((await f.call("plan", batch())).status, 401);
  for (let attempt = 0; attempt < 7; attempt++)
    assert.equal((await f.call("login", { username: "fixture-user", password: "wrong" })).status, 401);
  assert.equal((await f.call("login", { username: "fixture-user", password: "wrong" })).status, 429);
  assert.equal(f.writes.length, 0);
});
for (const options of [{ mismatch: true }, { noSearch: true }]) {
  test(`mismatched or unsearchable metadata is not success: ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, options);
    const plan = await f.plan(1);
    await f.call("publish", { planId: plan.id, confirm: true });
    assert.equal((await f.wait(plan.id)).state, "unverified");
    assert.equal(f.writes.length, 2);
  });
}
const multiConfig = validateGeoportalConfig({
  publicOrigin: config.publicOrigin, defaultTarget: "local",
  targets: [
    { id: "local", label: "Local testing", target: "https://local.example.test/addon-test" },
    { id: "azure", label: "Azure testing", target: "https://azure.example.test/geoportal" }
  ]
});
test("destinations are approved, named and isolated; unknown URLs never receive credentials", async t => {
  for (const targets of [
    [{ label: "Missing ID", target: config.target }],
    [multiConfig.targets[0], multiConfig.targets[0]],
    [{ id: "bad/id", label: "Bad ID", target: config.target }]
  ]) assert.throws(() => validateGeoportalConfig({ publicOrigin: config.publicOrigin, targets }));
  const f = await fixture(t, { config: multiConfig });
  assert.equal((await f.call("config")).value.defaultTarget, "local");
  assert.equal((await f.call("unknown/login", { username: "fixture-user", password: "fixture-password" })).status, 404);
  assert.equal(f.calls.length, 0);
  const localLogin = await f.login("local");
  const localCookie = localLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await f.call("azure/plan", batch(), { Cookie: localCookie })).status, 401);
  assert.ok(f.calls.every(call => call.destination === "local"));
  const localPlan = (await f.call("local/plan", batch(1))).value;
  await f.call("local/publish", { planId: localPlan.id, confirm: true });
  assert.equal((await f.wait(localPlan.id, "local")).state, "completed");
  await f.login("azure");
  assert.equal((await f.call(`azure/job?id=${localPlan.id}`)).status, 403);
  assert.equal((await f.call(`azure/reconcile?id=${localPlan.id}`, {})).status, 403);
  const azurePlan = (await f.call("azure/plan", { ...batch(1), target: "https://unapproved.example.test/geoportal" })).value;
  assert.equal(azurePlan.target, multiConfig.targets[1].target);
  await f.call("azure/publish", { planId: azurePlan.id, confirm: true });
  assert.equal((await f.wait(azurePlan.id, "azure")).state, "completed");
  assert.equal(f.destinations.get("local").items.size, 1);
  assert.equal(f.destinations.get("azure").items.size, 1);
});
for (const destination of multiConfig.targets) {
  test(`matching empty collections are completed without recreating or changing their definition: ${destination.id}`, async t => {
    const f = await fixture(t, { config: multiConfig });
    const payload = preparePublication(batch(), destination.target);
    const store = f.destinations.get(destination.id);
    store.collections.set(payload.collection.id, structuredClone(payload.collection));
    const before = structuredClone(store.collections.get(payload.collection.id));
    const plan = await f.plan(2, destination.id);
    assert.equal(plan.mode, "complete-empty");
    assert.equal(f.writes.length, 0);
    await f.call(`${destination.id}/publish`, { planId: plan.id, confirm: true });
    const job = await f.wait(plan.id, destination.id);
    assert.equal(job.state, "completed");
    assert.equal(job.collectionCreated, false);
    assert.equal(job.collectionReused, true);
    assert.equal(job.collectionVerified, true);
    assert.equal(f.writes.length, 2);
    assert.ok(f.writes.every(write => write.path.endsWith("/items")));
    assert.deepEqual(store.collections.get(payload.collection.id), before);
  });
}
test("populated collections, uncertain emptiness, mismatched definitions and conflicting IDs fail closed", async t => {
  const options = {};
  const f = await fixture(t, options);
  const payload = preparePublication(batch(), config.target);
  f.collections.set(payload.collection.id, structuredClone(payload.collection));
  await f.login();
  f.items.set("other-item", { id: "other-item", collection: payload.collection.id });
  assert.equal((await f.call("plan", batch())).status, 409);
  f.items.clear();
  options.missingCount = true;
  assert.equal((await f.call("plan", batch())).status, 409);
  options.missingCount = false;
  f.collections.get(payload.collection.id).license = "proprietary";
  assert.equal((await f.call("plan", batch())).status, 409);
  f.collections.set(payload.collection.id, structuredClone(payload.collection));
  f.items.set("scene-0", { id: "scene-0", collection: "unrelated" });
  assert.equal((await f.call("plan", batch())).status, 409);
  assert.equal(f.writes.length, 0);
});
test("existing collection and empty-state checks repeat after confirmation", async t => {
  const f = await fixture(t);
  const payload = preparePublication(batch(), config.target);
  f.collections.set(payload.collection.id, payload.collection);
  const plan = await f.plan();
  f.items.set("other-item", { id: "other-item", collection: payload.collection.id });
  await f.call("publish", { planId: plan.id, confirm: true });
  assert.equal((await f.wait(plan.id)).state, "failed");
  assert.equal(f.writes.length, 0);
});
test("explicit append uses the verified Studio creator and existing definition, never another collection or a completed item", async t => {
  const options = {};
  const f = await fixture(t, options);
  const create = await f.plan(1);
  await f.call("publish", { planId: create.id, confirm: true });
  assert.equal((await f.wait(create.id)).state, "completed");
  const before = structuredClone(f.collections.get(create.collectionId)), first = structuredClone(f.items.get("scene-0"));
  const next = { ...batch(2), items: batch(2).items.slice(1) };
  assert.equal((await f.call("plan", next)).status, 409);
  options.identity = "other-publisher";
  await f.login();
  assert.equal((await f.call("plan", { ...next, collectionAction: "append" })).status, 403);
  options.identity = "fixture-user";
  await f.login();
  assert.equal((await f.call("plan", { ...next, collectionAction: "replace" })).status, 400);
  assert.equal((await f.call("plan", { ...next, collectionId: "absent", collectionAction: "append" })).status, 409);
  const append = await f.call("plan", { ...next, collectionAction: "append" });
  assert.equal(append.status, 200); assert.equal(append.value.mode, "append");
  assert.equal((await f.call("publish", { planId: append.value.id, confirm: false })).status, 409);
  assert.equal(f.writes.length, 2);
  await f.call("publish", { planId: append.value.id, confirm: true });
  const job = await f.wait(append.value.id);
  assert.equal(job.state, "completed"); assert.equal(job.collectionReused, true);
  assert.equal(job.collectionSubmitted, false); assert.equal(job.collectionVerified, true);
  assert.deepEqual(f.collections.get(create.collectionId), before);
  assert.deepEqual(f.items.get(first.id), first);
  assert.deepEqual(f.writes.slice(2).map(write => write.path), [`/stac/collections/${create.collectionId}/items`]);
  assert.equal((await f.call("plan", { ...next, collectionAction: "append" })).status, 409);
  assert.equal(f.writes.length, 3);
});
test("administrator append fails closed on incompatible rights, coverage, changed collection or revoked authority", async t => {
  const options = { admin: true };
  const f = await fixture(t, options);
  await f.login();
  const next = { ...batch(1), collectionAction: "append" };
  const existing = preparePublication(batch(2), config.target).collection;
  f.collections.set(existing.id, existing);
  for (const change of [
    copy => { copy.license = "CC-BY-4.0"; },
    copy => { copy.providers = [{ name: "Other" }]; },
    copy => { copy.extent.spatial.bbox = [[4, 51, 5, 52]]; },
    copy => { copy.extent.temporal.interval = [[null, "2024-01-01T00:00:00Z"]]; },
    copy => { copy.extent.temporal.interval = [["2024-06-08T10:46:31.000000001Z", null]]; },
    copy => { copy.extent.temporal.interval = [[null, "unknown"]]; },
    copy => { copy.links.push({ rel: "license", href: "https://example.test/usage-terms" }); },
    copy => { copy.assets = { "scene-0": { href: "https://imagery.example.test/different.tif" } }; }
  ]) {
    const copy = structuredClone(existing); change(copy);
    f.collections.set(existing.id, copy);
    assert.equal((await f.call("plan", next)).status, 409);
  }
  f.collections.set(existing.id, existing);
  let plan = await f.call("plan", next);
  assert.equal(plan.status, 200);
  existing.title = "Renamed";
  await f.call("publish", { planId: plan.value.id, confirm: true });
  assert.match((await f.wait(plan.value.id)).error, /changed since append review/);
  plan = await f.call("plan", next);
  assert.equal(plan.status, 200);
  options.admin = false;
  await f.call("publish", { planId: plan.value.id, confirm: true });
  assert.match((await f.wait(plan.value.id)).error, /requires a verified Geoportal administrator/);
  assert.equal(f.writes.length, 0);
});
const farItem = (overrides = {}) => {
  const item = buildItem({ ...manualDraft(), id: "far-scene", title: "Far scene", datetime: "2023-01-02T03:04:05Z",
    bbox: [-10, 40, -9, 41], href: "https://imagery.example.test/far.tif", ...overrides }, "old-collection", "https://old.example.test/stac");
  item.assets.data.type = COG;
  item.properties["proj:epsg"] = 4326;
  return item;
};
const farBatch = (...items) => ({ collectionId: "reviewed-imagery", items: items.length ? items : [farItem()],
  individual: true, collectionAction: "append" });
async function existingCollection(f, change) {
  const existing = preparePublication(batch(2), config.target).collection;
  change?.(existing);
  f.collections.set(existing.id, structuredClone(existing));
  await f.login();
  return existing;
}
// The consent travels with the publish approval, so one approval widens the extent and publishes the items.
async function widen(f, review, extra = {}) {
  const started = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true, ...extra });
  assert.equal(started.status, 202, JSON.stringify(started.value));
  return f.wait(review.value.id);
}
const itemPosts = f => f.writes.filter(write => write.path === "/stac/collections/reviewed-imagery/items");
test("one approval widens an existing collection's extent and publishes the item outside it, changing only the extent", async t => {
  const f = await fixture(t, { admin: true });
  const existing = await existingCollection(f);
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.exceptions.map(({ id, kind, widenable, canOverwrite }) => [id, kind, widenable, canOverwrite]),
    [["far-scene", "extent", true, false]]);
  assert.match(review.value.exceptions[0].error, /outside the existing collection extent or time interval/);
  assert.deepEqual(review.value.widening, { itemIds: ["far-scene"],
    from: { bbox: [4, 52, 5, 53], interval: ["2024-06-08T10:46:31.000Z", "2024-06-08T10:46:31.000Z"] },
    to: { bbox: [-10, 40, 5, 53], interval: ["2023-01-02T03:04:05Z", "2024-06-08T10:46:31.000Z"] } });
  assert.equal(f.writes.length, 0, "Review never changes a collection");
  assert.equal((await f.call("publish", { planId: review.value.id, confirm: true })).status, 409, "Without the consent nothing is selected");
  assert.equal(f.writes.length, 0);
  const job = await widen(f, review);
  assert.equal(job.state, "completed", JSON.stringify(job));
  assert.deepEqual(job.widening, { state: "applied", itemIds: ["far-scene"], from: review.value.widening.from, to: review.value.widening.to });
  assert.equal(job.collectionVerified, true);
  assert.equal("definitionChanges" in job, false, "Receipt lineage stays private");
  assert.deepEqual(f.writes.map(write => [write.method ?? "POST", write.path]),
    [["PUT", "/stac/collections"], ["POST", "/stac/collections/reviewed-imagery/items"]]);
  const withoutExtent = ({ extent, ...rest }) => rest;
  const stored = f.collections.get("reviewed-imagery");
  assert.deepEqual(withoutExtent(stored), withoutExtent(existing), "Only the extent is rewritten");
  assert.deepEqual(stored.extent, { spatial: { bbox: [[-10, 40, 5, 53]] },
    temporal: { interval: [["2023-01-02T03:04:05Z", "2024-06-08T10:46:31.000Z"]] } });
  const again = await f.call("plan", farBatch(farItem({ id: "far-again" })));
  assert.deepEqual(again.value.exceptions, []);
  assert.equal(again.value.widening, undefined);
});
test("a collection is widened only when the approval says so and only for what the review offered", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const review = await f.call("plan", farBatch(batch(3).items[2], farItem()));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.exceptions.map(({ id, kind }) => [id, kind]), [["far-scene", "extent"]]);
  for (const widenCollection of ["yes", 1, null])
    assert.equal((await f.call("publish", { planId: review.value.id, confirm: true, widenCollection })).status, 400);
  assert.equal(f.writes.length, 0);
  const publish = await f.call("publish", { planId: review.value.id, confirm: true });
  assert.equal(publish.status, 202, JSON.stringify(publish.value));
  const job = await f.wait(review.value.id);
  assert.equal(job.state, "partial");
  assert.equal(job.widening, undefined);
  assert.deepEqual(job.items.map(item => [item.id, item.created, !!item.error]), [["scene-2", true, false], ["far-scene", false, true]]);
  assert.match(job.items[1].error, /outside the existing collection extent/);
  assert.deepEqual(f.writes.map(write => write.path), ["/stac/collections/reviewed-imagery/items"]);
  assert.deepEqual(f.collections.get("reviewed-imagery").extent.spatial.bbox, [[4, 52, 5, 53]]);
});
test("a widening that is refused still publishes the items inside the extent and lists the rest", async t => {
  const f = await fixture(t, { admin: true, rawRecord: stored => ({ ...stored, description: "Different" }) });
  await existingCollection(f);
  const review = await f.call("plan", farBatch(batch(3).items[2], farItem()));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  const job = await widen(f, review);
  assert.equal(job.state, "partial", JSON.stringify(job));
  assert.equal(job.widening.state, "refused");
  assert.deepEqual(job.items.map(item => [item.id, item.verified, !!item.error]), [["scene-2", true, false], ["far-scene", false, true]]);
  assert.match(job.items[1].error, /^Not published: the collection's extent could not be widened\. .*stored record differs/);
  assert.deepEqual(f.writes.map(write => write.path), ["/stac/collections/reviewed-imagery/items"]);
});
test("a widening preview unions only what the reviewed items exceed and leaves open ends open", async t => {
  const interval = (item, start, end) => Object.assign(item.properties, { datetime: null, start_datetime: start, end_datetime: end });
  for (const [name, change, item, expected] of [
    ["place only", () => {}, farItem({ datetime: "2024-06-08T10:46:31Z" }),
      { bbox: [-10, 40, 5, 53], interval: ["2024-06-08T10:46:31.000Z", "2024-06-08T10:46:31.000Z"] }],
    ["later date only", () => {}, farItem({ bbox: [4, 52, 5, 53], datetime: "2025-03-04T05:06:07Z" }),
      { bbox: [4, 52, 5, 53], interval: ["2024-06-08T10:46:31.000Z", "2025-03-04T05:06:07Z"] }],
    ["open start", existing => { existing.extent.temporal.interval = [[null, "2024-06-08T10:46:31.000Z"]]; },
      farItem({ bbox: [4, 52, 5, 53], datetime: "2025-03-04T05:06:07Z" }),
      { bbox: [4, 52, 5, 53], interval: [null, "2025-03-04T05:06:07Z"] }],
    ["open end", existing => { existing.extent.temporal.interval = [["2024-06-08T10:46:31.000Z", null]]; },
      farItem({ bbox: [4, 52, 5, 53], datetime: "2020-01-01T00:00:00Z" }),
      { bbox: [4, 52, 5, 53], interval: ["2020-01-01T00:00:00Z", null] }],
    ["acquisition interval", () => {}, (() => {
      const scene = farItem({ bbox: [4, 52, 5, 53] });
      interval(scene, "2022-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
      return scene;
    })(), { bbox: [4, 52, 5, 53], interval: ["2022-01-01T00:00:00Z", "2026-01-01T00:00:00Z"] }]
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, { admin: true });
      await existingCollection(f, change);
      const review = await f.call("plan", farBatch(item));
      assert.equal(review.status, 200, JSON.stringify(review.value));
      assert.deepEqual(review.value.widening.to, expected);
    });
  }
});
test("widening keeps the creator's append rights and earlier receipts verifiable even when an administrator widens", async t => {
  const options = {};
  const f = await fixture(t, options);
  const create = await f.plan(1);
  await f.call("publish", { planId: create.id, confirm: true });
  assert.equal((await f.wait(create.id)).state, "completed");
  assert.equal((await f.call("plan", farBatch())).value.exceptions[0].kind, "extent", "The verified creator may review a widening");
  Object.assign(options, { identity: "other-admin", admin: true, itemOwner: "other-admin" });
  await f.login();
  const review = await f.call("plan", farBatch());
  const widened = await widen(f, review);
  assert.equal(widened.state, "completed", JSON.stringify(widened));
  assert.equal(widened.widening.state, "applied");
  Object.assign(options, { identity: "fixture-user", admin: false, itemOwner: undefined });
  await f.login();
  const checked = await f.call(`reconcile?id=${create.id}`, {});
  assert.equal(checked.value.state, "completed");
  assert.equal(checked.value.collectionVerified, true);
  assert.equal("definitionChanges" in checked.value, false, "Receipt lineage stays private");
  const next = await f.call("plan", farBatch(farItem({ id: "far-next" })));
  assert.equal(next.status, 200, JSON.stringify(next.value));
  assert.deepEqual(next.value.exceptions, []);
  await f.call("publish", { planId: next.value.id, confirm: true });
  assert.equal((await f.wait(next.value.id)).state, "completed");
});
test("a verified creator can widen their own collection without administrator rights", async t => {
  const options = {};
  const f = await fixture(t, options);
  const create = await f.plan(1);
  await f.call("publish", { planId: create.id, confirm: true });
  assert.equal((await f.wait(create.id)).state, "completed");
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  const widened = await widen(f, review);
  assert.equal(widened.state, "completed", JSON.stringify(widened));
  assert.equal(widened.widening.state, "applied");
  const next = await f.call("plan", farBatch(farItem({ id: "far-next" })));
  assert.deepEqual(next.value.exceptions, []);
  options.identity = "other-publisher";
  await f.login();
  assert.equal((await f.call("plan", farBatch())).status, 403, "Another publisher gains nothing from the widening");
});
test("a widening that cannot be relied on is refused before any change, and nothing outside the extent is published", async t => {
  const geometry = { type: "Polygon", coordinates: [[[4, 52], [5, 52], [5, 53], [4, 53], [4, 52]]] };
  const unavailable = /did not give Studio this collection's stored record/;
  for (const { name, options, seed, code, error, written } of [
    { name: "stored record unreadable", options: { rawCollection: "redirect" }, code: "extent_unavailable", error: unavailable },
    { name: "stored record denied", options: { rawCollection: "denied" }, code: "extent_unavailable", error: unavailable },
    { name: "stored record differs from the published one", options: { rawRecord: stored => ({ ...stored, description: "Different" }) },
      code: "extent_unavailable", error: /stored record differs/ },
    { name: "custom boundary", seed: existing => { existing.extent.spatial.geometry = geometry; },
      code: "extent_unavailable", error: /custom boundary/ },
    { name: "record without providers, which Geoportal would reject on update", seed: existing => { delete existing.providers; },
      code: "extent_unavailable", error: /requires providers/ },
    { name: "automatic source", options: { automation: { covers: () => true } }, code: "extent_automatic", error: /automatic source/ },
    { name: "update denied", options: { denyCollectionUpdate: true }, code: "extent_denied", written: 1,
      error: /did not allow this account to change the collection's extent/ }
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, { admin: true, ...options });
      await existingCollection(f, seed);
      const review = await f.call("plan", farBatch());
      assert.equal(review.status, 200, JSON.stringify(review.value));
      const before = structuredClone(f.collections.get("reviewed-imagery"));
      const job = await widen(f, review);
      assert.equal(job.state, "partial", JSON.stringify(job));
      assert.equal(job.widening.state, "refused");
      assert.equal(job.widening.code, code);
      assert.match(job.widening.error, error);
      assert.match(job.items[0].error, /^Not published: the collection's extent could not be widened\. /);
      assert.equal(job.items[0].submitted, false);
      assert.equal(f.writes.length, written ?? 0, "Nothing is written unless Geoportal itself decided");
      assert.equal(itemPosts(f).length, 0);
      assert.deepEqual(f.collections.get("reviewed-imagery"), before);
    });
  }
});
test("a collection that changed after review stops the batch before the extent or any item is written", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  f.collections.get("reviewed-imagery").title = "Renamed";
  const job = await widen(f, review);
  assert.equal(job.state, "failed", JSON.stringify(job));
  assert.match(job.error, /changed since append review/);
  assert.equal(job.widening.state, "pending", "The page must say the collection was not changed");
  assert.equal(f.writes.length, 0);
});
test("an expired review cannot widen or publish", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const review = await f.call("plan", farBatch());
  f.advance(11 * 60 * 1000);
  const refused = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true });
  assert.equal(refused.status, 409);
  assert.match(refused.value.error, /current plan/);
  assert.equal(f.writes.length, 0);
});
test("widening refuses a stored record whose integers a read-and-rewrite would silently change", async t => {
  for (const [name, written, applied] of [
    ["integer beyond 2^53", "9007199254740993", false],
    ["very large integer", "12345678901234567890", false],
    ["largest safe integer", "9007199254740991", true]
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, { admin: true, rawCollectionText: stored => JSON.stringify(stored).replace(String(stored.serial), written) });
      await existingCollection(f, existing => { existing.serial = Number(written); });
      const review = await f.call("plan", farBatch());
      assert.equal(review.status, 200, JSON.stringify(review.value));
      const job = await widen(f, review);
      if (applied) {
        assert.equal(job.state, "completed", JSON.stringify(job));
        return assert.equal(f.writes.filter(write => write.method === "PUT").length, 1);
      }
      assert.equal(job.widening.state, "refused");
      assert.equal(job.widening.code, "extent_unavailable");
      assert.match(job.widening.error, /cannot be written back exactly/);
      assert.equal(f.writes.length, 0);
    });
  }
});
test("a widening whose outcome cannot be confirmed stops the batch, appends nothing and never repeats the write", async t => {
  const expiresAfterWrite = () => {
    let written = false;
    return { onRequest: method => { if (method === "PUT") written = true; else if (written) return Response.json({}, { status: 401 }); } };
  };
  for (const [name, options, expected] of [
    ["lost response, change stored", { nonJsonCollectionUpdate: true }, null],
    ["lost response, change not stored", { nonJsonCollectionUpdate: true, dropCollectionUpdate: true }, /could not confirm the new extent/],
    ["accepted but not visible", { dropCollectionUpdate: true }, /not visible yet/],
    ["sign-in expired after the write", expiresAfterWrite(), /may already be wider/]
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, { admin: true, ...options });
      await existingCollection(f);
      const review = await f.call("plan", farBatch());
      const job = await widen(f, review);
      assert.equal(f.writes.filter(write => write.method === "PUT").length, 1);
      if (!expected) {
        assert.equal(job.state, "completed", JSON.stringify(job));
        assert.equal(job.widening.state, "applied");
        return assert.equal(itemPosts(f).length, 1);
      }
      assert.equal(job.state, "failed", JSON.stringify(job));
      assert.match(job.error, expected);
      assert.equal(job.widening.state, "unconfirmed", "The page needs this to say the collection may have been widened");
      assert.equal(itemPosts(f).length, 0, "Nothing is appended after an unconfirmed widening");
    });
  }
});
const savedReceipt = async (f, id) => JSON.parse(await readFile(join(f.directory, `${id}.json`), "utf8"));
async function createdCollection(f) {
  const create = await f.plan(1);
  await f.call("publish", { planId: create.id, confirm: true });
  assert.equal((await f.wait(create.id)).state, "completed");
  return create;
}
test("a receipt that is checked while its collection is widened keeps the widening's lineage and stays verifiable", async t => {
  let overlap;
  const f = await fixture(t, { onRequest: (method, path) => overlap?.(method, path) });
  const create = await createdCollection(f);
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  overlap = async (method, path) => {
    if (method !== "GET" || path !== "/stac/collections/reviewed-imagery") return;
    overlap = undefined;
    const widened = await widen(f, review);
    assert.equal(widened.state, "completed", JSON.stringify(widened));
  };
  await f.call(`reconcile?id=${create.id}`, {});
  assert.equal(overlap, undefined, "The widening ran while the check was in progress");
  assert.equal((await savedReceipt(f, create.id)).definitionChanges?.length, 1, "The check must not erase the lineage");
  const checked = await f.call(`reconcile?id=${create.id}`, {});
  assert.equal(checked.value.state, "completed");
  assert.equal(checked.value.collectionVerified, true);
});
test("a widening Geoportal refuses leaves no lineage, while one it may have applied keeps the lineage", async t => {
  for (const [name, options, lineage] of [
    ["refused", { denyCollectionUpdate: true }, 0],
    ["sign-in expired", { denyCollectionUpdate: 401 }, 0],
    ["lost response, change not stored", { nonJsonCollectionUpdate: true, dropCollectionUpdate: true }, 1]
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, options);
      const create = await createdCollection(f);
      const review = await f.call("plan", farBatch());
      assert.equal(review.status, 200, JSON.stringify(review.value));
      const job = await widen(f, review);
      assert.notEqual(job.state, "completed", JSON.stringify(job));
      for (const [label, id] of [["creation receipt", create.id], ["this import's receipt", job.id]]) {
        const receipt = await savedReceipt(f, id);
        assert.equal(receipt.definitionChanges?.length ?? 0, lineage, label);
        if (!lineage) assert.equal("definitionChanges" in receipt, false, label);
      }
    });
  }
});
test("a refused widening keeps the lineage of an earlier attempt that may have been applied", async t => {
  const options = { nonJsonCollectionUpdate: true, dropCollectionUpdate: true };
  const f = await fixture(t, options);
  const create = await createdCollection(f);
  const first = await f.call("plan", farBatch());
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.equal((await widen(f, first)).widening.state, "unconfirmed");
  assert.equal((await savedReceipt(f, create.id)).definitionChanges?.length, 1);
  Object.assign(options, { nonJsonCollectionUpdate: false, dropCollectionUpdate: false, denyCollectionUpdate: true });
  const second = await f.call("plan", farBatch());
  assert.equal(second.status, 200, JSON.stringify(second.value));
  assert.equal((await widen(f, second)).widening.state, "refused");
  assert.equal((await savedReceipt(f, create.id)).definitionChanges?.length, 1, "The first write may have been stored");
});
test("while a collection is being widened its receipt says so, and no import, review or second widening can start", async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  // Released after a delay too, so a regression fails the assertions instead of hanging the run.
  const paused = new Promise(resolve => { release = resolve; setTimeout(resolve, 5000).unref(); });
  const f = await fixture(t, { admin: true, beforeCollectionUpdate: async () => { entered(); await paused; } });
  await existingCollection(f);
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  const publish = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true });
  assert.equal(publish.status, 202, JSON.stringify(publish.value));
  await started;
  try {
    const receipt = await savedReceipt(f, review.value.id);
    assert.equal(receipt.state, "running");
    assert.equal(receipt.widening.state, "unconfirmed", "A crash now must leave the receipt saying the collection may be wider");
    const again = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true });
    assert.equal(again.status, 200, JSON.stringify(again.value));
    assert.equal(again.value.state, "running");
    const second = await f.call("plan", farBatch(farItem({ id: "far-second" })));
    assert.equal(second.status, 409, JSON.stringify(second.value));
    assert.match(second.value.error, /already running/);
  } finally { release(); }
  const job = await f.wait(review.value.id);
  assert.equal(job.state, "completed", JSON.stringify(job));
  assert.deepEqual(f.writes.map(write => [write.method ?? "POST", write.path]),
    [["PUT", "/stac/collections"], ["POST", "/stac/collections/reviewed-imagery/items"]]);
});
test("a receipt left running by a crash during a widening says the collection may be wider", async t => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { admin: true, beforeCollectionUpdate: async () => { entered(); await new Promise(() => {}); } });
  await existingCollection(f);
  const review = await f.call("plan", farBatch());
  assert.equal((await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true })).status, 202);
  await started;
  f.restart();
  await f.login();
  const job = (await f.call(`job?id=${review.value.id}`)).value;
  assert.equal(job.state, "interrupted");
  assert.equal(job.widening.state, "unconfirmed");
  assert.equal(itemPosts(f).length, 0);
});
test("only extent exceptions can be widened; rights mismatches and unusable item times stay skipped", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const odd = farItem({ id: "odd-time", bbox: [4, 52, 5, 53] });
  odd.properties.start_datetime = "2024-01-01";
  const review = await f.call("plan", farBatch(odd));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.exceptions.map(({ id, kind, widenable }) => [id, kind, widenable]), [["odd-time", "extent", false]]);
  assert.equal(review.value.widening, undefined);
  const refused = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true });
  assert.equal(refused.status, 409);
  assert.match(refused.value.error, /Only an append review that offered a wider extent can widen/);
  f.collections.get("reviewed-imagery").license = "CC-BY-4.0";
  const rights = await f.call("plan", farBatch());
  assert.equal(rights.value.exceptions.length, 1);
  assert.equal(rights.value.exceptions[0].kind, undefined);
  assert.equal(rights.value.widening, undefined);
  assert.equal((await f.call("publish", { planId: rights.value.id, confirm: true, widenCollection: true })).status, 409);
  assert.equal(f.writes.length, 0);
});
test("no widening is offered for an item that would still be skipped for its ID", async t => {
  const f = await fixture(t, { admin: true, unknownItem: "far-unknown" });
  await existingCollection(f);
  f.items.set("far-foreign", { id: "far-foreign", type: "Feature", collection: "another", sys_owner_s: "fixture-user" });
  const review = await f.call("plan", farBatch(farItem({ id: "far-foreign" }), farItem({ id: "far-unknown" })));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.exceptions.map(({ id, kind, widenable }) => [id, kind, widenable]),
    [["far-foreign", undefined, undefined], ["far-unknown", undefined, undefined]]);
  assert.match(review.value.exceptions[0].error, /not your item/);
  assert.match(review.value.exceptions[1].error, /did not confirm/);
  assert.equal(review.value.widening, undefined);
  const refused = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true });
  assert.equal(refused.status, 409);
  assert.match(refused.value.error, /Only an append review that offered a wider extent/);
  assert.equal(f.writes.length, 0);
});
test("a widening covers only the items that are published once it is made", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  f.items.set("far-foreign", { id: "far-foreign", type: "Feature", collection: "another", sys_owner_s: "fixture-user" });
  const clean = farItem({ id: "far-clean", bbox: [20, 60, 21, 61], datetime: "2025-05-05T00:00:00Z" });
  const review = await f.call("plan", farBatch(farItem({ id: "far-foreign" }), clean));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.widening, { itemIds: ["far-clean"],
    from: { bbox: [4, 52, 5, 53], interval: ["2024-06-08T10:46:31.000Z", "2024-06-08T10:46:31.000Z"] },
    to: { bbox: [4, 52, 21, 61], interval: ["2024-06-08T10:46:31.000Z", "2025-05-05T00:00:00Z"] } });
  const job = await widen(f, review);
  assert.equal(job.state, "partial", JSON.stringify(job));
  assert.deepEqual(job.widening.itemIds, ["far-clean"]);
  assert.deepEqual(job.items.map(item => [item.id, item.created, !!item.error]), [["far-foreign", false, true], ["far-clean", true, false]]);
  assert.deepEqual(f.collections.get("reviewed-imagery").extent.spatial.bbox, [[4, 52, 21, 61]]);
});
test("an item whose source thumbnail could not be written is neither published nor counted in the widening", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const kept = farItem({ id: "far-kept", bbox: [20, 60, 21, 61], datetime: "2025-05-05T00:00:00Z" });
  const review = await f.call("plan", farBatch(farItem({ id: "far-lost" }), kept));
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.widening.itemIds, ["far-lost", "far-kept"]);
  const everything = await f.call("publish", { planId: review.value.id, confirm: true, widenCollection: true, failedThumbnailIds: ["far-lost", "far-kept"] });
  assert.equal(everything.status, 409, "Nothing left to widen for");
  assert.equal(f.writes.length, 0);
  const job = await widen(f, review, { failedThumbnailIds: ["far-lost"] });
  assert.equal(job.state, "partial", JSON.stringify(job));
  assert.deepEqual(job.widening, { state: "applied", itemIds: ["far-kept"],
    from: { bbox: [4, 52, 5, 53], interval: ["2024-06-08T10:46:31.000Z", "2024-06-08T10:46:31.000Z"] },
    to: { bbox: [4, 52, 21, 61], interval: ["2024-06-08T10:46:31.000Z", "2025-05-05T00:00:00Z"] } });
  assert.deepEqual(job.items.map(item => [item.id, item.created, !!item.error]), [["far-lost", false, true], ["far-kept", true, false]]);
  assert.match(job.items[0].error, /Source thumbnail write was not confirmed/);
  assert.deepEqual(f.collections.get("reviewed-imagery").extent.spatial.bbox, [[4, 52, 21, 61]]);
  assert.deepEqual(f.collections.get("reviewed-imagery").extent.temporal.interval, [["2024-06-08T10:46:31.000Z", "2025-05-05T00:00:00Z"]]);
});
test("an out-of-extent item that replaces the account's own item needs both the overwrite and the widening", async t => {
  const f = await fixture(t, { admin: true });
  await existingCollection(f);
  const prepared = preparePublication(farBatch(), config.target, "fixture-user").items[0];
  f.items.set("far-scene", { ...prepared, sys_owner_s: "fixture-user", sys_access_s: "private",
    sys_access_groups_s: ["private-group"], sys_approval_status_s: "pending" });
  const review = await f.call("plan", farBatch());
  assert.equal(review.status, 200, JSON.stringify(review.value));
  assert.deepEqual(review.value.exceptions.map(({ id, kind, widenable, canOverwrite }) => [id, kind, widenable, canOverwrite]),
    [["far-scene", "extent", true, true]]);
  assert.deepEqual(review.value.widening.itemIds, ["far-scene"]);
  const choose = choices => f.call("publish", { planId: review.value.id, confirm: true, ...choices });
  assert.equal((await choose({ widenCollection: true })).status, 409, "Widening alone leaves nothing to publish");
  assert.equal((await choose({ overwriteIds: ["far-scene"] })).status, 409, "The overwrite needs the wider extent");
  assert.equal(f.writes.length, 0);
  const job = await widen(f, review, { overwriteIds: ["far-scene"] });
  assert.equal(job.state, "completed", JSON.stringify(job));
  assert.equal(job.widening.state, "applied");
  assert.equal(job.items[0].updated, true);
  assert.deepEqual(f.writes.map(write => [write.method ?? "POST", write.path]),
    [["PUT", "/stac/collections"], ["PUT", "/rest/metadata/item/far-scene"]]);
});
test("a new batch cannot be widened into an existing collection by a review that is not an append", async t => {
  const f = await fixture(t, { admin: true });
  const review = await f.plan(1);
  assert.equal(review.mode, "create");
  const refused = await f.call("publish", { planId: review.id, confirm: true, widenCollection: true });
  assert.equal(refused.status, 409);
  assert.match(refused.value.error, /Only an append review that offered a wider extent/);
  assert.equal(f.writes.length, 0);
});
test("uncertain item writes into an existing empty collection reconcile without recreating or retrying", async t => {
  const f = await fixture(t, { timeoutAfterWrite: true });
  const payload = preparePublication(batch(1), config.target);
  f.collections.set(payload.collection.id, payload.collection);
  const plan = await f.plan(1);
  await f.call("publish", { planId: plan.id, confirm: true });
  const partial = await f.wait(plan.id);
  assert.equal(partial.state, "partial");
  assert.equal(partial.collectionSubmitted, false);
  assert.equal(partial.items[0].submitted, true);
  assert.equal((await f.call(`reconcile?id=${plan.id}`, {})).value.state, "completed");
  assert.equal(f.writes.length, 1);
});
test("the reported satellite-poc / rumicucho definition receives its missing item, not another collection", async t => {
  const f = await fixture(t);
  const href = "https://studio.example.test/aerial-test-v1/01-rumicucho-ecuador/rumicucho.tif";
  const bbox = [-78.4326308, 0.0105447, -78.4288206, 0.0161391];
  const existing = {
    type: "Collection", stac_version: "1.1.0", id: "satellite-poc", title: "satellite-poc",
    description: "Imagery metadata for 1 item: rumicucho. Draft collection. Licensing and provider information have not been supplied; no usage rights are granted.",
    license: "other", providers: [],
    assets: { rumicucho: { href, title: "rumicucho", datetime: "2024-06-19T10:23:21Z",
      type: "image/tiff; application=geotiff", roles: ["data"] } },
    extent: { spatial: { bbox: [bbox] }, temporal: { interval: [["2024-06-19T10:23:21.000Z", "2024-06-19T10:23:21.000Z"]] } },
    links: [{ rel: "items", href: config.target + "/stac/collections/satellite-poc/items" }]
  };
  const item = buildItem({ ...manualDraft(), id: "rumicucho", title: "rumicucho",
    datetime: "2024-06-19T10:23:21Z", bbox, href }, "satellite-poc", config.target + "/stac");
  f.collections.set(existing.id, structuredClone(existing));
  await f.login();
  const planned = await f.call("plan", { collectionId: existing.id, items: [item] });
  assert.equal(planned.status, 200);
  assert.equal(planned.value.mode, "complete-empty");
  await f.call("publish", { planId: planned.value.id, confirm: true });
  const job = await f.wait(planned.value.id);
  assert.equal(job.state, "completed");
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].path, "/stac/collections/satellite-poc/items");
  assert.equal(job.items[0].id, "rumicucho");
  assert.equal(job.items[0].searchable, true);
  assert.deepEqual(f.collections.get(existing.id), existing);
});

test("in-app automatic sources take a Basic publisher login only through the server-side grant", async t => {
  const created = [];
  const automation = { status: () => [], async create(input, context) {
    await context.checkCollection(input.collection.id);
    created.push({ input, context, stored: await context.grant(input.publisher) }); return []; } };
  const f = await fixture(t, { automation, studioAccount: "org:studio-user" });
  await f.login();
  const base = { action: "create", confirm: true, collection: { id: "auto-new" } };
  let result = await f.call("automation", { ...base, publisher: { username: "pub", password: "" } });
  assert.equal(result.status, 400); assert.match(result.value.error, /username and password/);
  result = await f.call("automation", { ...base, publisher: { username: "pub", password: "synthetic-secret" } });
  assert.equal(result.status, 200, JSON.stringify(result.value));
  assert.equal(created[0].stored.method, "basic"); assert.equal(created[0].stored.username, "pub");
  assert.equal(created[0].context.sourceUser, "studio-user"); assert.equal(created[0].context.user, "fixture-user");
  assert.doesNotMatch(JSON.stringify(result.value), /synthetic-secret/);
});

const studioAccount = "fixture-org:fixture-user";
async function trackedJobs(t) {
  const jobs = await createJobs({ sweepMs: 0, log: () => {} });
  t.after(() => jobs.close());
  return jobs;
}
// A receipt reads finished a moment before its background job does, so tests wait for the job itself.
async function finishedJob(jobs, account = studioAccount) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const [job] = jobs.list(account);
    if (job && job.state !== "running") return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("The background job never finished.");
}
const logOf = (jobs, id) => jobs.poll(studioAccount, { [id]: 0 }).jobs.find(job => job.id === id).events.map(event => [event.level, event.message]);

test("a publish shows in the background job list with progress, milestones, its receipt and a completed outcome", async t => {
  const jobs = await trackedJobs(t);
  const f = await fixture(t, { jobs, studioAccount });
  const plan = await f.plan(8);
  assert.deepEqual(jobs.list(studioAccount), [], "Review alone starts no job");
  assert.equal((await f.call("publish", { planId: plan.id, confirm: true })).status, 202);
  assert.equal((await f.wait(plan.id)).state, "completed");
  const job = await finishedJob(jobs);
  assert.equal(jobs.list(studioAccount).length, 1);
  assert.deepEqual([job.kind, job.state, job.title, job.cancellable], ["publish", "completed", "Publish 8 items to reviewed-imagery", false]);
  assert.deepEqual(job.link, { receipt: plan.id });
  assert.deepEqual(job.progress, { done: 8, total: 8, unit: "items" });
  assert.equal(job.outcome, 'Published 8 items to "reviewed-imagery" and confirmed them in the catalog.');
  assert.deepEqual(logOf(jobs, job.id), [
    ["info", 'Created the collection "reviewed-imagery".'],
    ["info", "Processed 2 of 8 items."], ["info", "Processed 4 of 8 items."], ["info", "Processed 6 of 8 items."], ["info", "Processed 8 of 8 items."],
    ["info", "Checking that every item is in the catalog."],
    ["success", job.outcome]
  ]);
  assert.deepEqual(jobs.list("fixture-org:someone-else"), [], "Another account sees nothing");
  assert.doesNotMatch(JSON.stringify(jobs.poll(studioAccount)), /fixture-password|Basic |Authorization/);
});

test("a publish with item exceptions ends as needing attention and counts them as it goes", async t => {
  const jobs = await trackedJobs(t);
  const f = await fixture(t, { jobs, studioAccount, failSecond: true, missingHttp: true });
  await f.login();
  const plan = await f.call("plan", { ...batch(3), individual: true, collectionAction: "detect" });
  await f.call("publish", { planId: plan.value.id, confirm: true });
  const receipt = await f.wait(plan.value.id);
  assert.equal(receipt.state, "partial");
  const job = await finishedJob(jobs);
  assert.equal(job.state, "attention");
  assert.deepEqual(job.progress, { done: 3, total: 3, unit: "items", note: "1 item needs attention" });
  assert.equal(job.outcome, receipt.error);
  assert.deepEqual(logOf(jobs, job.id), [
    ["info", 'Created the collection "reviewed-imagery".'],
    ["info", "Processed 1 of 3 items."],
    ["warning", "Processed 2 of 3 items. 1 item needs attention."],
    ["warning", "Processed 3 of 3 items. 1 item needs attention."],
    ["info", "Checking that every item is in the catalog."],
    ["warning", receipt.error]
  ]);
});

test("a publish that stops before writing anything ends as failed with the receipt's own message", async t => {
  const jobs = await trackedJobs(t);
  const f = await fixture(t, { jobs, studioAccount });
  const plan = await f.plan();
  f.collections.set("reviewed-imagery", { id: "reviewed-imagery" });
  await f.call("publish", { planId: plan.id, confirm: true });
  const receipt = await f.wait(plan.id);
  assert.equal(receipt.state, "failed");
  const job = await finishedJob(jobs);
  assert.equal(job.state, "failed");
  assert.equal(job.outcome, receipt.error);
  assert.deepEqual(job.progress, { done: 0, total: 2, unit: "items" });
  assert.deepEqual(logOf(jobs, job.id), [["error", receipt.error]]);
});

test("the log says whether the collection's extent was widened or the items outside it were left out", async t => {
  const applied = await trackedJobs(t);
  const wide = await fixture(t, { admin: true, jobs: applied, studioAccount });
  await existingCollection(wide);
  assert.equal((await widen(wide, await wide.call("plan", farBatch()))).state, "completed");
  assert.deepEqual(logOf(applied, (await finishedJob(applied)).id).slice(0, 2), [
    ["info", "Widened the collection's extent to fit the items you approved."],
    ["info", 'Adding to the existing collection "reviewed-imagery".']
  ]);
  const refusedJobs = await trackedJobs(t);
  const narrow = await fixture(t, { admin: true, jobs: refusedJobs, studioAccount, denyCollectionUpdate: true });
  await existingCollection(narrow);
  assert.equal((await widen(narrow, await narrow.call("plan", farBatch()))).state, "partial");
  const refused = await finishedJob(refusedJobs);
  assert.equal(refused.state, "attention");
  assert.deepEqual(logOf(refusedJobs, refused.id)[0],
    ["warning", "The collection's extent could not be widened, so the items outside it were not published."]);
});

test("a publish starts no background job without a job manager or a signed-in Studio account", async t => {
  const jobs = await trackedJobs(t), begun = [];
  const spy = { ...jobs, begin: spec => { begun.push(spec); return jobs.begin(spec); } };
  const anonymous = await fixture(t, { jobs: spy });
  const first = await anonymous.plan(2);
  await anonymous.call("publish", { planId: first.id, confirm: true });
  assert.equal((await anonymous.wait(first.id)).state, "completed");
  const unmanaged = await fixture(t, { studioAccount });
  const second = await unmanaged.plan(2);
  await unmanaged.call("publish", { planId: second.id, confirm: true });
  assert.equal((await unmanaged.wait(second.id)).state, "completed");
  assert.deepEqual(begun, []);
  assert.deepEqual(jobs.list(studioAccount), []);
});

test("a background job list that fails never fails an import or keeps its IDs locked", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const jobs = await trackedJobs(t);
  const cannotStart = { ...jobs, begin: () => { throw new Error("job list unavailable"); } };
  const cannotFinish = { ...jobs, begin: spec => ({ ...jobs.begin(spec), finish: async () => { throw new Error("job write failed"); } }) };
  for (const broken of [cannotStart, cannotFinish]) {
    const f = await fixture(t, { jobs: broken, studioAccount, waitAttempts: 300 });
    const first = await f.plan(2);
    assert.equal((await f.call("publish", { planId: first.id, confirm: true })).status, 202);
    assert.equal((await f.wait(first.id)).state, "completed");
    const next = (await f.call("plan", { collectionId: "second-imagery", items: [farItem({ id: "other-scene" })] })).value;
    assert.equal((await f.call("publish", { planId: next.id, confirm: true })).status, 202, "the account's next import is not blocked");
    assert.equal((await f.wait(next.id)).state, "completed");
  }
  assert.deepEqual([...new Set(logged.mock.calls.map(call => call.arguments[0]))], [
    "The background job list could not start tracking this import.",
    "The background job list could not record this import's outcome."
  ]);
});

test("a large import gets a time budget that grows with its size instead of a flat ten minutes", async t => {
  let tick;
  const f = await fixture(t, { vault: createVault({ master: randomBytes(32), engine: createMemoryEngine() }),
    onRequest: (method, path) => { if (method === "POST" && path.endsWith("/items")) tick(4000); } });
  tick = f.advance;
  const plan = await f.plan(185);
  await f.call("publish", { planId: plan.id, confirm: true });
  const job = await f.wait(plan.id);
  assert.equal(job.state, "completed", job.error);
  assert.equal(job.items.filter(item => item.verified).length, 185);
});

test("an import still stops when the Geoportal sign-in runs out, and the message names no fixed budget", async t => {
  let tick;
  const f = await fixture(t, { onRequest: (method, path) => { if (method === "POST" && path.endsWith("/items")) tick(4 * 60000); } });
  tick = f.advance;
  await f.login();
  f.advance(22 * 60000);
  const plan = (await f.call("plan", batch(3))).value;
  await f.call("publish", { planId: plan.id, confirm: true });
  // The clock ends past the sign-in's life, so the status endpoint would refuse; the saved receipt is read instead.
  let receipt;
  for (let attempt = 0; attempt < 500 && receipt?.state !== "partial"; attempt++) {
    receipt = JSON.parse(await readFile(join(f.directory, `${plan.id}.json`), "utf8"));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(receipt.state, "partial");
  assert.deepEqual(receipt.items.map(item => item.submitted), [true, true, false]);
  assert.match(receipt.error, /expired/);
  assert.doesNotMatch(receipt.error, /10-minute/);
});

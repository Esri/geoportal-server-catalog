import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createStudioIdentity } from "../server/studio-identity.mjs";
import { createWorkspaceDrafts } from "../server/workspace-drafts.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { importItems, manualDraft } from "../src/domain.ts";

const origin = "https://studio.example.test", portal = "https://arcgis.example.test/portal";
const publishers = { id: "e".repeat(32), title: "Publishers" };
async function fixture(t, { sealed = true } = {}) {
  const dir = await mkdtemp(resolve(".validation-workspace-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engine = createMemoryEngine();
  return { dir, engine, vault: sealed ? createVault({ master: randomBytes(32), engine }) : undefined };
}
async function instance(t, settings, orgId = "org1") {
  const file = join(settings.dir, `${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ version: 1, id: randomUUID(), portalUrl: portal, clientId: "fixture-client",
    ownerUsername: "operator", organizationId: orgId, publishers: { group: publishers } }));
  let username = "";
  const identity = createStudioIdentity({ file, publicOrigin: origin }, { fetch: async url => {
    if (url === portal + "/sharing/rest/oauth2/token") return Response.json({ access_token: "fixture-only", expires_in: 3600 });
    assert.equal(url, portal + "/sharing/rest/community/self");
    return Response.json({ username, orgId, groups: [publishers] });
  } });
  const handle = createWorkspaceDrafts({ identity, vault: settings.vault });
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    return url.pathname.startsWith("/api/studio/") ? identity.handle(req, res, url) : handle(req, res, url);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { identity.close(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function login(name) {
    username = name;
    const jar = new Map();
    const cookie = () => [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
    async function oauth(action, body) {
      const response = await fetch(`${base}/api/studio/oauth-${action}`, {
        method: body === undefined ? "GET" : "POST", redirect: "manual", body: JSON.stringify(body),
        headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie() }
      });
      for (const header of response.headers.getSetCookie()) {
        const [key, value] = header.split(";")[0].split("=");
        jar.set(key, value);
      }
      if (body === undefined) { assert.equal(response.status, 303); return; }
      assert.equal(response.status, 200);
      return response.json();
    }
    const flow = await oauth("start", {});
    await oauth("callback?state=" + new URL(flow.authorizeUrl).searchParams.get("state") + "&code=fixture-code");
    const session = await oauth("status", { requestId: flow.requestId });
    assert.equal(session.username, name);
    return { Cookie: cookie(), "X-Studio-CSRF": session.csrf };
  }
  const call = (headers = {}, body, query = "") => fetch(`${base}/api/workspace/draft${query}`, {
    method: body === undefined ? "GET" : "PUT", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  return { login, call };
}
function workspace() {
  const [scene] = importItems({ type: "Feature", stac_version: "1.1.0", id: "scene",
    geometry: { type: "Point", coordinates: [12, 45] }, bbox: [12, 45, 12, 45],
    properties: { datetime: "2026-03-01T10:00:00Z", "vendor:quality": "clear" },
    assets: { red: { href: "https://data.example/red.tif", roles: ["data"] }, qa: { href: "https://data.example/qa.tif" } },
    links: [] }, "scene.json");
  return { version: 1, sources: [], drafts: [scene, { ...manualDraft(), id: "incomplete", title: "Ångström 測定",
    descriptive: { keywords: ["reviewed", "imagery"] }, boundsInput: ["12", "", "", ""] }],
    collection: "coastal", catalog: "" };
}

test("without encrypted storage the endpoint says so and writes nothing", async t => {
  const settings = await fixture(t, { sealed: false });
  const api = await instance(t, settings);
  const user = await api.login("member");
  assert.equal((await api.call()).status, 401);
  const before = await readdir(settings.dir);
  for (const response of [await api.call(user), await api.call(user, { workspace: workspace() })]) {
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /not enabled/);
  }
  assert.deepEqual(await readdir(settings.dir), before);
});

test("account saves require Studio origin, CSRF, a bounded secret-free workspace and no account selector", async t => {
  const settings = await fixture(t);
  const api = await instance(t, settings), user = await api.login("member"), data = { workspace: workspace() };
  assert.equal((await api.call({ ...user, Origin: "https://elsewhere.test" }, data)).status, 403);
  assert.equal((await api.call({ ...user, "X-Studio-CSRF": "wrong" }, data)).status, 403);
  assert.equal((await api.call(user, { ...data, username: "operator" })).status, 400);
  assert.equal((await api.call(user, undefined, "?account=operator")).status, 400);
  const rejected = [
    { ...data.workspace, credentials: { password: "synthetic" } },
    { ...data.workspace, drafts: [{ ...data.workspace.drafts[0], warnings: ["URL: https://a.example/asset?t%6fken=synthetic"] }] },
    { ...data.workspace, drafts: [{ ...data.workspace.drafts[0], original: { type: "Feature", stac_version: "1.1.0", id: "scene",
      geometry: null, properties: { "vendor:client_secret": "synthetic" }, assets: {} } }] }
  ];
  for (const value of rejected) {
    const result = await api.call(user, { workspace: value });
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /Remove credentials/);
  }
  assert.equal((await api.call(user, { workspace: "m".repeat(8 * 1024 * 1024) })).status, 413);
  assert.deepEqual(await settings.vault.list("workspace_drafts"), []);
});

test("drafts survive a restart, isolate accounts and organizations, and replace only the caller's row", async t => {
  const settings = await fixture(t);
  const api = await instance(t, settings);
  const alice = await api.login("alice"), bob = await api.login("bob");
  const first = workspace(), second = { ...workspace(), collection: "second" };
  const saved = await api.call(alice, { workspace: first });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.deepEqual(await saved.json(), { saved: true });
  assert.equal((await api.call(bob)).status, 404);
  assert.equal((await api.call(bob, { workspace: second })).status, 200);
  const restarted = await instance(t, settings), owner = await restarted.login("alice");
  assert.deepEqual(await (await restarted.call(owner)).json(), { workspace: first });
  const anotherOrg = await instance(t, settings, "org2");
  assert.equal((await anotherOrg.call(await anotherOrg.login("alice"))).status, 404);
  assert.equal((await restarted.call(owner, { workspace: { ...first, collection: "changed" } })).status, 200);
  assert.equal((await restarted.call(owner, { workspace: { ...first, password: "synthetic" } })).status, 400);
  assert.deepEqual(await (await api.call(alice)).json(), { workspace: { ...first, collection: "changed" } });
  assert.deepEqual(await (await api.call(bob)).json(), { workspace: second });
  assert.equal((await settings.vault.list("workspace_drafts")).length, 2);
});

test("a saved draft is sealed at rest under a key that does not name the account", async t => {
  const settings = await fixture(t);
  const api = await instance(t, settings), user = await api.login("alice-the-publisher"), saved = workspace();
  assert.equal((await api.call(user, { workspace: saved })).status, 200);
  const [key, ...others] = await settings.vault.list("workspace_drafts");
  assert.deepEqual(others, []);
  assert.match(key, /^[a-f0-9]{64}$/);
  const stored = await settings.engine.get("workspace_drafts", key);
  assert.match(stored, /^v1\./);
  for (const word of ["coastal", "Ångström", "alice-the-publisher", "data.example", portal])
    assert.equal(stored.includes(word) || key.includes(word), false, word);
  assert.deepEqual(await settings.vault.get("workspace_drafts", key), saved);
});

test("a damaged row is reported as unavailable, not as a missing draft, and the next save replaces it", async t => {
  const settings = await fixture(t);
  const api = await instance(t, settings), user = await api.login("alice");
  assert.equal((await api.call(user, { workspace: workspace() })).status, 200);
  const [key] = await settings.vault.list("workspace_drafts");
  const bytes = Buffer.from((await settings.engine.get("workspace_drafts", key)).slice(3), "base64url");
  bytes[20] ^= 1;
  await settings.engine.put("workspace_drafts", key, "v1." + bytes.toString("base64url"));
  const damaged = await api.call(user);
  assert.equal(damaged.status, 503);
  const text = await damaged.text();
  assert.match(text, /could not be read/);
  assert.equal(text.includes("Vault entry") || text.includes(key), false);
  const replacement = { ...workspace(), collection: "replacement" };
  assert.equal((await api.call(user, { workspace: replacement })).status, 200);
  assert.deepEqual(await (await api.call(user)).json(), { workspace: replacement });
});

test("storage failures never leak their details to the browser", async t => {
  const engine = createMemoryEngine();
  const flaky = { ...engine, async get() { throw new Error("disk failure at /state/h2/vault.mv.db"); } };
  const settings = { ...(await fixture(t)), vault: createVault({ master: randomBytes(32), engine: flaky }) };
  const api = await instance(t, settings), user = await api.login("alice");
  const response = await api.call(user);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Account draft storage is unavailable." });
});

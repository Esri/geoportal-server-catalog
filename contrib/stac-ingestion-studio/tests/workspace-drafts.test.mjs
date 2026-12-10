import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createStudioIdentity } from "../server/studio-identity.mjs";
import { createWorkspaceDrafts } from "../server/workspace-drafts.mjs";
import { importItems, manualDraft } from "../src/domain.ts";

const origin = "https://studio.example.test", portal = "https://arcgis.example.test/portal";
async function fixture(t) {
  const dir = await mkdtemp(resolve(".validation-workspace-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const publicDirectory = join(dir, "public");
  await mkdir(publicDirectory);
  return { dir, publicDirectory, env: {} };
}
async function instance(t, settings, orgId = "org1") {
  const file = join(settings.dir, `${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ version: 1, id: randomUUID(), portalUrl: portal, clientId: "fixture-client",
    ownerUsername: "operator", organizationId: orgId }));
  let username = "";
  const identity = createStudioIdentity({ file, publicOrigin: origin }, { fetch: async url => {
    if (url === portal + "/sharing/rest/oauth2/token") return Response.json({ access_token: "fixture-only", expires_in: 3600 });
    assert.equal(url, portal + "/sharing/rest/community/self");
    return Response.json({ username, orgId });
  } });
  const handle = createWorkspaceDrafts({ ...settings, identity });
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

test("disabled or invalid H2 configuration fails visibly, without touching other storage", async t => {
  const fixtureConfig = await fixture(t);
  const api = await instance(t, fixtureConfig);
  const user = await api.login("member");
  assert.equal((await api.call()).status, 401);
  const disabled = await api.call(user);
  assert.equal(disabled.status, 503);
  assert.match((await disabled.json()).error, /not enabled/);
  const before = await readdir(fixtureConfig.dir);
  Object.assign(fixtureConfig.env, { STUDIO_H2_DIRECTORY: join(fixtureConfig.dir, "store") });
  assert.equal((await api.call(user, { workspace: workspace() })).status, 503);
  fixtureConfig.env.STUDIO_H2_JAR = join(fixtureConfig.dir, "missing.jar");
  assert.equal((await api.call(user)).status, 503);
  assert.deepEqual(await readdir(fixtureConfig.dir), before);
  fixtureConfig.env.STUDIO_H2_JAR = resolve("package.json");
  await symlink(fixtureConfig.publicDirectory, join(fixtureConfig.dir, "linked-public"));
  fixtureConfig.env.STUDIO_H2_DIRECTORY = join(fixtureConfig.dir, "linked-public", "store");
  assert.equal((await api.call(user)).status, 503);
  assert.deepEqual(await readdir(fixtureConfig.publicDirectory), []);
});

test("account saves require Studio origin, CSRF, a bounded secret-free workspace and no account selector", async t => {
  const settings = await fixture(t);
  Object.assign(settings.env, { STUDIO_H2_DIRECTORY: join(settings.dir, "store"), STUDIO_H2_JAR: resolve("package.json") });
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
  assert.equal((await readdir(settings.dir)).includes("store"), false);
});

test("real file-backed H2 roundtrips across processes, isolates accounts and organizations, and replaces only the caller's row",
  { skip: !process.env.STUDIO_TEST_H2_JAR && "Set STUDIO_TEST_H2_JAR to an installed H2 jar for the real JDBC integration test." },
  async t => {
    const settings = await fixture(t), directory = join(settings.dir, "database");
    Object.assign(settings.env, { STUDIO_H2_DIRECTORY: directory, STUDIO_H2_JAR: resolve(process.env.STUDIO_TEST_H2_JAR),
      JAVA_HOME: process.env.JAVA_HOME });
    const api = await instance(t, settings);
    const alice = await api.login("alice"), bob = await api.login("bob");
    const first = workspace(), second = { ...workspace(), collection: "second" };
    const saved = await api.call(alice, { workspace: first });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual(await saved.json(), { saved: true });
    const db = join(directory, "workspace.mv.db");
    assert.ok((await stat(db)).size > 0);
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
    const java = settings.env.JAVA_HOME ? join(settings.env.JAVA_HOME, "bin", "java") : "java";
    const { stdout } = await promisify(execFile)(java, ["-XX:-UsePerfData", `-Djava.io.tmpdir=${directory}`,
      "-cp", settings.env.STUDIO_H2_JAR, "org.h2.tools.Shell",
      "-url", `jdbc:h2:file:${join(directory, "workspace")};IFEXISTS=TRUE;ACCESS_MODE_DATA=r`, "-user", "", "-password", "",
      "-sql", "SELECT H2VERSION(), COUNT(*) FROM workspace_v1"]);
    assert.match(stdout, /\b2\.\d+\.\d+\s+\|\s+2\b/);
  });

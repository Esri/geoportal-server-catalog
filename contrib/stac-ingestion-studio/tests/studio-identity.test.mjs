import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, rm, stat, mkdir, symlink, readdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { approveIdentityRequest, createStudioIdentity, initializeIdentitySetup, migrateIdentityConfiguration, reopenIdentitySetup, listIdentityRequests } from "../server/studio-identity.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";

const origin = "https://studio.example.test", portal = "https://organization.example.test/portal";
const setup = { portalUrl: portal, clientId: "studio-client", ownerUsername: "owner", confirm: true };
const verifiedSetup = { portalUrl: portal, clientId: "studio-client", confirm: true };
const publisherGroup = "e".repeat(32), publisherEntry = { id: publisherGroup, title: "Imagery publishers" };
// Studio admits its operator, its administrators and the members of one ArcGIS group, so most sign-ins need this group installed first.
async function installPublishers(f, group = publisherEntry) {
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(await readFile(f.file, "utf8")), publishers: { group } }));
}
const publisherProfile = (username, extra = {}) => ({ username, orgId: "organization-1", groups: [publisherEntry], ...extra });
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "studio-identity-test-")), file = join(directory, "identity.json");
  let time = Date.now(), profile = { username: "owner", orgId: "organization-1" }, failIdentity = false;
  const deployment = await initializeIdentitySetup(file, { now: time, vault: options.vault });
  const setupCode = JSON.parse(await readFile(deployment.codeFile, "utf8")).code;
  const calls = [];
  const appPath = options.publicAppUrl ? new URL(options.publicAppUrl).pathname.replace(/\/$/, "") : "";
  const make = () => createStudioIdentity({ file, publicOrigin: origin, publicAppUrl: options.publicAppUrl }, {
    now: () => time, vault: options.vault,
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      assert.equal(init.redirect, "error");
      assert.ok(url.startsWith(portal + "/sharing/rest/"));
      if (url.endsWith("/oauth2/token")) {
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("client_id"), "studio-client");
        assert.equal(fields.get("redirect_uri"), origin + appPath + "/api/studio/oauth-callback");
        assert.ok(fields.get("code_verifier"));
        return Response.json({ access_token: "synthetic-token", expires_in: 1200 });
      }
      assert.ok(url.endsWith("/community/self"));
      assert.equal(init.headers.Authorization, "Bearer synthetic-token");
      return Response.json(failIdentity ? { error: { code: 498 } } : profile);
    }
  });
  let identity = make();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/studio/")) { await identity.handle(req, res, url); return; }
    try {
      const session = await identity.authorize(req, url.pathname === "/owner" ? true : ["/admin", "/viewer"].includes(url.pathname) ? "admin" : false,
        url.pathname === "/viewer" ? "Only administrators can view that." : undefined);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ username: session.username, key: req.studioAccount.key }));
    } catch (error) { res.writeHead(error.status || 500); res.end(JSON.stringify({ error: error.message })); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { identity.close(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookies = new Map();
  async function call(path, data, headers = {}, jar = cookies) {
    const response = await fetch(base + path, { method: data === undefined ? "GET" : "POST", redirect: "manual",
      headers: { Origin: origin, "Content-Type": "application/json", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0], index = pair.indexOf("=");
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    return { status: response.status, headers: response.headers, value: text ? JSON.parse(text) : null };
  }
  async function unlock(jar = cookies) {
    const response = await call("/api/studio/setup-unlock", { code: setupCode }, {}, jar);
    assert.equal(response.status, 200, JSON.stringify(response.value));
    return response;
  }
  async function approve() {
    const id = "11111111-1111-4111-8111-111111111111";
    await mkdir(file + ".requests", { recursive: true });
    await writeFile(join(file + ".requests", id + ".json"), JSON.stringify({ ...setup, version: 1, id, expires: time + 60000 }));
    await approveIdentityRequest(file, id, time);
  }
  async function verifySetup(unlocked, jar = cookies) {
    const headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
    const started = await call("/api/studio/setup-oauth-start", verifiedSetup, headers, jar);
    assert.equal(started.status, 200, JSON.stringify(started.value));
    const flow = started.value, url = new URL(flow.authorizeUrl);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    // A cross-site callback has the Lax OAuth cookie, but not the Strict installer cookie.
    const callbackJar = new Map([...jar].filter(([key]) => key !== "__Host-studio-setup"));
    const callback = await call(`/api/studio/oauth-callback?state=${url.searchParams.get("state")}&code=synthetic-code`,
      undefined, {}, callbackJar);
    assert.equal(callback.status, 303);
    const result = await call("/api/studio/setup-oauth-status", { requestId: flow.requestId }, headers, jar);
    return { ...result, flow };
  }
  async function start(jar = cookies) {
    const result = await call("/api/studio/oauth-start", {}, {}, jar);
    assert.equal(result.status, 200, JSON.stringify(result.value));
    return result.value;
  }
  async function complete(flow, jar = cookies) {
    const url = new URL(flow.authorizeUrl);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const callback = await call(`/api/studio/oauth-callback?state=${url.searchParams.get("state")}&code=synthetic-code`, undefined, {}, jar);
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get("location"), "/api/studio/oauth-return");
    return call("/api/studio/oauth-status", { requestId: flow.requestId }, {}, jar);
  }
  return { call, approve, unlock, verifySetup, start, complete, cookies, calls, file, setupCode, deployment, vault: options.vault,
    get identity() { return identity; }, restart() { identity.close(); identity = make(); },
    advance: ms => { time += ms; }, profile: value => { profile = value; }, failIdentity: (value = true) => { failIdentity = value; } };
}
test("deployment code unlocks browser-bound configuration without approval, secret disclosure or first-visitor ownership", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("/private")).status, 401);
  const initial = await f.call("/api/studio/session");
  assert.equal(initial.value.configured, false);
  assert.equal(initial.value.setupReady, true);
  assert.equal(initial.value.setupUnlocked, false);
  assert.ok(!JSON.stringify(initial.value).includes(f.setupCode));
  assert.ok(!JSON.stringify(f.deployment).includes(f.setupCode));
  assert.equal((await stat(f.deployment.codeFile)).mode & 0o777, 0o600);
  assert.equal((await f.call("/api/studio/setup-complete", setup)).status, 401);
  const mismatch = await f.call("/api/studio/setup-unlock", { code: f.setupCode }, { Origin: "https://foreign.test" });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.value.code, "origin_mismatch");
  assert.ok(mismatch.value.error.includes(initial.value.publicOrigin));
  assert.equal(mismatch.headers.get("set-cookie"), null);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: "wrong" })).status, 403);
  const unlocked = await f.unlock();
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
    assert.ok(unlocked.headers.get("set-cookie").includes(attribute));
  assert.equal((await f.call("/api/studio/session")).value.setupCsrf, unlocked.value.setupCsrf);
  assert.equal((await f.call("/private")).status, 401);
  assert.equal((await f.call("/api/studio/session", undefined, {}, new Map())).value.setupUnlocked, false);
  assert.equal((await f.call("/api/studio/setup-complete", setup)).status, 403);
  assert.equal((await f.call("/api/studio/oauth-start", {})).status, 409);
  assert.equal(f.calls.length, 0);
  const headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 409);
  f.profile({ username: "installer@example.test", orgId: "organization-1" });
  const verification = await f.verifySetup(unlocked);
  assert.equal(verification.status, 200);
  assert.equal(verification.value.signedIn, false);
  assert.equal(verification.value.setupVerification.username, "installer@example.test");
  assert.equal((await f.call("/private")).status, 401);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  const configured = await f.call("/api/studio/setup-complete", verifiedSetup, headers);
  assert.equal(configured.status, 201);
  assert.equal(configured.value.configured, true);
  assert.equal(configured.value.operatorSetupRequired, false);
  assert.equal(configured.value.signedIn, true);
  assert.equal(configured.value.isOwner, true);
  assert.equal(configured.value.username, "installer@example.test");
  assert.ok(!(await readFile(f.file, "utf8")).includes(f.setupCode));
  assert.equal((await f.call("/private")).status, 200);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 409);
  assert.deepEqual(await initializeIdentitySetup(f.file), { configured: true });
  await assert.rejects(initializeIdentitySetup(f.file, { rotate: true }), /configured/);
  assert.deepEqual(await listIdentityRequests(f.file), []);
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.ownerUsername, "installer@example.test");
  assert.equal(saved.organizationId, "organization-1");
  f.advance(60001);
  f.profile({ username: "member", orgId: "organization-1" });
  const refused = new Map();
  assert.equal((await f.complete(await f.start(refused), refused)).status, 403,
    "until the operator chooses a publisher group, only the operator and administrators can sign in");
  await installPublishers(f);
  const member = new Map();
  f.profile(publisherProfile("member"));
  const memberSession = await f.complete(await f.start(member), member);
  assert.equal(memberSession.value.signedIn, true);
  assert.equal(memberSession.value.isOwner, false);
});

test("asset access checks live organization, publisher identity and selected group membership on every read", async t => {
  const f = await fixture(t);
  await f.approve();
  await f.complete(await f.start());
  const group = "a".repeat(32), other = "b".repeat(32);
  const req = { method: "GET", headers: { cookie: [...f.cookies].map(([key, value]) => `${key}=${value}`).join("; ") } };
  const owner = { owner: "organization-1:owner", groups: [group] };
  await f.identity.authorizeAsset(req, owner);
  assert.deepEqual(await f.identity.assetPolicy(req), { owner: owner.owner, groups: [] });
  await assert.rejects(f.identity.assetPolicy(req, [group]), { status: 403 });
  f.profile({ username: "owner", orgId: "organization-1", groups: [{ id: group, title: "Imagery viewers" }] });
  assert.deepEqual((await f.call("/api/studio/groups")).value.groups, [{ id: group, title: "Imagery viewers" }]);
  assert.deepEqual(await f.identity.assetPolicy(req, [group]), owner);
  await assert.rejects(f.identity.assetPolicy(req, [group, group]), { status: 400 });
  await assert.rejects(f.identity.assetPolicy(req, ["not-a-group"]), { status: 400 });
  const memberAsset = { owner: "organization-1:someone-else", groups: [group] };
  await f.identity.authorizeAsset(req, memberAsset);
  await assert.rejects(f.identity.authorizeAsset(req, { ...memberAsset, groups: [other] }), { status: 403 });
  await assert.rejects(f.identity.authorizeAsset(req, { owner: "different-org:owner", groups: [group] }), { status: 403 });
  f.profile({ username: "owner", orgId: "organization-1", groups: [] });
  await assert.rejects(f.identity.authorizeAsset(req, memberAsset), { status: 403 });
  f.profile({ username: "owner", orgId: "organization-1", disabled: true });
  await assert.rejects(f.identity.authorizeAsset(req, owner), { status: 403 });
  f.profile({ username: "owner", orgId: "organization-1" });
  const session = (await f.call("/api/studio/session")).value;
  await f.call("/api/studio/logout", {}, { "X-Studio-CSRF": session.csrf });
  await assert.rejects(f.identity.authorizeAsset(req, owner), { status: 401 });
  await assert.rejects(f.identity.authorizeAsset({ ...req, headers: {} }, owner), { status: 401 });
});

test("Geoportal credential reuse requires exact registration, valid Studio CSRF and live provider identity", async t => {
  const f = await fixture(t);
  await f.approve();
  await f.complete(await f.start());
  const session = (await f.call("/api/studio/session")).value;
  const req = { method: "POST", headers: { origin, "x-studio-csrf": session.csrf,
    cookie: [...f.cookies].map(([key, value]) => `${key}=${value}`).join("; ") } };
  const authentication = { method: "arcgis-oauth", portalUrl: portal, clientId: "studio-client" };
  let exchanges = 0;
  const connect = async (authorization, username) => {
    exchanges++;
    assert.equal(authorization.value, "Bearer synthetic-token");
    assert.equal(username, "owner");
    return { connected: true };
  };
  assert.deepEqual(await f.identity.withGeoportalAuthorization(req, authentication, connect), { connected: true });
  assert.equal(exchanges, 1);
  for (const mismatch of [{ ...authentication, clientId: "other" }, { ...authentication, portalUrl: portal + "/other" },
    { method: "basic" }])
    await assert.rejects(f.identity.withGeoportalAuthorization(req, mismatch, connect), { status: 409 });
  for (const invalid of [{ ...req, method: "GET" }, { ...req, headers: { ...req.headers, origin: "https://foreign.test" } },
    { ...req, headers: { ...req.headers, "x-studio-csrf": "wrong" } },
    { ...req, headers: { ...req.headers, cookie: "" } }])
    await assert.rejects(f.identity.withGeoportalAuthorization(invalid, authentication, connect), error => [401, 403].includes(error.status));
  assert.equal(exchanges, 1);
  f.profile({ username: "other", orgId: "organization-1" });
  await assert.rejects(f.identity.withGeoportalAuthorization(req, authentication, connect), { status: 401 });
  assert.equal(exchanges, 1);
  f.profile({ username: "owner", orgId: "organization-1" });
  f.failIdentity();
  await assert.rejects(f.identity.withGeoportalAuthorization(req, authentication, connect), { status: 502 });
  assert.equal(exchanges, 1);
  f.advance(31 * 60000);
  await assert.rejects(f.identity.withGeoportalAuthorization(req, authentication, connect), { status: 401 });
});

test("signing out of Studio during receiver exchange cannot create a new destination session", async t => {
  const f = await fixture(t);
  await f.approve();
  await f.complete(await f.start());
  const session = (await f.call("/api/studio/session")).value;
  const req = { method: "POST", headers: { origin, "x-studio-csrf": session.csrf,
    cookie: [...f.cookies].map(([key, value]) => `${key}=${value}`).join("; ") } };
  await assert.rejects(f.identity.withGeoportalAuthorization(req,
    { method: "arcgis-oauth", portalUrl: portal, clientId: "studio-client" }, async () => {
      assert.equal((await f.call("/api/studio/logout", {}, { "X-Studio-CSRF": session.csrf })).status, 200);
      return { connected: true };
    }), { status: 401 });
});
test("approved owner establishes the organization through PKCE and Studio never contacts Geoportal for ownership", async t => {
  const f = await fixture(t);
  await f.approve();
  const result = await f.complete(await f.start());
  assert.equal(result.value.signedIn, true);
  assert.equal(result.value.isOwner, true);
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).organizationId, "organization-1");
  assert.equal(result.value.role, "operator");
  assert.equal((await f.call("/private")).value.username, "owner");
  assert.equal((await f.call("/owner", {}, { "X-Studio-CSRF": result.value.csrf })).status, 200);
  assert.equal((await f.call("/owner", {}, { "X-Studio-CSRF": "wrong" })).status, 403);
  assert.equal((await f.call("/private", {}, { Origin: "https://foreign.test" })).status, 403);
  assert.ok(f.calls.every(call => call.url.startsWith(portal)));
  assert.ok(!JSON.stringify(result.value).includes("synthetic-token"));
  const cookie = result.headers.get("set-cookie");
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(cookie.includes(attribute));
});
test("only the named owner can initialize; other members can use Studio but cannot manage shared connections", async t => {
  const f = await fixture(t);
  await f.approve();
  f.profile({ username: "member", orgId: "organization-1", role: "org_admin" });
  assert.equal((await f.complete(await f.start())).status, 403);
  f.profile({ username: "owner", orgId: "organization-1" });
  await f.complete(await f.start());
  await installPublishers(f);
  f.profile(publisherProfile("member", { role: "org_admin" }));
  const result = await f.complete(await f.start());
  assert.equal(result.value.isOwner, false);
  assert.equal((await f.call("/private")).status, 200);
  assert.equal((await f.call("/owner", {}, { "X-Studio-CSRF": result.value.csrf })).status, 403);
  f.profile({ username: "owner", orgId: "another-organization" });
  assert.equal((await f.complete(await f.start())).status, 403);
});
const adminGroup = "c".repeat(32), foreignGroup = "d".repeat(32);
async function signInAs(f, profile) {
  f.profile(profile);
  const jar = new Map(), result = await f.complete(await f.start(jar), jar);
  assert.equal(result.status, 200, JSON.stringify(result.value));
  return { jar, csrf: result.value.csrf, session: result.value };
}
test("named administrators and group members manage connections without becoming the operator, and removal is live", async t => {
  const f = await fixture(t);
  await f.approve();
  const owner = { username: "owner", orgId: "organization-1", groups: [{ id: adminGroup, title: "Imagery admins" }] };
  const operator = await signInAs(f, owner);
  await installPublishers(f);
  assert.deepEqual([operator.session.isOwner, operator.session.isAdmin], [true, true]);
  const delegate = publisherProfile("Delegate");
  const named = await signInAs(f, delegate);
  assert.deepEqual([named.session.isOwner, named.session.isAdmin], [false, false]);
  const probe = async (who, path) => (await f.call(path, {}, { "X-Studio-CSRF": who.csrf }, who.jar)).status;
  const live = async who => (await f.call("/api/studio/session", undefined, {}, who.jar)).value;
  const save = data => f.call("/api/studio/administrators", data, { "X-Studio-CSRF": operator.csrf }, operator.jar);
  assert.equal(await probe(named, "/admin"), 403);

  f.profile(owner);
  assert.equal((await save({ usernames: ["delegate"], groupId: null, confirm: true })).status, 200);
  f.profile(delegate);
  const fresh = await live(named);
  assert.deepEqual([fresh.isOwner, fresh.isAdmin], [false, true], "the list is matched without regard to case and applies to a live session");
  assert.equal(await probe(named, "/admin"), 200);
  assert.equal(await probe(named, "/owner"), 403, "an administrator is not the operator");
  assert.equal((await f.call("/api/studio/administrators", undefined, {}, named.jar)).status, 403);
  assert.equal((await f.call("/api/studio/administrators", { usernames: [], groupId: null },
    { "X-Studio-CSRF": named.csrf }, named.jar)).status, 403, "only the operator chooses administrators");

  f.profile(owner);
  assert.equal((await save({ usernames: [], groupId: adminGroup, confirm: true })).status, 200);
  const member = publisherProfile("grouped", { groups: [{ id: adminGroup, title: "Imagery admins" }, publisherEntry] });
  const grouped = await signInAs(f, member);
  assert.equal(grouped.session.isAdmin, true);
  assert.equal(await probe(grouped, "/admin"), 200);
  f.profile(delegate);
  assert.equal(await probe(named, "/admin"), 403, "replacing the list revokes the named administrator on the next request");
  f.profile({ ...member, groups: [publisherEntry] });
  assert.equal(await probe(grouped, "/admin"), 403, "leaving the group revokes access without signing in again");
  assert.equal((await live(grouped)).isAdmin, false);

  f.profile(owner);
  const cleared = await save({ usernames: [], groupId: null });
  assert.deepEqual([cleared.status, cleared.value], [200, { usernames: [], group: null, limit: 100 }], "removing everyone needs no confirmation");
  assert.equal("administrators" in JSON.parse(await readFile(f.file, "utf8")), false);
  f.profile(member);
  assert.equal(await probe(grouped, "/admin"), 403);
  f.profile(owner);
  assert.equal(await probe(operator, "/admin"), 200, "the operator is always an administrator");
});
test("an administrator-only request can say what it was for when it refuses a publisher", async t => {
  const f = await fixture(t);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1", groups: [] });
  await installPublishers(f);
  const member = await signInAs(f, publisherProfile("member"));
  const viewer = await f.call("/viewer", {}, { "X-Studio-CSRF": member.csrf }, member.jar);
  assert.deepEqual([viewer.status, viewer.value], [403, { error: "Only administrators can view that." }]);
  const standard = await f.call("/admin", {}, { "X-Studio-CSRF": member.csrf }, member.jar);
  assert.deepEqual([standard.status, standard.value.error], [403, "Only Studio administrators can change shared connections."]);
});
test("only the operator can change administrators; the request is CSRF-, origin-, consent- and shape-checked and the file stays private", async t => {
  const f = await fixture(t);
  await f.approve();
  const owner = { username: "owner", orgId: "organization-1", groups: [{ id: adminGroup, title: "Imagery admins" }] };
  const operator = await signInAs(f, owner);
  await installPublishers(f);
  const post = (data, headers = {}) => f.call("/api/studio/administrators", data, { "X-Studio-CSRF": operator.csrf, ...headers }, operator.jar);
  const before = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(before.administrators, undefined);
  assert.equal((await f.call("/api/studio/administrators", undefined, {}, new Map())).status, 401);
  assert.deepEqual((await f.call("/api/studio/administrators", undefined, {}, operator.jar)).value,
    { usernames: [], group: null, limit: 100, groups: [{ id: adminGroup, title: "Imagery admins" }] });
  const grant = { usernames: ["ann"], groupId: null, confirm: true };
  const rejected = [
    [grant, { "X-Studio-CSRF": "wrong" }, 403], [grant, { Origin: "https://foreign.test" }, 403],
    [{ ...grant, confirm: undefined }, {}, 400], [{ ...grant, confirm: "yes" }, {}, 400],
    [{ usernames: [], groupId: adminGroup }, {}, 400], [{ ...grant, extra: true }, {}, 400],
    [{ groupId: null }, {}, 400], [{ ...grant, usernames: "ann" }, {}, 400], [{ ...grant, usernames: [7] }, {}, 400],
    [{ ...grant, usernames: ["two words"] }, {}, 400], [{ ...grant, usernames: ["a:b"] }, {}, 400], [{ ...grant, usernames: ["<b>"] }, {}, 400],
    [{ ...grant, usernames: Array.from({ length: 101 }, (_, index) => `user${index}`) }, {}, 400],
    [{ ...grant, groupId: 7 }, {}, 400], [{ ...grant, groupId: foreignGroup }, {}, 403]
  ];
  for (const [data, headers, status] of rejected) {
    assert.equal((await post(data, headers)).status, status, JSON.stringify([data, headers]).slice(0, 120));
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), before, "a rejected request changes nothing");
  }
  assert.equal((await post({ ...grant, usernames: Array.from({ length: 100 }, (_, index) => `user${index}`) })).status, 200, "100 is the limit");

  const saved = await post({ usernames: [" Ann ", "ann", "", "bob@example.test"], groupId: adminGroup, confirm: true });
  assert.deepEqual(saved.value, { usernames: ["Ann", "bob@example.test"], group: { id: adminGroup, title: "Imagery admins" }, limit: 100 });
  const stored = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(stored, { ...before, administrators: { usernames: ["Ann", "bob@example.test"], group: { id: adminGroup, title: "Imagery admins" } } },
    "only the list changes; setup, organization binding and the operator are preserved");
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirname(f.file))).filter(name => name.endsWith(".tmp")), []);
  assert.equal((await f.call("/api/studio/session", undefined, {}, operator.jar)).value.signedIn, true, "saving does not sign anyone out");

  f.profile({ ...owner, groups: [] });
  assert.equal((await post({ usernames: [], groupId: adminGroup, confirm: true })).value.group.title, "Imagery admins",
    "the saved group can be kept after the operator leaves it");
  assert.equal((await post({ usernames: [], groupId: foreignGroup, confirm: true })).status, 403, "a new group must be one the operator belongs to");

  const plain = await signInAs(f, publisherProfile("plain"));
  assert.equal((await f.call("/api/studio/administrators", undefined, {}, plain.jar)).status, 403);
  assert.equal((await f.call("/api/studio/administrators", { usernames: ["plain"], groupId: null, confirm: true },
    { "X-Studio-CSRF": plain.csrf }, plain.jar)).status, 403);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).administrators, { usernames: [], group: { id: adminGroup, title: "Imagery admins" } });
});
test("administrators survive the first organization binding, and a malformed list fails closed instead of granting access", async t => {
  const f = await fixture(t);
  await f.approve();
  const administrators = { usernames: ["delegate"], group: { id: adminGroup, title: "Imagery admins" } };
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(await readFile(f.file, "utf8")), administrators }));
  const operator = await signInAs(f, { username: "owner", orgId: "organization-1" });
  const bound = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(bound.organizationId, "organization-1");
  assert.deepEqual(bound.administrators, administrators);
  for (const malformed of [{ usernames: "delegate" }, { usernames: ["two words"] }, { usernames: ["x", "X"] },
    { usernames: [], group: { id: "short", title: "t" } }, { usernames: Array.from({ length: 101 }, (_, index) => `u${index}`) }]) {
    await writeFile(f.file, JSON.stringify({ ...bound, administrators: malformed }));
    assert.equal((await f.call("/api/studio/session", undefined, {}, operator.jar)).status, 500, JSON.stringify(malformed).slice(0, 80));
    assert.equal((await f.call("/admin", {}, { "X-Studio-CSRF": operator.csrf }, operator.jar)).status, 500);
  }
});
test("only the operator, administrators and members of the publisher group can sign in, and without a group Studio fails closed", async t => {
  const f = await fixture(t);
  await f.approve();
  const owner = { username: "owner", orgId: "organization-1" };
  // Each attempt starts a minute later so the sign-in rate limit never interferes.
  const attempt = async profile => {
    f.advance(60001);
    f.profile(profile);
    const jar = new Map(), result = await f.complete(await f.start(jar), jar);
    return { jar, status: result.status, value: result.value, cookie: result.headers.get("set-cookie") };
  };
  const operator = await attempt(owner);
  assert.deepEqual([operator.status, operator.value.role, operator.value.isOwner, operator.value.isAdmin], [200, "operator", true, true],
    "the operator can always sign in, even before a publisher group exists");
  const credential = await f.identity.oauthCredential({ method: "GET", headers: { cookie: [...operator.jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
  assert.equal(credential.role, "operator", "tokens issued to MCP clients carry the role");

  const unset = await attempt({ ...owner, username: "member", groups: [publisherEntry] });
  assert.equal(unset.status, 403, "no group has been chosen, so even a member of the would-be group is refused");
  assert.match(unset.value.error, /publisher group has not been set up.*operator \(owner\)/);
  assert.equal(unset.cookie, null);
  assert.ok(!JSON.stringify(unset.value).includes("synthetic-token"));

  await installPublishers(f);
  const outsider = await attempt({ username: "outsider", orgId: "organization-1", groups: [{ id: foreignGroup, title: "Another team" }] });
  assert.equal(outsider.status, 403);
  assert.match(outsider.value.error, /limited to members of its publisher group.*outsider.*operator \(owner\)/);
  assert.ok(!outsider.value.error.includes(publisherEntry.title), "the group's name is not disclosed to someone outside it");
  assert.equal(outsider.cookie, null);
  assert.equal((await f.call("/private", undefined, {}, outsider.jar)).status, 401, "a refused sign-in leaves no session");
  assert.equal((await attempt({ username: "nogroups", orgId: "organization-1" })).status, 403, "a profile without a group list is not a member");
  assert.equal((await attempt({ username: "elsewhere", orgId: "another-organization", groups: [publisherEntry] })).status, 403,
    "the organization check still applies to a member of a group with the same id");

  const publisher = await attempt(publisherProfile("grouped"));
  assert.deepEqual([publisher.status, publisher.value.role, publisher.value.isOwner, publisher.value.isAdmin], [200, "publisher", false, false]);
  assert.equal((await f.call("/private", undefined, {}, publisher.jar)).status, 200);
  assert.equal((await f.call("/api/studio/session", undefined, {}, publisher.jar)).value.role, "publisher");

  const stored = JSON.parse(await readFile(f.file, "utf8"));
  await writeFile(f.file, JSON.stringify({ ...stored, administrators: { usernames: ["boss"], group: { id: adminGroup, title: "Imagery admins" } } }));
  const named = await attempt({ username: "Boss", orgId: "organization-1", groups: [] });
  assert.deepEqual([named.status, named.value.role, named.value.isAdmin, named.value.isOwner], [200, "administrator", true, false],
    "a named administrator needs no publisher-group membership");
  const grouped = await attempt({ username: "lead", orgId: "organization-1", groups: [{ id: adminGroup, title: "Imagery admins" }] });
  assert.deepEqual([grouped.status, grouped.value.role], [200, "administrator"]);
  assert.equal((await attempt(owner)).value.role, "operator", "the operator needs no group once one is chosen");
});
test("a session ends when its account leaves the publisher group, checked at most once a minute", async t => {
  const f = await fixture(t);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1" });
  await installPublishers(f);
  const member = publisherProfile("grouped"), removed = { ...member, groups: [] };
  const plain = jar => f.call("/private", undefined, {}, jar);
  const providerCalls = () => f.calls.filter(call => call.url.endsWith("/community/self")).length;

  const first = await signInAs(f, member);
  f.profile(removed);
  const before = providerCalls();
  assert.equal((await plain(first.jar)).status, 200);
  f.advance(59000);
  assert.equal((await plain(first.jar)).status, 200);
  assert.equal(providerCalls(), before, "ordinary requests inside a minute never call ArcGIS");
  f.advance(1001);
  const refused = await plain(first.jar);
  assert.equal(refused.status, 401, "the next ordinary request after a minute notices the removal");
  assert.match(refused.value.error, /publisher group/);
  assert.equal(providerCalls(), before + 1);
  assert.equal((await plain(first.jar)).status, 401);
  assert.equal(providerCalls(), before + 1, "the session is gone, so nothing further is asked of ArcGIS");
  assert.equal((await f.call("/api/studio/session", undefined, {}, first.jar)).value.signedIn, false);

  const second = await signInAs(f, member);
  f.profile(removed);
  const reload = await f.call("/api/studio/session", undefined, {}, second.jar);
  assert.deepEqual([reload.status, reload.value.signedIn], [403, false], "reloading Studio explains the refusal at once");
  assert.match(reload.value.error, /limited to members of its publisher group/);
  assert.equal((await plain(second.jar)).status, 401);

  // Concurrent requests share one check.
  const third = await signInAs(f, member);
  f.profile(removed);
  f.advance(60001);
  const calls = providerCalls();
  const results = await Promise.all([plain(third.jar), plain(third.jar), plain(third.jar)]);
  assert.deepEqual(results.map(result => result.status), [401, 401, 401]);
  assert.equal(providerCalls(), calls + 1);
});
test("an ArcGIS outage never signs anyone out, and a removal is caught on the next check after it recovers", async t => {
  const f = await fixture(t);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1" });
  await installPublishers(f);
  const member = publisherProfile("grouped");
  const plain = jar => f.call("/private", undefined, {}, jar);
  const providerCalls = () => f.calls.filter(call => call.url.endsWith("/community/self")).length;
  const session = await signInAs(f, member);
  f.failIdentity();
  f.advance(60001);
  const before = providerCalls();
  assert.equal((await plain(session.jar)).status, 200);
  assert.equal(providerCalls(), before + 1);
  assert.equal((await plain(session.jar)).status, 200);
  assert.equal(providerCalls(), before + 1, "a failed check is not repeated within the minute");
  f.failIdentity(false);
  f.profile({ ...member, groups: [] });
  f.advance(60001);
  assert.equal((await plain(session.jar)).status, 401);
});
test("only the operator can choose the publisher group; the request is CSRF-, origin-, consent- and shape-checked and the file stays private", async t => {
  const f = await fixture(t);
  await f.approve();
  const owner = { username: "owner", orgId: "organization-1", groups: [publisherEntry] };
  const operator = await signInAs(f, owner);
  const post = (data, headers = {}) => f.call("/api/studio/publishers", data, { "X-Studio-CSRF": operator.csrf, ...headers }, operator.jar);
  const before = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(before.publishers, undefined);
  assert.equal((await f.call("/api/studio/publishers", undefined, {}, new Map())).status, 401);
  assert.deepEqual((await f.call("/api/studio/publishers", undefined, {}, operator.jar)).value, { group: null, groups: [publisherEntry] });
  const grant = { groupId: publisherGroup, confirm: true };
  const rejected = [
    [grant, { "X-Studio-CSRF": "wrong" }, 403], [grant, { Origin: "https://foreign.test" }, 403],
    [{ groupId: publisherGroup }, {}, 400], [{ ...grant, confirm: "yes" }, {}, 400], [{ ...grant, confirm: false }, {}, 400],
    [{ ...grant, extra: true }, {}, 400], [{ confirm: true }, {}, 400], [{ ...grant, groupId: 7 }, {}, 400],
    [{ ...grant, groupId: foreignGroup }, {}, 403], [{ ...grant, groupId: "not-a-group" }, {}, 403]
  ];
  for (const [data, headers, status] of rejected) {
    assert.equal((await post(data, headers)).status, status, JSON.stringify([data, headers]));
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), before, "a rejected request changes nothing");
  }

  const saved = await post(grant);
  assert.deepEqual([saved.status, saved.value], [200, { group: publisherEntry }], "the group's name comes from the operator's own ArcGIS groups");
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), { ...before, publishers: { group: publisherEntry } },
    "only the group changes; setup, organization binding and the operator are preserved");
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirname(f.file))).filter(name => name.endsWith(".tmp")), []);
  assert.equal((await f.call("/api/studio/session", undefined, {}, operator.jar)).value.signedIn, true, "saving does not sign anyone out");

  f.profile({ ...owner, groups: [] });
  assert.deepEqual((await post(grant)).value, { group: publisherEntry }, "the saved group can be kept after the operator leaves it");
  assert.equal((await post({ ...grant, groupId: foreignGroup })).status, 403, "a new group must be one the operator belongs to");
  const cleared = await post({ groupId: null });
  assert.deepEqual([cleared.status, cleared.value], [200, { group: null }], "removing the group needs no confirmation");
  assert.equal("publishers" in JSON.parse(await readFile(f.file, "utf8")), false);
  f.profile(publisherProfile("member"));
  const jar = new Map();
  assert.equal((await f.complete(await f.start(jar), jar)).status, 403, "with no group nobody but the operator and administrators can sign in");

  f.profile(owner);
  assert.equal((await post(grant)).status, 200);
  assert.equal((await f.call("/api/studio/administrators", { usernames: ["boss"], groupId: null, confirm: true },
    { "X-Studio-CSRF": operator.csrf }, operator.jar)).status, 200);
  for (const profile of [publisherProfile("plain"), { username: "boss", orgId: "organization-1", groups: [] }]) {
    const who = await signInAs(f, profile);
    assert.equal((await f.call("/api/studio/publishers", undefined, {}, who.jar)).status, 403, `${profile.username} cannot read the group`);
    assert.equal((await f.call("/api/studio/publishers", { groupId: null }, { "X-Studio-CSRF": who.csrf }, who.jar)).status, 403,
      `${profile.username} cannot change the group`);
  }
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).publishers, { group: publisherEntry });
});
test("the publisher group survives the first organization binding, and a malformed value fails closed instead of admitting anyone", async t => {
  const f = await fixture(t);
  await f.approve();
  const publishers = { group: publisherEntry };
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(await readFile(f.file, "utf8")), publishers }));
  const operator = await signInAs(f, { username: "owner", orgId: "organization-1" });
  const bound = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(bound.organizationId, "organization-1");
  assert.deepEqual(bound.publishers, publishers);
  for (const malformed of ["x", null, [], {}, { group: null }, { group: "x" }, { group: { id: "short", title: "t" } },
    { group: { id: publisherGroup, title: 7 } }, { group: { id: publisherGroup, title: "x".repeat(201) } }]) {
    await writeFile(f.file, JSON.stringify({ ...bound, publishers: malformed }));
    assert.equal((await f.call("/api/studio/session", undefined, {}, operator.jar)).status, 500, JSON.stringify(malformed));
    assert.equal((await f.call("/admin", {}, { "X-Studio-CSRF": operator.csrf }, operator.jar)).status, 500);
  }
});
test("ArcGIS bearer tokens used by the automation API pass the same publisher gate", async t => {
  const f = await fixture(t);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1" });
  const member = publisherProfile("member");
  f.profile(member);
  await assert.rejects(f.identity.authenticateArcGISBearer("synthetic-token"), { status: 403 }, "no publisher group has been chosen");
  await installPublishers(f);
  const principal = await f.identity.authenticateArcGISBearer("synthetic-token");
  assert.deepEqual([principal.username, principal.role, principal.isAdmin], ["member", "publisher", false]);
  f.profile({ ...member, groups: [] });
  await assert.rejects(f.identity.authenticateArcGISBearer("synthetic-token"), { status: 403 });
  f.profile({ username: "owner", orgId: "organization-1" });
  assert.equal((await f.identity.authenticateArcGISBearer("synthetic-token")).role, "operator");
});
test("initial operator failures explain the rejected claim without binding an organization or exposing credentials", async t => {
  for (const [profile, message] of [
    [{ username: "member", orgId: "organization-1" }, /ArcGIS signed you in as "member".*operator is "owner"/],
    [{ username: "owner", orgId: "organization-1", disabled: true }, /operator account is disabled/],
    [{ username: "owner" }, /operator username matches.*valid organization ID/],
    [{ username: "owner", orgId: "" }, /operator username matches.*valid organization ID/],
    [{ username: "owner", orgId: "invalid organization" }, /operator username matches.*valid organization ID/]
  ]) await t.test(JSON.stringify(profile), async t => {
    const f = await fixture(t);
    await f.approve();
    const saved = await readFile(f.file, "utf8");
    f.profile(profile);
    const flow = await f.start();
    const result = await f.complete(flow);
    assert.equal(result.status, 403);
    assert.match(result.value.error, message);
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(await readFile(f.file, "utf8"), saved);
    assert.equal((await f.call("/private")).status, 401);
    assert.equal((await f.call("/api/studio/session")).value.operatorSetupRequired, true);
    assert.ok(!JSON.stringify(result.value).includes("synthetic-token"));
    assert.ok(!JSON.stringify(result.value).includes(f.setupCode));
    assert.equal((await f.call("/api/studio/oauth-status", { requestId: flow.requestId }, {}, new Map())).status, 410);
    f.profile({ username: "OWNER", orgId: "organization-1" });
    const recovered = await f.complete(await f.start());
    assert.equal(recovered.status, 200);
    assert.equal(recovered.value.isOwner, true);
  });
});
test("callbacks and claims are browser-bound, cancellation is final, and sessions expire and sign out locally", async t => {
  const f = await fixture(t);
  await f.approve();
  const flow = await f.start();
  assert.equal((await f.call("/api/studio/oauth-status", { requestId: flow.requestId }, {}, new Map())).status, 410);
  assert.equal((await f.call("/api/studio/oauth-cancel", { requestId: flow.requestId })).status, 200);
  const state = new URL(flow.authorizeUrl).searchParams.get("state");
  assert.equal((await f.call(`/api/studio/oauth-callback?state=${state}&code=late`)).status, 410);
  const result = await f.complete(await f.start());
  assert.equal((await f.call("/api/studio/logout", {}, { "X-Studio-CSRF": "wrong" })).status, 403);
  assert.equal((await f.call("/api/studio/logout", {}, { "X-Studio-CSRF": result.value.csrf })).status, 200);
  assert.equal((await f.call("/private")).status, 401);
  await f.complete(await f.start());
  f.advance(1200001);
  assert.equal((await f.call("/private")).status, 401);
});
test("when Studio is served under a reverse-proxy path prefix, Studio's own OAuth redirect_uri and return Location include it", async t => {
  const f = await fixture(t, { publicAppUrl: `${origin}/studio/` });
  await f.approve();
  const flow = await f.start();
  const url = new URL(flow.authorizeUrl);
  assert.equal(url.searchParams.get("redirect_uri"), `${origin}/studio/api/studio/oauth-callback`);
  const callback = await f.call(`/api/studio/oauth-callback?state=${url.searchParams.get("state")}&code=synthetic-code`);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/studio/api/studio/oauth-return");
  const result = await f.call("/api/studio/oauth-status", { requestId: flow.requestId });
  assert.equal(result.value.username, "owner");
  const session = (await f.call("/api/studio/session")).value;
  assert.equal(session.automationSchemaUrl, `${origin}/studio/api/automation/v1/schema`);
  assert.equal(session.mcpUrl, `${origin}/studio/api/mcp`);
  assert.equal(session.protectedResourceUrl, `${origin}/studio/.well-known/oauth-protected-resource/api/mcp`);
  assert.equal(session.authorizationServerUrl, `${origin}/studio/.well-known/oauth-authorization-server`);
});
test("reload revalidates the provider account; failures and corrupt configuration never become successful sessions", async t => {
  const f = await fixture(t);
  await f.approve(); await f.complete(await f.start());
  f.failIdentity();
  assert.equal((await f.call("/api/studio/session")).status, 502);
  assert.equal((await f.call("/private")).status, 401);
  await writeFile(f.file, "{broken");
  assert.equal((await f.call("/api/studio/session")).status, 500);
});
test("setup grants expire, lock explicitly, and are invalidated when the deployment code rotates", async t => {
  const f = await fixture(t);
  const first = await f.unlock();
  assert.equal((await f.call("/api/studio/setup-lock", {}, { "X-Studio-CSRF": first.value.setupCsrf })).status, 200);
  assert.equal((await f.call("/api/studio/setup-complete", setup, { "X-Studio-CSRF": first.value.setupCsrf })).status, 401);
  const second = await f.unlock();
  f.advance(15 * 60000 + 1);
  assert.equal((await f.call("/api/studio/setup-complete", setup, { "X-Studio-CSRF": second.value.setupCsrf })).status, 401);
  const third = await f.unlock();
  await initializeIdentitySetup(f.file, { rotate: true });
  assert.equal((await f.call("/api/studio/session")).value.setupUnlocked, false);
  assert.equal((await f.call("/api/studio/setup-complete", setup, { "X-Studio-CSRF": third.value.setupCsrf })).status, 401);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 403);
});
test("expired codes do not regenerate on restart, and repeated code guesses are bounded", async t => {
  const f = await fixture(t);
  assert.deepEqual(await initializeIdentitySetup(f.file), f.deployment);
  f.advance(24 * 60 * 60000 + 1);
  assert.equal((await f.call("/api/studio/session")).value.setupReady, false);
  const expired = await initializeIdentitySetup(f.file, { now: Date.now() + 25 * 60 * 60000 });
  assert.equal(expired.expired, true);
  assert.equal(JSON.parse(await readFile(f.deployment.codeFile, "utf8")).code, f.setupCode);
  for (let index = 0; index < 8; index++)
    assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 403);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 429);
});
test("invalid settings remain editable and simultaneous completions cannot replace the selected operator", async t => {
  const f = await fixture(t);
  const first = await f.unlock();
  const headers = { "X-Studio-CSRF": first.value.setupCsrf };
  assert.equal((await f.call("/api/studio/setup-complete", { ...setup, client_secret: "not-accepted" }, headers)).status, 400);
  assert.equal((await f.call("/api/studio/setup-oauth-start", { ...verifiedSetup, portalUrl: "http://insecure.test" }, headers)).status, 400);
  assert.equal((await f.call("/api/studio/session")).value.setupUnlocked, true);
  const jar = new Map(), second = await f.unlock(jar);
  assert.equal((await f.verifySetup(first)).status, 200);
  assert.equal((await f.verifySetup(second, jar)).status, 200);
  const results = await Promise.all([
    f.call("/api/studio/setup-complete", verifiedSetup, headers),
    f.call("/api/studio/setup-complete", verifiedSetup, { "X-Studio-CSRF": second.value.setupCsrf }, jar)
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const saved = await readFile(f.file, "utf8");
  assert.equal((await f.call("/api/studio/setup-complete", setup, headers)).status, 409);
  assert.equal(await readFile(f.file, "utf8"), saved);
});
test("setup verification remains editable after rejection and cannot finish with changed settings or identity", async t => {
  const f = await fixture(t), unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  f.profile({ username: "person" });
  assert.equal((await f.verifySetup(unlocked)).status, 403);
  assert.equal((await f.call("/api/studio/session")).value.setupUnlocked, true);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  f.profile({ username: "person", orgId: "organization-1" });
  assert.equal((await f.verifySetup(unlocked)).status, 200);
  assert.equal((await f.call("/api/studio/setup-complete", { ...verifiedSetup, clientId: "different" }, headers)).status, 409);
  assert.equal((await f.call("/api/studio/setup-complete", { ...verifiedSetup, ownerUsername: "admin" }, headers)).status, 400);
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers, new Map())).status, 401);
  f.profile({ username: "other", orgId: "organization-1" });
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 403);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
});
test("setup OAuth requires the installer grant, CSRF and same origin, and rotation rejects an outstanding callback", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("/api/studio/setup-oauth-start", verifiedSetup)).status, 401);
  const unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  assert.equal((await f.call("/api/studio/setup-oauth-start", verifiedSetup)).status, 403);
  assert.equal((await f.call("/api/studio/setup-oauth-start", verifiedSetup, { ...headers, Origin: "https://foreign.test" })).status, 403);
  const started = await f.call("/api/studio/setup-oauth-start", verifiedSetup, headers);
  assert.equal(started.status, 200);
  assert.equal((await f.call("/api/studio/setup-oauth-status", { requestId: started.value.requestId }, headers, new Map())).status, 401);
  assert.equal((await f.call("/api/studio/setup-oauth-pending")).value.pending, true);
  await initializeIdentitySetup(f.file, { rotate: true });
  const state = new URL(started.value.authorizeUrl).searchParams.get("state");
  const callback = await f.call(`/api/studio/oauth-callback?state=${state}&code=late`);
  assert.equal(callback.status, 303);
  const result = await f.call("/api/studio/setup-oauth-status", { requestId: started.value.requestId }, headers);
  assert.equal(result.status, 401);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
});
test("failed final storage leaves verified setup available, and the organization is bound before other members sign in", async t => {
  const f = await fixture(t), unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  assert.equal((await f.verifySetup(unlocked)).status, 200);
  await writeFile(f.file + ".setup.lock", "fixture-lock", { flag: "wx" });
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 409);
  assert.ok((await f.call("/api/studio/session")).value.setupVerification);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  await rm(f.file + ".setup.lock");
  const saved = await f.call("/api/studio/setup-complete", verifiedSetup, headers);
  assert.equal(saved.status, 201);
  assert.equal(saved.headers.getSetCookie().length, 2);
  assert.equal(saved.value.operatorSetupRequired, false);
  await installPublishers(f);
  f.profile(publisherProfile("member"));
  const jar = new Map(), member = await f.complete(await f.start(jar), jar);
  assert.equal(member.value.signedIn, true);
  assert.equal((await f.call("/owner", {}, { "X-Studio-CSRF": member.value.csrf }, jar)).status, 403);
});
test("locking, expiry, rotation and cancellation invalidate setup verification before any save", async t => {
  for (const action of ["lock", "expire", "rotate", "cancel", "cancel-verified"]) await t.test(action, async t => {
    const f = await fixture(t), unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
    const verified = await f.verifySetup(unlocked);
    assert.equal(verified.status, 200);
    if (action === "lock") await f.call("/api/studio/setup-lock", {}, headers);
    if (action === "expire") f.advance(15 * 60000 + 1);
    if (action === "rotate") await initializeIdentitySetup(f.file, { rotate: true });
    if (action === "cancel") {
      const started = await f.call("/api/studio/setup-oauth-start", verifiedSetup, headers);
      assert.equal((await f.call("/api/studio/setup-oauth-cancel", { requestId: started.value.requestId }, headers)).status, 200);
    }
    if (action === "cancel-verified")
      assert.equal((await f.call("/api/studio/setup-oauth-cancel", { requestId: verified.flow.requestId }, headers)).status, 200);
    assert.notEqual((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 201);
    await assert.rejects(readFile(f.file), { code: "ENOENT" });
  });
});
test("deployment recovery archives only incomplete settings and rotates the exposed old setup code", async t => {
  const f = await fixture(t);
  await f.approve();
  const old = await readFile(f.file, "utf8");
  const recovered = await reopenIdentitySetup(f.file);
  assert.equal(await readFile(recovered.backup, "utf8"), old);
  assert.equal(recovered.configured, false);
  assert.ok(!JSON.stringify(recovered).includes(f.setupCode));
  assert.notEqual(JSON.parse(await readFile(recovered.codeFile, "utf8")).code, f.setupCode);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(old), organizationId: "bound-org" }));
  await assert.rejects(reopenIdentitySetup(f.file), /Only an incomplete/);
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).organizationId, "bound-org");
});
test("legacy requests remain explicitly approvable but anonymous request submission is retired", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("/api/studio/request-setup", setup)).status, 410);
  const id = "11111111-1111-4111-8111-111111111111";
  await mkdir(f.file + ".requests");
  await writeFile(join(f.file + ".requests", id + ".json"), JSON.stringify({
    ...setup, version: 1, id, expires: Date.now() + 60000
  }));
  await approveIdentityRequest(f.file, id);
  assert.equal((await f.call("/api/studio/session")).value.configured, true);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 409);
  await assert.rejects(approveIdentityRequest(f.file, id), /already has/);
});
test("setup storage cannot be placed inside public assets, including through directory symlinks", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-setup-location-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const publicDirectory = join(directory, "dist"), alias = join(directory, "alias");
  await mkdir(publicDirectory);
  await symlink(publicDirectory, alias, "dir");
  for (const parent of [publicDirectory, alias]) {
    const file = join(parent, "identity.json");
    await assert.rejects(initializeIdentitySetup(file, { publicDirectory }), /outside the public/);
    await assert.rejects(readFile(file + ".setup-code.json"), { code: "ENOENT" });
  }
});

// With encrypted storage the whole configuration, including who may administer and publish, is sealed there. The private
// file keeps only the fields that identify the installation, so the offline command can still tell it is configured.
const stubFields = ["clientId", "id", "organizationId", "ownerUsername", "portalUrl", "version"];
async function sealedFixture(t, options = {}) {
  const engine = createMemoryEngine(), faults = { insert: false, put: false };
  const flaky = { ...engine,
    async insert(...args) { if (faults.insert) throw new Error("disk full"); return engine.insert(...args); },
    async put(...args) { if (faults.put) throw new Error("disk full"); return engine.put(...args); } };
  const vault = createVault({ master: randomBytes(32), engine: flaky });
  return Object.assign(await fixture(t, { ...options, vault }), { engine, faults });
}
test("with encrypted storage a verified setup seals the configuration, and the file only marks the installation as configured", async t => {
  const f = await sealedFixture(t), unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  f.profile({ username: "installer@example.test", orgId: "organization-1" });
  assert.equal((await f.verifySetup(unlocked)).status, 200);
  const configured = await f.call("/api/studio/setup-complete", verifiedSetup, headers);
  assert.equal(configured.status, 201, JSON.stringify(configured.value));
  const sealed = await f.engine.get("identity", "configuration");
  assert.ok(sealed.startsWith("v1."), "the stored row is ciphertext");
  for (const plain of ["installer@example.test", "organization-1", portal, "studio-client"])
    assert.ok(!sealed.includes(plain), `${plain} is not readable in the stored row`);
  const saved = await f.vault.get("identity", "configuration");
  assert.deepEqual([saved.ownerUsername, saved.organizationId, saved.portalUrl], ["installer@example.test", "organization-1", portal]);

  const stub = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(Object.keys(stub).sort(), stubFields);
  assert.equal(stub.id, saved.id);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirname(f.file))).filter(name => name.endsWith(".tmp")), []);
  assert.deepEqual(await initializeIdentitySetup(f.file), { configured: true }, "the offline command sees a configured installation");
  await rm(f.file);
  assert.deepEqual(await initializeIdentitySetup(f.file, { vault: f.vault }), { configured: true },
    "the server asks encrypted storage, so a missing marker never reopens setup");
  await assert.rejects(initializeIdentitySetup(f.file, { vault: f.vault, rotate: true }), /configured/);
  assert.equal((await f.call("/api/studio/setup-unlock", { code: f.setupCode })).status, 409);
});
test("administrators and the publisher group are saved only in encrypted storage, survive a restart, and cannot be granted by editing the file", async t => {
  const f = await sealedFixture(t);
  await f.approve();
  const planned = { usernames: ["delegate"] };
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(await readFile(f.file, "utf8")), administrators: planned }));
  const operator = await signInAs(f, { username: "owner", orgId: "organization-1", groups: [publisherEntry] });
  const bound = await f.vault.get("identity", "configuration");
  assert.equal(bound.organizationId, "organization-1");
  assert.deepEqual(bound.administrators, planned, "settings installed before the first sign-in move into encrypted storage");
  const stub = await readFile(f.file, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(stub)).sort(), stubFields, "and the file keeps only the identifying fields");

  const post = (path, data) => f.call(path, data, { "X-Studio-CSRF": operator.csrf }, operator.jar);
  assert.equal((await post("/api/studio/publishers", { groupId: publisherGroup, confirm: true })).status, 200);
  assert.equal((await post("/api/studio/administrators", { usernames: ["boss"], groupId: null, confirm: true })).status, 200);
  assert.equal(await readFile(f.file, "utf8"), stub, "saving settings does not touch the file");
  const saved = await f.vault.get("identity", "configuration");
  assert.deepEqual([saved.publishers, saved.administrators], [{ group: publisherEntry }, { usernames: ["boss"] }]);

  await writeFile(f.file, JSON.stringify({ ...JSON.parse(stub), publishers: { group: { id: foreignGroup, title: "Another team" } },
    administrators: { usernames: ["outsider"] } }));
  const attempt = async profile => {
    f.advance(60001);
    f.profile(profile);
    const jar = new Map(), result = await f.complete(await f.start(jar), jar);
    return [result.status, result.value.role];
  };
  const outsider = { username: "outsider", orgId: "organization-1", groups: [{ id: foreignGroup, title: "Another team" }] };
  assert.deepEqual(await attempt(outsider), [403, undefined], "a group or administrator written into the file admits nobody");
  f.restart();
  assert.deepEqual(await attempt(outsider), [403, undefined]);
  assert.deepEqual(await attempt(publisherProfile("grouped")), [200, "publisher"], "the saved group applies after a restart");
  assert.deepEqual(await attempt({ username: "Boss", orgId: "organization-1", groups: [] }), [200, "administrator"]);
  assert.deepEqual(await attempt({ username: "owner", orgId: "organization-1" }), [200, "operator"]);
});
test("a damaged configuration row refuses everyone and never falls back to the file", async t => {
  const f = await sealedFixture(t);
  await f.approve();
  const operator = await signInAs(f, { username: "owner", orgId: "organization-1" });
  const sealed = Buffer.from((await f.engine.get("identity", "configuration")).slice(3), "base64url");
  sealed[sealed.length - 1] ^= 1;
  await f.engine.put("identity", "configuration", "v1." + sealed.toString("base64url"));
  const refused = async () => [
    (await f.call("/api/studio/session", undefined, {}, operator.jar)).status,
    (await f.call("/admin", {}, { "X-Studio-CSRF": operator.csrf }, operator.jar)).status,
    (await f.call("/api/studio/oauth-start", {}, {}, new Map())).status
  ];
  assert.deepEqual(await refused(), [503, 503, 503]);
  const detail = (await f.call("/api/studio/session", undefined, {}, new Map())).value.error;
  assert.match(detail, /saved identity settings could not be read/i);
  assert.ok(!/vault|tamper|decrypt|AES/i.test(detail), "storage internals are not disclosed");
  f.restart();
  assert.deepEqual(await refused(), [503, 503, 503]);
  await assert.rejects(initializeIdentitySetup(f.file, { vault: f.vault }), { status: 503 });
});
test("a failed write to encrypted storage configures nothing, signs nobody in and can be retried", async t => {
  const f = await sealedFixture(t), unlocked = await f.unlock(), headers = { "X-Studio-CSRF": unlocked.value.setupCsrf };
  assert.equal((await f.verifySetup(unlocked)).status, 200);
  f.faults.insert = true;
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 500);
  assert.ok((await f.call("/api/studio/session")).value.setupVerification, "the verified setup is still available");
  assert.equal(await f.vault.get("identity", "configuration"), undefined);
  await assert.rejects(readFile(f.file), { code: "ENOENT" }, "no marker is written before the configuration is sealed");
  f.faults.insert = false;
  assert.equal((await f.call("/api/studio/setup-complete", verifiedSetup, headers)).status, 201);
  assert.ok(await f.vault.get("identity", "configuration"));

  const g = await sealedFixture(t);
  await g.approve();
  g.faults.put = true;
  g.profile({ username: "owner", orgId: "organization-1" });
  const jar = new Map(), failed = await g.complete(await g.start(jar), jar);
  assert.notEqual(failed.status, 200, "binding the organization needs the write");
  assert.equal(await g.vault.get("identity", "configuration"), undefined);
  assert.equal((await g.call("/private", undefined, {}, jar)).status, 401);
  g.faults.put = false;
  g.advance(60001);
  const retry = new Map();
  assert.equal((await g.complete(await g.start(retry), retry)).status, 200);
  assert.equal((await g.vault.get("identity", "configuration")).organizationId, "organization-1");
});
const sealedVault = () => { const engine = createMemoryEngine(); return { engine, vault: createVault({ master: randomBytes(32), engine }) }; };
test("a bound configuration saved before encrypted storage moves into it once, intact, and the file keeps only the identifying fields", async t => {
  const options = {}, f = await fixture(t, options);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1" });
  const administrators = { usernames: ["boss"], group: { id: adminGroup, title: "Imagery admins" } };
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(await readFile(f.file, "utf8")), publishers: { group: publisherEntry }, administrators }, null, 2));
  const legacy = JSON.parse(await readFile(f.file, "utf8")), { engine, vault } = sealedVault();

  assert.deepEqual(await migrateIdentityConfiguration(f.file, vault), { migrated: true });
  assert.deepEqual(await vault.get("identity", "configuration"), legacy);
  assert.ok(!(await engine.get("identity", "configuration")).includes("Imagery admins"));
  assert.deepEqual(Object.keys(JSON.parse(await readFile(f.file, "utf8"))).sort(), stubFields);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual(await migrateIdentityConfiguration(f.file, vault), { migrated: false }, "running it again changes nothing");

  options.vault = vault;
  f.restart();
  f.advance(60001);
  assert.equal((await signInAs(f, publisherProfile("grouped"))).session.role, "publisher", "the saved publisher group still applies");
  f.advance(60001);
  assert.equal((await signInAs(f, { username: "Boss", orgId: "organization-1", groups: [] })).session.role, "administrator");
  f.advance(60001);
  assert.equal((await signInAs(f, { username: "owner", orgId: "organization-1" })).session.role, "operator");
});
test("a configuration that is not yet bound to an organization stays in the file", async t => {
  const f = await fixture(t);
  await f.approve();
  const before = await readFile(f.file, "utf8"), { vault } = sealedVault();
  assert.deepEqual(await migrateIdentityConfiguration(f.file, vault), { migrated: false });
  assert.equal(await readFile(f.file, "utf8"), before);
  assert.equal(await vault.get("identity", "configuration"), undefined);
});
test("an interrupted migration finishes on the next start, and a damaged sealed row is never replaced from the file", async t => {
  const f = await fixture(t);
  await f.approve();
  await signInAs(f, { username: "owner", orgId: "organization-1" });
  const full = await readFile(f.file, "utf8"), { engine, vault } = sealedVault();
  await vault.put("identity", "configuration", JSON.parse(full));
  assert.deepEqual(await migrateIdentityConfiguration(f.file, vault), { migrated: false });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(f.file, "utf8"))).sort(), stubFields, "the file is reduced after the interruption");
  await rm(f.file);
  await migrateIdentityConfiguration(f.file, vault);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(f.file, "utf8"))).sort(), stubFields, "a missing marker is written again");

  await writeFile(f.file, full);
  const sealed = Buffer.from((await engine.get("identity", "configuration")).slice(3), "base64url");
  sealed[sealed.length - 1] ^= 1;
  await engine.put("identity", "configuration", "v1." + sealed.toString("base64url"));
  await assert.rejects(migrateIdentityConfiguration(f.file, vault), { code: "tampered" });
  assert.equal(await readFile(f.file, "utf8"), full, "the file was not used to repair the row");
});

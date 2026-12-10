import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, rm, stat, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { approveIdentityRequest, createStudioIdentity, initializeIdentitySetup, reopenIdentitySetup, listIdentityRequests } from "../server/studio-identity.mjs";

const origin = "https://studio.example.test", portal = "https://organization.example.test/portal";
const setup = { portalUrl: portal, clientId: "studio-client", ownerUsername: "owner", confirm: true };
const verifiedSetup = { portalUrl: portal, clientId: "studio-client", confirm: true };
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "studio-identity-test-")), file = join(directory, "identity.json");
  let time = Date.now(), profile = { username: "owner", orgId: "organization-1" }, failIdentity = false;
  const deployment = await initializeIdentitySetup(file, { now: time });
  const setupCode = JSON.parse(await readFile(deployment.codeFile, "utf8")).code;
  const calls = [];
  const appPath = options.publicAppUrl ? new URL(options.publicAppUrl).pathname.replace(/\/$/, "") : "";
  const identity = createStudioIdentity({ file, publicOrigin: origin, publicAppUrl: options.publicAppUrl }, {
    now: () => time,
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
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/studio/")) { await identity.handle(req, res, url); return; }
    try {
      const session = await identity.authorize(req, url.pathname === "/owner" ? true : url.pathname === "/admin" ? "admin" : false);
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
  return { call, approve, unlock, verifySetup, start, complete, cookies, calls, file, identity, setupCode, deployment,
    advance: ms => { time += ms; }, profile: value => { profile = value; }, failIdentity: () => { failIdentity = true; } };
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
  const member = new Map();
  f.advance(60001);
  f.profile({ username: "member", orgId: "organization-1" });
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
  f.profile({ username: "member", orgId: "organization-1", role: "org_admin" });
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
  assert.deepEqual([operator.session.isOwner, operator.session.isAdmin], [true, true]);
  const delegate = { username: "Delegate", orgId: "organization-1" };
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
  const member = { username: "grouped", orgId: "organization-1", groups: [{ id: adminGroup, title: "Imagery admins" }] };
  const grouped = await signInAs(f, member);
  assert.equal(grouped.session.isAdmin, true);
  assert.equal(await probe(grouped, "/admin"), 200);
  f.profile(delegate);
  assert.equal(await probe(named, "/admin"), 403, "replacing the list revokes the named administrator on the next request");
  f.profile({ ...member, groups: [] });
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
test("only the operator can change administrators; the request is CSRF-, origin-, consent- and shape-checked and the file stays private", async t => {
  const f = await fixture(t);
  await f.approve();
  const owner = { username: "owner", orgId: "organization-1", groups: [{ id: adminGroup, title: "Imagery admins" }] };
  const operator = await signInAs(f, owner);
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

  const plain = await signInAs(f, { username: "plain", orgId: "organization-1" });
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
  f.profile({ username: "member", orgId: "organization-1" });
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

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createGeoportalBackend, validateGeoportalConfig } from "../server/geoportal.mjs";
import { AuthenticationError, discoverAuthentication } from "../server/geoportal-auth.mjs";

const publicOrigin = "https://studio.example.test";
const portal = "https://organization.example.test/portal";
function settings() {
  return validateGeoportalConfig({ publicOrigin, defaultTarget: "basic", targets: [
    { id: "basic", label: "Basic", target: "https://basic.example.test/geoportal" },
    { id: "arcgis", label: "ArcGIS", target: "https://arcgis.example.test/geoportal",
      authentication: { method: "arcgis-oauth", clientId: "studio-public-client", portalUrl: portal } },
    { id: "native", label: "Native", target: "https://native.example.test/geoportal",
      authentication: { method: "geoportal-oauth", clientId: "studio-native-client" } },
    { id: "unsupported", label: "Custom proxy", target: "https://proxy.example.test/geoportal",
      authentication: { method: "unsupported" } }
  ] });
}
async function fixture(t, options = {}) {
  const config = { ...settings(), appPath: options.appPath || "" }, calls = [], jar = new Map();
  let time = Date.now();
  const remote = async (target, init) => {
    calls.push({ target, ...init });
    assert.equal(init.redirect, "error");
    const url = new URL(target);
    if (url.pathname.endsWith("/token")) {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, undefined);
      assert.ok([`${portal}/sharing/rest/oauth2/token`, "https://native.example.test/geoportal/oauth2/token"].includes(target));
      if (options.transport) throw new Error("sensitive-secret-transport");
      if (options.invalidJson) return new Response("<html>sensitive-secret</html>");
      if (options.oversized) return new Response("sensitive-secret" + "x".repeat(65536));
      if (options.tokenError) return Response.json({ error: "sensitive-secret" }, { status: 400 });
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("client_secret"), null);
      assert.equal(body.get("code"), "fixture-code");
      assert.match(body.get("code_verifier"), /^[A-Za-z0-9_-]{43}$/);
      await options.pause?.();
      return Response.json({ access_token: "fixture-provider-token", expires_in: options.expiresIn ?? 600,
        ...(options.missingType ? {} : { token_type: options.tokenType || "bearer" }) });
    }
    if (target === `${portal}/sharing/rest/community/self`) {
      assert.equal(init.headers.Authorization, "Bearer fixture-provider-token");
      assert.equal(new URLSearchParams(init.body).get("f"), "json");
      return Response.json({ username: "fixture-user" });
    }
    if (url.pathname === "/geoportal/auth/arcgis") {
      assert.equal(url.origin, "https://arcgis.example.test");
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(new URLSearchParams(init.body).get("arcgis_token"), "fixture-provider-token");
      return options.exchangeError ? Response.json({ error: "sensitive-secret" }, { status: 404 })
        : Response.json({ access_token: "fixture-receiver-token", expires_in: 300 });
    }
    assert.equal(url.pathname, "/geoportal/rest/geoportal", "Authentication never publishes or touches unrelated endpoints");
    const expected = url.hostname.startsWith("arcgis.") ? "Bearer fixture-receiver-token"
      : url.hostname.startsWith("native.") ? "Bearer fixture-provider-token" : "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64");
    assert.equal(init.headers.Authorization, expected);
    if (options.revoked) return Response.json({}, { status: 401 });
    if (options.identityNetwork) throw new Error("sensitive-secret");
    return Response.json({ user: { username: options.mismatch ? "different-user" : "fixture-user",
      isAnonymous: options.anonymous || false, isPublisher: !options.noRole, isAdmin: options.admin || false } });
  };
  const studioIdentity = options.reuse ? {
    registration: () => ({ method: "arcgis-oauth", portalUrl: options.portalUrl || portal, clientId: options.clientId || "studio-public-client" }),
    async withGeoportalAuthorization(req, authentication, connect) {
      assert.equal(authentication.portalUrl, portal);
      if (req.headers["x-studio-csrf"] !== "studio-csrf") {
        throw new AuthenticationError(403, "Invalid Studio connection request");
      }
      return connect({ value: "Bearer fixture-provider-token", expires: options.expiredStudio ? time : time + 600000 }, "fixture-user");
    }
  } : undefined;
  const backend = createGeoportalBackend(config, { fetch: remote, now: () => time, studioIdentity });
  const server = createServer((req, res) => {
    if (options.studioAccount) req.studioAccount = { key: options.studioAccount };
    void backend.handle(req, res, new URL(req.url, "http://localhost"));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { backend.close(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/api/geoportal/`;
  async function call(path, data, headers = {}) {
    const response = await fetch(base + path, { method: data === undefined ? "GET" : "POST", redirect: "manual",
      headers: { Origin: publicOrigin, "Content-Type": "application/json",
        Cookie: [...jar].map(([key, value]) => `${key}=${value}`).join("; "), ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    for (const value of response.headers.getSetCookie()) {
      const [pair] = value.split(";"), index = pair.indexOf("=");
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    return { status: response.status, headers: response.headers, text,
      value: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null };
  }
  async function start(id = "arcgis") {
    const result = await call(`${id}/oauth-start`, {});
    assert.equal(result.status, 200, result.text);
    return { ...result.value, url: new URL(result.value.authorizeUrl), headers: result.headers };
  }
  async function callback(flow, id = "arcgis", query = {}) {
    const params = new URLSearchParams({ state: flow.url.searchParams.get("state"), code: "fixture-code", ...query });
    return call(`${id}/oauth-callback?${params}`);
  }
  async function signIn(id = "arcgis") {
    const flow = await start(id);
    assert.equal((await callback(flow, id)).status, 303);
    const result = await call(`${id}/oauth-status`, { requestId: flow.requestId });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.value.signedIn, true);
    return result;
  }
  return { call, start, callback, signIn, calls, jar, advance: ms => { time += ms; } };
}
test("matching Studio authentication connects without OAuth, remains destination scoped and honors logout", async t => {
  const f = await fixture(t, { reuse: true });
  assert.equal((await f.call("arcgis/session")).value.canReuseStudio, true);
  assert.equal((await f.call("arcgis/studio-session", {})).status, 403);
  assert.equal(f.calls.length, 0);
  const headers = { "X-Studio-CSRF": "studio-csrf" };
  assert.equal((await f.call("arcgis/studio-session", {}, { ...headers, Origin: "https://foreign.test" })).status, 403);
  assert.equal((await f.call("arcgis/studio-session", { target: "https://foreign.test" }, headers)).status, 400);
  const result = await f.call("arcgis/studio-session", {}, headers);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.value.signedIn, true);
  assert.ok(!result.text.includes("fixture-provider-token") && !result.text.includes("fixture-receiver-token"));
  assert.equal(f.calls.some(call => call.target.includes("/oauth2/")), false);
  assert.equal((await f.call("basic/session")).value.signedIn, false);
  assert.equal((await f.call("arcgis/session")).value.signedIn, true);
  assert.equal((await f.call("arcgis/logout", {}, { "X-Studio-CSRF": result.value.csrf })).status, 200);
  assert.equal((await f.call("arcgis/session")).value.canReuseStudio, false);
  assert.equal((await f.call("arcgis/studio-session", {}, headers)).status, 200);
});
test("different providers, clients and authentication methods cannot reuse Studio credentials", async t => {
  for (const mismatch of [{ portalUrl: "https://different.test/portal" }, { clientId: "different-client" }]) {
    const f = await fixture(t, { reuse: true, ...mismatch });
    assert.equal((await f.call("arcgis/session")).value.canReuseStudio, false);
    assert.equal((await f.call("arcgis/studio-session", {}, { "X-Studio-CSRF": "studio-csrf" })).status, 409);
    assert.equal(f.calls.length, 0);
  }
  const f = await fixture(t, { reuse: true });
  for (const id of ["basic", "native", "unsupported"])
    assert.equal((await f.call(`${id}/studio-session`, {}, { "X-Studio-CSRF": "studio-csrf" })).status, 409);
  assert.equal(f.calls.length, 0);
});
test("Studio reuse distinguishes an expired Studio credential from receiver identity, permission and exchange failures", async t => {
  for (const failure of [{ expiredStudio: true }, { mismatch: true }, { noRole: true }, { revoked: true }, { exchangeError: true }]) {
    const f = await fixture(t, { reuse: true, ...failure });
    const result = await f.call("arcgis/studio-session", {}, { "X-Studio-CSRF": "studio-csrf" });
    assert.ok(result.status >= 400, result.text);
    assert.equal(result.headers.get("x-studio-sign-in"), failure.expiredStudio ? "required" : null);
    assert.equal((await f.call("arcgis/session")).value.signedIn, false);
    assert.equal(result.headers.getSetCookie().length, 0);
  }
});
test("pending Geoportal browser flows cannot be claimed by a different Studio ArcGIS account", async t => {
  const options = { studioAccount: "org:alice" };
  const f = await fixture(t, options);
  const flow = await f.start();
  assert.equal((await f.callback(flow)).status, 303);
  options.studioAccount = "org:bob";
  assert.equal((await f.call("arcgis/oauth-pending")).value.pending, false);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).status, 410);
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  options.studioAccount = "org:alice";
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).value.signedIn, true);
});
test("authentication configuration is explicit, normalized, secret-free and fail-closed", () => {
  const config = settings();
  assert.deepEqual(config.targets[0].authentication, { method: "basic" });
  for (const authentication of [
    null, { method: "saml" }, { method: "basic", password: "secret" },
    { method: "geoportal-oauth" }, { method: "geoportal-oauth", clientId: "client", clientSecret: "secret" },
    ...["http://org.test", "https://user:pass@org.test", "https://org.test?token=x", "https://org.test/sharing/rest",
      "https://org.test/#hash"].map(portalUrl => ({ method: "arcgis-oauth", clientId: "client", portalUrl }))
  ]) {
    assert.throws(() => validateGeoportalConfig({ ...config, targets: [{ ...config.targets[0], authentication }] }));
  }
});
test("ArcGIS browser sign-in uses S256, exact callbacks, provider identity and receiver exchange before creating a session", async t => {
  const f = await fixture(t);
  const flow = await f.start();
  assert.equal(flow.url.origin + flow.url.pathname, `${portal}/sharing/rest/oauth2/authorize`);
  assert.equal(flow.url.searchParams.get("client_id"), "studio-public-client");
  assert.equal(flow.url.searchParams.get("redirect_uri"), `${publicOrigin}/api/geoportal/oauth-callback`);
  assert.equal(flow.url.searchParams.get("response_type"), "code");
  assert.equal(flow.url.searchParams.get("code_challenge_method"), "S256");
  assert.match(flow.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).value.pending, true);
  const callback = await f.callback(flow);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/api/geoportal/arcgis/oauth-return");
  assert.equal(callback.headers.get("set-cookie"), null);
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  const exchange = f.calls[0];
  const verifier = new URLSearchParams(exchange.body).get("code_verifier");
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), flow.url.searchParams.get("code_challenge"));
  const result = await f.call("arcgis/oauth-status", { requestId: flow.requestId });
  assert.equal(result.value.username, "fixture-user");
  assert.equal(result.value.canManageDestinations, false);
  assert.match(result.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=300/);
  assert.doesNotMatch(result.text, /fixture-(provider|receiver)-token|code_verifier/);
  assert.equal((await f.call("arcgis/session")).value.signedIn, true);
  assert.equal((await f.call("native/session")).value.signedIn, false);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).status, 410);
});
test("when Studio is served under a reverse-proxy path prefix, the OAuth redirect_uri and browser return Location both include it", async t => {
  const f = await fixture(t, { appPath: "/studio" });
  const flow = await f.start();
  assert.equal(flow.url.searchParams.get("redirect_uri"), `${publicOrigin}/studio/api/geoportal/oauth-callback`);
  const callback = await f.callback(flow);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), "/studio/api/geoportal/arcgis/oauth-return");
  const config = await f.call("config");
  assert.equal(config.value.targets[1].authentication.callbackUrl, `${publicOrigin}/studio/api/geoportal/oauth-callback`);
});
test("native Geoportal OAuth uses its own public client and never sends its token to ArcGIS", async t => {
  const f = await fixture(t);
  const flow = await f.start("native");
  assert.equal(flow.url.origin + flow.url.pathname, "https://native.example.test/geoportal/oauth2/authorize");
  assert.equal(flow.url.searchParams.get("client_id"), "studio-native-client");
  assert.equal(flow.url.searchParams.get("scope"), "openid");
  await f.callback(flow, "native");
  const result = await f.call("native/oauth-status", { requestId: flow.requestId });
  assert.equal(result.value.signedIn, true);
  assert.ok(f.calls.every(call => call.target.startsWith("https://native.example.test/geoportal/")));
});
test("browser flows reject foreign origins, missing browser binding, cross-target callbacks, bad state and replay", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("arcgis/oauth-start", {}, { Origin: "https://untrusted.test" })).status, 403);
  const flow = await f.start();
  const state = flow.url.searchParams.get("state");
  assert.equal((await f.call(`arcgis/oauth-callback?state=${state}&code=fixture-code`, undefined, { Cookie: "" })).status, 410);
  assert.equal((await f.callback(flow, "native")).status, 410);
  assert.equal((await f.callback(flow, "arcgis", { state: "wrong-state" })).status, 400);
  assert.equal((await f.call(`arcgis/oauth-callback?state=${state}&state=${state}&code=fixture-code`)).status, 400);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: "x".repeat(43) })).status, 410);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId }, { Origin: "https://untrusted.test" })).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.callback(flow)).status, 303);
  const count = f.calls.length;
  assert.equal((await f.callback(flow)).status, 400);
  assert.equal(f.calls.length, count);
});
test("cancel, replacement, expiry and reload never revive an abandoned flow", async t => {
  const f = await fixture(t);
  const old = await f.start();
  const next = await f.start();
  assert.equal((await f.callback(old)).status, 400);
  const pending = await f.call("arcgis/oauth-pending");
  assert.equal(pending.value.requestId, next.requestId, "Same-browser reload can recover the pending request without exposing state or verifier");
  assert.doesNotMatch(pending.text, /verifier|authorizeUrl|state/);
  assert.equal((await f.call("arcgis/oauth-cancel", { requestId: next.requestId })).status, 200);
  assert.equal((await f.callback(next)).status, 410);
  const expired = await f.start();
  f.advance(300001);
  assert.equal((await f.callback(expired)).status, 410);
  assert.equal((await f.call("arcgis/oauth-pending")).value.pending, false);
  assert.equal(f.calls.length, 0);
});
test("cancellation during exchange prevents late callback completion from creating a session", async t => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { pause: () => new Promise(resolve => { release = resolve; entered(); }) });
  const flow = await f.start();
  const callback = f.callback(flow);
  await started;
  await f.call("arcgis/oauth-cancel", { requestId: flow.requestId });
  release();
  assert.equal((await callback).status, 303);
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).status, 410);
  assert.equal(f.calls.length, 1, "Cancellation prevents further token exchange or receiver calls");
});
test("provider denial, malformed tokens, unsupported exchanges and role failures cannot create sessions or leak credentials", async t => {
  for (const options of [{ tokenError: true }, { transport: true }, { invalidJson: true }, { oversized: true },
    { expiresIn: -1 }, { expiresIn: "300" }, { tokenType: "mac" }, { exchangeError: true }, { mismatch: true },
    { anonymous: true }, { noRole: true }]) {
    const f = await fixture(t, options);
    const flow = await f.start();
    await f.callback(flow);
    const result = await f.call("arcgis/oauth-status", { requestId: flow.requestId });
    assert.ok(result.status >= 400, JSON.stringify(options));
    assert.doesNotMatch(result.text, /sensitive-secret|fixture-(provider|receiver)-token/);
    assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  }
  const f = await fixture(t);
  const flow = await f.start();
  await f.callback(flow, "arcgis", { error: "access_denied", error_description: "sensitive-secret" });
  const result = await f.call("arcgis/oauth-status", { requestId: flow.requestId });
  assert.match(result.value.error, /cancelled or denied/);
  assert.doesNotMatch(result.text, /sensitive-secret/);
  assert.equal(f.calls.length, 0);
});
test("native OAuth rejects a token without its bearer contract and receiver expiry is never extended", async t => {
  const native = await fixture(t, { missingType: true });
  const flow = await native.start("native");
  await native.callback(flow, "native");
  assert.equal((await native.call("native/oauth-status", { requestId: flow.requestId })).status, 502);
  const short = await fixture(t, { expiresIn: 60 });
  const session = await short.signIn();
  assert.match(session.headers.get("set-cookie"), /Max-Age=60/);
  short.advance(60001);
  assert.equal((await short.call("arcgis/session")).value.signedIn, false);
});
test("session restoration verifies current receiver identity, roles and expiry; logout is local and CSRF protected", async t => {
  const options = {};
  const f = await fixture(t, options);
  const session = await f.signIn();
  assert.equal((await f.call("arcgis/logout", {})).status, 403);
  assert.equal((await f.call("arcgis/logout", {}, { "X-Studio-CSRF": session.value.csrf })).status, 200);
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  await f.signIn();
  options.noRole = true;
  const revoked = await f.call("arcgis/session");
  assert.equal(revoked.value.signedIn, false);
  assert.match(revoked.value.message, /publishing permission/);
  options.noRole = false;
  await f.signIn();
  options.mismatch = true;
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
  options.mismatch = false;
  await f.signIn();
  f.advance(300001);
  assert.equal((await f.call("arcgis/session")).value.signedIn, false);
});
test("restoration transport errors are explicit, not a successful or anonymous session", async t => {
  const options = {};
  const f = await fixture(t, options);
  await f.signIn();
  options.identityNetwork = true;
  assert.equal((await f.call("arcgis/session")).status, 502);
  options.identityNetwork = false;
  assert.equal((await f.call("arcgis/session")).value.signedIn, true);
});
test("OAuth and unsupported destinations never accept Basic credentials; rate limits and public descriptors remain bounded", async t => {
  const f = await fixture(t);
  for (const id of ["arcgis", "native", "unsupported"])
    assert.equal((await f.call(`${id}/login`, { username: "fixture-user", password: "fixture-password" })).status, 409);
  assert.equal((await f.call("unsupported/oauth-start", {})).status, 409);
  assert.equal((await f.call("basic/oauth-start", {})).status, 409);
  assert.equal(f.calls.length, 0);
  const basic = await f.call("basic/login", { username: "fixture-user", password: "fixture-password" });
  assert.equal(basic.status, 200);
  const config = await f.call("config");
  assert.equal(config.value.targets[1].authentication.callbackUrl, `${publicOrigin}/api/geoportal/oauth-callback`);
  assert.doesNotMatch(config.text, /fixture-password|fixture-provider-token/);
  for (let index = 0; index < 8; index++) await f.start();
  assert.equal((await f.call("arcgis/oauth-start", {})).status, 429);
});
test("one stable callback routes only to its browser-bound destination, allowing provider client reuse", async t => {
  const f = await fixture(t);
  const flow = await f.start();
  const params = new URLSearchParams({ state: flow.url.searchParams.get("state"), code: "fixture-code" });
  assert.equal((await f.call(`oauth-callback?${params}`, undefined, { Cookie: "" })).status, 400);
  assert.equal((await f.call("oauth-callback?state=unknown&code=fixture-code")).status, 400);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.call(`oauth-callback?${params}`)).status, 303);
  assert.equal((await f.call("arcgis/oauth-status", { requestId: flow.requestId })).value.signedIn, true);
  assert.equal((await f.call("native/session")).value.signedIn, false);
  assert.equal((await f.call(`oauth-callback?${params}`)).status, 400);
});
test("destination discovery trusts no remote client ID and reuses only this Studio's same-provider registration", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push(url);
    assert.equal(url, "https://new.example.test/geoportal/rest/geoportal");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers.Cookie, undefined);
    return Response.json({ version: "4.0.0", arcgisOAuth: { portalUrl: portal, appId: "never-copy-geoportal-client" } });
  };
  const found = await discoverAuthentication("https://new.example.test/geoportal", settings().targets, fetcher);
  assert.deepEqual(found.authentication, { method: "arcgis-oauth", portalUrl: portal, clientId: "studio-public-client" });
  const unknown = await discoverAuthentication("https://new.example.test/geoportal", [], fetcher);
  assert.equal(unknown.authentication.clientId, undefined);
  assert.match(unknown.message, /needs a separate Studio/);
  assert.equal(calls.length, 2, "Discovery never contacts the advertised identity provider");
  await assert.rejects(discoverAuthentication("https://new.example.test/geoportal",
    [...settings().targets, { authentication: { method: "arcgis-oauth", portalUrl: portal, clientId: "conflicting-client" } }], fetcher),
  /conflicting client/);
});
test("discovery fails closed for ambiguous metadata, unsafe providers, network failures and oversized responses", async () => {
  const target = "https://new.example.test/geoportal";
  const unadvertised = await discoverAuthentication(target, [], async () => Response.json({ version: "4.0.0" }));
  assert.equal(unadvertised.authentication.method, "unsupported");
  const basic = await discoverAuthentication(target, [], async () => new Response("", {
    status: 401, headers: { "www-authenticate": 'Basic realm="Geoportal"' }
  }));
  assert.equal(basic.authentication.method, "basic");
  for (const fetcher of [
    async () => Response.json({ version: "4.0.0", arcgisOAuth: { portalUrl: "http://unsafe.test" } }),
    async () => new Response("x".repeat(65537)),
    async () => new Response("<html>sign in</html>"),
    async () => { throw new Error("transport"); }
  ]) await assert.rejects(discoverAuthentication(target, [], fetcher), /invalid ArcGIS provider|Could not read/);
});

test("stored ArcGIS refresh credentials renew access and rotate the refresh token daily", async () => {
  const { refreshArcGISAuthorization } = await import("../server/geoportal-auth.mjs");
  const calls = [];
  const fetcher = async (url, init) => {
    const body = new URLSearchParams(init.body); calls.push(body.get("grant_type"));
    const value = body.get("grant_type") === "exchange_refresh_token" ? { refresh_token: "new-refresh-token" }
      : { access_token: "access-token", expires_in: 1800 };
    return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  };
  let time = 1_000_000_000;
  const refresh = { token: "old-refresh-token", portalUrl: "https://portal.example.test/portal", clientId: "client",
    redirectUri: "https://studio.example.test/api/geoportal/oauth-callback", issuedAt: time };
  let result = await refreshArcGISAuthorization(refresh, { fetch: fetcher, now: () => time });
  assert.equal(result.updated, null); assert.match(result.authorization.value, /^Bearer access-token$/);
  assert.deepEqual(calls, ["refresh_token"]);
  time += 25 * 3600000;
  result = await refreshArcGISAuthorization(refresh, { fetch: fetcher, now: () => time });
  assert.equal(result.updated.token, "new-refresh-token"); assert.equal(result.updated.issuedAt, time);
  assert.deepEqual(calls, ["refresh_token", "exchange_refresh_token", "refresh_token"]);
});

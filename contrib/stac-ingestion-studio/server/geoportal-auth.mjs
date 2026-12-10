import { createHash, randomBytes } from "node:crypto";
import { isObject } from "../src/domain.ts";

const flowLifetime = 5 * 60000;
const random = () => randomBytes(32).toString("base64url");
export class AuthenticationError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class StudioSessionRequired extends AuthenticationError {
  constructor(message) { super(401, message); }
}
export function validateAuthentication(input) {
  if (input === undefined) return { method: "basic" };
  if (!isObject(input) || !["basic", "arcgis-oauth", "geoportal-oauth", "unsupported"].includes(input.method))
    throw new Error("Choose Basic, ArcGIS OAuth, Geoportal OAuth or unsupported authentication.");
  const allowed = input.method === "arcgis-oauth" ? ["method", "clientId", "portalUrl"]
    : input.method === "geoportal-oauth" ? ["method", "clientId"] : ["method"];
  if (Object.keys(input).some(key => !allowed.includes(key)))
    throw new Error("Authentication settings contain unsupported fields. Do not supply passwords, secrets or custom token endpoints.");
  const auth = { method: input.method };
  if (input.method.endsWith("-oauth")) {
    if (typeof input.clientId !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(input.clientId))
      throw new Error("Browser sign-in requires a separately registered Studio public OAuth client ID.");
    auth.clientId = input.clientId;
  }
  if (input.method === "arcgis-oauth") {
    let portal;
    try { portal = new URL(input.portalUrl); } catch { throw new Error("Enter an HTTPS ArcGIS organization or Enterprise Portal URL."); }
    if (portal.protocol !== "https:" || portal.username || portal.password || portal.search || portal.hash
      || !/^\/[A-Za-z0-9/_-]*$/.test(portal.pathname) || /\/(?:sharing|rest|oauth2)(?:\/|$)/.test(portal.pathname))
      throw new Error("Use the HTTPS ArcGIS organization or Portal root, not a sharing/rest endpoint.");
    auth.portalUrl = portal.href.replace(/\/+$/, "");
  }
  return auth;
}
// Studio may be reverse-proxied under a path prefix (e.g. "/studio"); every externally
// reachable OAuth URL must include it, or the identity provider's browser redirect never
// reaches this app. Mirrors the derivation in mcp-oauth.mjs.
export function resolveAppPath(publicOrigin, publicAppUrl) {
  const appUrl = new URL(publicAppUrl || `${publicOrigin}/`);
  if (appUrl.origin !== publicOrigin || appUrl.protocol !== "https:" || appUrl.search || appUrl.hash
    || !appUrl.pathname.startsWith("/") || appUrl.pathname.includes("//"))
    throw new Error("Studio's public app URL must be an HTTPS path on its configured origin.");
  const pathname = appUrl.pathname.endsWith("/") ? appUrl.pathname : `${appUrl.pathname}/`;
  return pathname === "/" ? "" : pathname.slice(0, -1);
}
export function authenticationDescriptor(target, publicOrigin, appPath = "") {
  const auth = target.authentication || { method: "basic" };
  return { ...auth, ...(auth.method.endsWith("-oauth") ? {
    callbackUrl: `${publicOrigin}${appPath}/api/geoportal/oauth-callback`
  } : {}) };
}
export async function discoverAuthentication(target, targets, fetcher = fetch) {
  let response, value;
  try {
    response = await fetcher(`${target}/rest/geoportal`, {
      method: "GET", headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10000)
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing body");
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        size += chunk.byteLength;
        if (size > 65536) { await reader.cancel(); throw new Error("Oversized discovery"); }
        chunks.push(chunk);
      }
    } finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString("utf8");
    if (response.status === 401 && /^Basic(?:\s|$)/i.test(response.headers.get("www-authenticate") || ""))
      return { authentication: { method: "basic" }, message: "This endpoint advertises Basic API authentication. Confirm that this is the intended sign-in method." };
    value = JSON.parse(text);
    if (!response.ok || !isObject(value) || typeof value.version !== "string") throw new Error("Not a Geoportal description");
  } catch {
    throw new AuthenticationError(502, "Could not read this Geoportal's public authentication metadata. No credentials were sent and redirects were not followed. Confirm the application URL and configure the method explicitly.");
  }
  if (isObject(value.arcgisOAuth) && typeof value.arcgisOAuth.portalUrl === "string") {
    let provider;
    try { provider = validateAuthentication({ method: "arcgis-oauth", portalUrl: value.arcgisOAuth.portalUrl, clientId: "validation-only" }).portalUrl; }
    catch { throw new AuthenticationError(502, "Geoportal advertised an invalid ArcGIS provider URL. No provider was contacted."); }
    const registered = targets.filter(entry => entry.authentication?.method === "arcgis-oauth"
      && entry.authentication.portalUrl === provider).map(entry => entry.authentication.clientId);
    const clients = [...new Set(registered)];
    if (clients.length > 1)
      throw new AuthenticationError(409, "Studio has conflicting client registrations for this provider. An administrator must reconcile them before adding another destination.");
    return { authentication: { method: "arcgis-oauth", portalUrl: provider, ...(clients[0] ? { clientId: clients[0] } : {}) },
      message: clients[0] ? "ArcGIS sign-in detected. Reusing this Studio's configured registration for the same provider; review the destination and provider before saving."
        : "ArcGIS sign-in detected. This provider needs a separate Studio public client registration. The Geoportal's own client ID was not copied." };
  }
  return { authentication: { method: "unsupported" },
    message: "Geoportal did not advertise an ArcGIS provider or a Basic API challenge. Configure its verified native OAuth or Basic API method explicitly; absence of metadata is not evidence that passwords are supported." };
}
function cookie(req, name) {
  return (req.headers.cookie || "").split(";").map(value => value.trim())
    .find(value => value.startsWith(name + "="))?.slice(name.length + 1);
}
export async function providerJson(fetcher, url, fields, label, authorization) {
  let response;
  try {
    response = await fetcher(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded",
        ...(authorization ? { Authorization: authorization } : {}) },
      body: new URLSearchParams(fields).toString() });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty response");
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65536) { await reader.cancel(); throw new Error("Oversized response"); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok || !isObject(data) || data.error) throw new Error("Rejected response");
    return data;
  } catch {
    throw new AuthenticationError(502, `${label} failed. Check this destination's authentication method, Studio client registration and callback URL. No credentials were retried or logged.`);
  }
}
function tokenResult(data, now, label, requireBearer = false) {
  if (typeof data.access_token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(data.access_token)
    || data.access_token.length > 16384 || typeof data.expires_in !== "number"
    || !Number.isFinite(data.expires_in) || data.expires_in <= 0
    || (requireBearer || data.token_type !== undefined) && String(data.token_type).toLowerCase() !== "bearer")
    throw new AuthenticationError(502, `${label} did not return a usable, expiring bearer credential.`);
  return { value: `Bearer ${data.access_token}`, expires: now + Math.min(data.expires_in * 1000, 30 * 60000) };
}

export async function exchangeArcGISAuthorization(config, authorization, username, { fetch: fetcher, now, identity }) {
  if (!Number.isFinite(authorization.expires) || authorization.expires <= now()
    || !authorization.value.startsWith("Bearer "))
    throw new StudioSessionRequired("The ArcGIS session expired. Sign in to Studio again.");
  const issuedAt = now();
  const receiver = await providerJson(fetcher, `${config.target}/auth/arcgis`,
    { arcgis_token: authorization.value.slice("Bearer ".length) }, "Geoportal ArcGIS token exchange");
  const credential = tokenResult(receiver, issuedAt, "Geoportal");
  credential.expires = Math.min(authorization.expires, credential.expires);
  if (authorization.refresh) credential.refresh = authorization.refresh;
  const user = await identity(credential, true);
  if (credential.expires <= now())
    throw new AuthenticationError(401, "The Geoportal session expired while connecting. Check sign-in again.");
  if (user.username !== username)
    throw new AuthenticationError(403, "Geoportal returned a different identity from the ArcGIS provider. Sign-in was refused.");
  return { user, authorization: credential };
}

// Unattended ArcGIS access from a stored refresh token; rotates the refresh token daily.
export async function refreshArcGISAuthorization(refresh, { fetch: fetcher, now }) {
  const base = `${refresh.portalUrl}/sharing/rest/oauth2/token`;
  let updated = null;
  if (now() - refresh.issuedAt > 24 * 3600000) {
    const data = await providerJson(fetcher, base, { grant_type: "exchange_refresh_token", client_id: refresh.clientId,
      redirect_uri: refresh.redirectUri, refresh_token: refresh.token, f: "json" }, "ArcGIS publisher credential renewal");
    if (typeof data.refresh_token !== "string" || !/^[A-Za-z0-9._~+/-]{8,4096}=*$/.test(data.refresh_token))
      throw new AuthenticationError(401, "ArcGIS did not renew the stored publisher credential. Authorize automatic updates again.");
    updated = { ...refresh, token: data.refresh_token, issuedAt: now() };
  }
  const issuedAt = now();
  const data = await providerJson(fetcher, base, { grant_type: "refresh_token", client_id: refresh.clientId,
    refresh_token: (updated || refresh).token, f: "json" }, "ArcGIS publisher sign-in");
  return { authorization: tokenResult(data, issuedAt, "ArcGIS"), updated };
}

// Credentials and PKCE verifiers remain server-side; only a bound browser can claim a completed flow.
export function createBrowserAuthentication(config, { fetch: fetcher, now, identity, createSession, limit,
  verifyArcGISIdentity, context = () => undefined,
  callbackPath = "/api/geoportal/oauth-callback", returnPath = `/api/geoportal/${config.id}/oauth-return` }) {
  const auth = config.authentication || { method: "basic" };
  const name = `__Host-studio-oauth-${config.id}`;
  const appPath = config.appPath || "";
  const callback = `${config.publicOrigin}${appPath}${callbackPath}`;
  const returnLocation = `${appPath}${returnPath}`;
  const base = auth.method === "arcgis-oauth" ? `${auth.portalUrl}/sharing/rest/oauth2` : `${config.target}/oauth2`;
  const flows = new Map();
  function sweep() {
    for (const [id, flow] of flows) if (flow.expires <= now()) flows.delete(id);
  }
  function find(req, requestId) {
    sweep();
    const flow = flows.get(cookie(req, name));
    if (!flow || requestId !== undefined && (requestId !== flow.requestId || flow.context !== context(req)))
      throw new AuthenticationError(410, "Browser sign-in expired or was cancelled. Start sign-in again; your draft is unchanged.");
    return flow;
  }
  function setCookie(res, value, age) {
    res.setHeader("Set-Cookie", `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`);
  }
  function available() {
    if (!auth.method.endsWith("-oauth"))
      throw new AuthenticationError(409, "Browser sign-in is not configured for this destination. No password fallback was attempted.");
  }
  return {
    close() { flows.clear(); },
    sweep,
    matchesCallback(req, url) {
      sweep();
      const flow = flows.get(cookie(req, name));
      return !!flow && url.searchParams.getAll("state").length === 1 && url.searchParams.get("state") === flow.state;
    },
    pending(req) {
      sweep();
      const flow = flows.get(cookie(req, name));
      return flow && flow.context === context(req) ? { pending: true, requestId: flow.requestId } : { pending: false };
    },
    start(req, res) {
      available(); limit(req); sweep();
      if (flows.size >= 100) throw new AuthenticationError(429, "Too many browser sign-ins. Wait five minutes.");
      flows.delete(cookie(req, name));
      const id = random(), flow = { requestId: random(), state: random(), verifier: random(),
        expires: now() + flowLifetime, status: "pending", context: context(req) };
      flows.set(id, flow);
      setCookie(res, id, 300);
      const url = new URL(`${base}/authorize`);
      url.search = new URLSearchParams({ client_id: auth.clientId, response_type: "code",
        redirect_uri: callback, state: flow.state, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
        ...(auth.method === "geoportal-oauth" ? { scope: "openid" } : {}) }).toString();
      return { requestId: flow.requestId, authorizeUrl: url.href };
    },
    cancel(req, res, requestId) {
      const flow = find(req, requestId);
      flows.delete(cookie(req, name));
      flow.status = "cancelled";
      setCookie(res, "", 0);
      return { cancelled: true };
    },
    status(req, res, requestId) {
      const flow = find(req, requestId);
      if (flow.status === "failed") throw new AuthenticationError(flow.errorStatus, flow.error);
      if (flow.status !== "ready") return { pending: true };
      flows.delete(cookie(req, name));
      if (flow.authorization.expires <= now())
        throw new AuthenticationError(401, "The provider credential expired. Start sign-in again.");
      // Session creation happens on the original Studio tab's response, never a cross-site callback.
      return { signedIn: true, ...createSession(req, res, flow.user, flow.authorization) };
    },
    async callback(req, res, url) {
      available();
      const flow = find(req);
      if (flow.status !== "pending" || url.searchParams.getAll("state").length !== 1
        || url.searchParams.get("state") !== flow.state)
        throw new AuthenticationError(400, "Invalid or already-used browser sign-in callback.");
      flow.status = "exchanging";
      const ensureCurrent = () => {
        if (find(req) !== flow || flow.status !== "exchanging")
          throw new AuthenticationError(410, "Browser sign-in was cancelled.");
      };
      try {
        const code = url.searchParams.get("code");
        if (url.searchParams.has("error")) throw new AuthenticationError(401, "Provider sign-in was cancelled or denied. Your draft is unchanged.");
        if (!code || code.length > 4096 || url.searchParams.getAll("code").length !== 1
          || url.searchParams.has("access_token"))
          throw new AuthenticationError(400, "The provider returned an invalid authorization-code callback.");
        const issuedAt = now();
        const data = await providerJson(fetcher, `${base}/token`, { grant_type: "authorization_code",
          client_id: auth.clientId, redirect_uri: callback, code, code_verifier: flow.verifier,
          ...(auth.method === "arcgis-oauth" ? { f: "json" } : {}) }, "OAuth code exchange");
        ensureCurrent();
        let authorization = tokenResult(data, issuedAt, "OAuth provider", auth.method === "geoportal-oauth");
        // Kept in server memory only; persisted solely when the user approves an automatic source.
        if (auth.method === "arcgis-oauth" && typeof data.refresh_token === "string"
          && /^[A-Za-z0-9._~+/-]{8,4096}=*$/.test(data.refresh_token))
          authorization.refresh = { token: data.refresh_token, portalUrl: auth.portalUrl, clientId: auth.clientId,
            redirectUri: callback, issuedAt };
        let expectedUsername, verifiedUser;
        if (auth.method === "arcgis-oauth") {
          const user = await providerJson(fetcher, `${auth.portalUrl}/sharing/rest/community/self`,
            { f: "json" }, "ArcGIS identity verification", authorization.value);
          ensureCurrent();
          if (typeof user.username !== "string" || !user.username || user.username.length > 200)
            throw new AuthenticationError(401, "ArcGIS did not verify an account identity.");
          expectedUsername = user.username;
          if (verifyArcGISIdentity) verifiedUser = await verifyArcGISIdentity(user, authorization);
          else {
            const exchanged = await exchangeArcGISAuthorization(config, authorization, expectedUsername,
              { fetch: fetcher, now, identity });
            ensureCurrent();
            authorization = exchanged.authorization;
            verifiedUser = exchanged.user;
          }
        }
        const user = verifiedUser || await identity(authorization, true);
        if (expectedUsername && user.username !== expectedUsername)
          throw new AuthenticationError(403, "Geoportal returned a different identity from the ArcGIS provider. Sign-in was refused.");
        ensureCurrent();
        flow.user = user; flow.authorization = authorization; flow.status = "ready";
      } catch (error) {
        flow.status = "failed";
        flow.errorStatus = error.status || 502;
        flow.error = error.status ? error.message : "Browser sign-in failed. No provider response or credential was logged.";
      } finally { delete flow.verifier; }
      res.writeHead(303, { Location: returnLocation,
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      res.end();
    },
    returned(res) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
      res.end("<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Return to Studio</title><body><h1>Return to Studio</h1><p>Close this sign-in tab and return to your original Studio tab to see the verified result. Your imagery draft has not changed.</p></body></html>");
    }
  };
}

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const resourcePath = "/api/mcp";
const scope = "studio:automation";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const random = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");

function validateRedirect(value) {
  if (typeof value !== "string" || value.length > 2000) throw new Error("Invalid redirect URI.");
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid redirect URI."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.hash || !(url.protocol === "https:" || url.protocol === "http:" && loopback))
    throw new Error("Redirect URIs must use HTTPS or a loopback HTTP address.");
  return value;
}

function validateClient(value) {
  if (!value || typeof value.client_id !== "string" || !/^[A-Za-z0-9_-]{32,64}$/.test(value.client_id)
    || !Array.isArray(value.redirect_uris) || value.redirect_uris.length < 1 || value.redirect_uris.length > 10)
    throw new Error("Invalid MCP OAuth client registry.");
  const redirectUris = value.redirect_uris.map(validateRedirect);
  if (new Set(redirectUris).size !== redirectUris.length) throw new Error("Duplicate redirect URI.");
  return { client_id: value.client_id,
    client_name: typeof value.client_name === "string" ? value.client_name.slice(0, 100) : "MCP client",
    redirect_uris: redirectUris };
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(value));
}

async function readForm(req) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers["content-type"] || ""))
    throw Object.assign(new Error("Use application/x-www-form-urlencoded."), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw Object.assign(new Error("OAuth request exceeds 16 KiB."), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || ""))
    throw Object.assign(new Error("Use application/json."), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw Object.assign(new Error("OAuth request exceeds 16 KiB."), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Invalid JSON request."), { status: 400 }); }
}

export function createMcpOAuth({ identity, publicOrigin, publicAppUrl, clientFile = resolve(".studio-mcp-clients.json"), now = Date.now }) {
  const clients = new Map(), requests = new Map(), codes = new Map(), tokens = new Map(), attempts = new Map();
  const file = resolve(clientFile);
  const appUrl = new URL(publicAppUrl || `${publicOrigin}/`);
  if (appUrl.origin !== publicOrigin || appUrl.protocol !== "https:" || appUrl.search || appUrl.hash
    || !appUrl.pathname.startsWith("/") || appUrl.pathname.includes("//"))
    throw new Error("Studio's public app URL must be an HTTPS path on its configured origin.");
  appUrl.search = "";
  appUrl.pathname = appUrl.pathname.endsWith("/") ? appUrl.pathname : `${appUrl.pathname}/`;
  const appPath = appUrl.pathname === "/" ? "" : appUrl.pathname.slice(0, -1);
  const issuer = `${publicOrigin}${appPath}`;
  const publicUrl = path => new URL(path.replace(/^\/+/, ""), appUrl).href;
  const resourceUrl = publicUrl(resourcePath);
  const resourceMetadataUrl = publicUrl(".well-known/oauth-protected-resource/api/mcp");
  let loading, writing;

  async function load() {
    if (!loading) loading = (async () => {
      try {
        const saved = JSON.parse(await readFile(file, "utf8"));
        if (saved.version !== 1 || !Array.isArray(saved.clients) || saved.clients.length > 1000)
          throw new Error("Invalid MCP OAuth client registry.");
        for (const raw of saved.clients) {
          const client = validateClient(raw);
          if (clients.has(client.client_id)) throw new Error("Duplicate MCP OAuth client.");
          clients.set(client.client_id, client);
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    })();
    return loading;
  }

  async function saveClients() {
    await load();
    while (writing) await writing;
    writing = (async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${random()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, clients: [...clients.values()] }) + "\n",
          { flag: "wx", mode: 0o600 });
        await rename(temporary, file);
      } finally { await rm(temporary, { force: true }); }
    })();
    try { await writing; } finally { writing = null; }
  }

  function sweep() {
    for (const [id, request] of requests) if (request.expires <= now()) requests.delete(id);
    for (const [code, entry] of codes) if (entry.expires <= now()) codes.delete(code);
    for (const [token, entry] of tokens) if (entry.expires <= now()) tokens.delete(token);
    for (const [ip, times] of attempts) {
      const recent = times.filter(time => time > now() - 60000);
      if (recent.length) attempts.set(ip, recent); else attempts.delete(ip);
    }
  }

  function rateLimit(req) {
    sweep();
    const ip = req.socket?.remoteAddress || "unknown";
    const recent = attempts.get(ip) || [];
    if (recent.length >= 10 || [...attempts.values()].reduce((sum, entries) => sum + entries.length, 0) >= 100)
      throw Object.assign(new Error("Too many OAuth client registrations. Wait a minute."), { status: 429 });
    attempts.set(ip, [...recent, now()]);
  }

  function resourceMetadata() {
    return { resource: resourceUrl, authorization_servers: [issuer],
      bearer_methods_supported: ["header"], scopes_supported: [scope] };
  }

  function serverMetadata() {
    return { issuer, authorization_endpoint: publicUrl("/api/mcp/oauth/authorize"),
      token_endpoint: publicUrl("/api/mcp/oauth/token"),
      registration_endpoint: publicUrl("/api/mcp/oauth/register"),
      response_types_supported: ["code"], response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code"], token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"], scopes_supported: [scope] };
  }

  async function register(req, res) {
    rateLimit(req);
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." }, { Allow: "POST" });
    const input = await readJson(req);
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["client_name", "redirect_uris", "grant_types", "response_types", "token_endpoint_auth_method"].includes(key))
      || !Array.isArray(input.redirect_uris) || input.grant_types && (input.grant_types.length !== 1 || input.grant_types[0] !== "authorization_code")
      || input.response_types && (input.response_types.length !== 1 || input.response_types[0] !== "code")
      || input.token_endpoint_auth_method && input.token_endpoint_auth_method !== "none")
      return json(res, 400, { error: "Unsupported MCP OAuth client registration." });
    const client = validateClient({ client_id: random(), client_name: input.client_name, redirect_uris: input.redirect_uris });
    await load();
    if (clients.size >= 1000) return json(res, 429, { error: "The MCP client registry is full." });
    clients.set(client.client_id, client);
    await saveClients();
    json(res, 201, { ...client, client_id_issued_at: Math.floor(now() / 1000),
      grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" });
  }

  async function authorize(req, res, url) {
    await load();
    const p = url.searchParams;
    for (const key of ["client_id", "redirect_uri", "response_type", "state", "code_challenge",
      "code_challenge_method", "resource"])
      if (p.getAll(key).length !== 1)
        return json(res, 400, { error: "invalid_request", error_description: "MCP OAuth authorization parameters are invalid." });
    if (p.has("scope") && p.getAll("scope").length !== 1)
      return json(res, 400, { error: "invalid_request", error_description: "MCP OAuth authorization parameters are invalid." });
    const client = clients.get(p.get("client_id"));
    let redirect;
    try { redirect = validateRedirect(p.get("redirect_uri")); } catch {}
    const state = p.get("state"), challenge = p.get("code_challenge");
    if (!client || !redirect || !client.redirect_uris.includes(redirect) || p.get("response_type") !== "code"
      || !state || state.length > 512 || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)
      || p.get("code_challenge_method") !== "S256" || p.get("resource") !== resourceUrl
      || (p.get("scope") ?? scope) !== scope)
      return json(res, 400, { error: "invalid_request", error_description: "MCP OAuth authorization parameters are invalid." });
    if (requests.size >= 100) return json(res, 429, { error: "temporarily_unavailable" });
    const id = random();
    requests.set(id, { clientId: client.client_id, redirect, state, challenge, scope, expires: now() + 5 * 60000 });
    res.writeHead(303, { Location: `${appUrl.href}?mcp_authorize=${encodeURIComponent(id)}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    res.end();
  }

  async function requestDetails(req, res, url) {
    await load();
    const id = url.searchParams.get("id"), request = requests.get(id);
    if (!request || request.expires <= now()) return json(res, 404, { error: "Authorization request expired." });
    const client = clients.get(request.clientId);
    json(res, 200, { clientName: client?.client_name || "MCP client", scope: request.scope,
      resource: resourceUrl, expiresAt: new Date(request.expires).toISOString() });
  }

  async function approve(req, res, allowed) {
    if (req.method !== "POST" || req.headers.origin !== publicOrigin)
      return json(res, 403, { error: "Use the Studio authorization page." });
    const session = await identity.authorize(req);
    if (req.headers["x-studio-session-csrf"] !== session.csrf)
      return json(res, 403, { error: "Your Studio session changed. Refresh and try again." });
    const input = await readJson(req);
    if (!input || typeof input.transactionId !== "string" || typeof input.confirm !== "boolean")
      return json(res, 400, { error: "Invalid authorization decision." });
    const request = requests.get(input.transactionId);
    if (!request || request.expires <= now()) return json(res, 410, { error: "Authorization request expired. Reconnect the MCP client." });
    if (!allowed) {
      requests.delete(input.transactionId);
      const redirect = new URL(request.redirect);
      redirect.searchParams.set("error", "access_denied");
      redirect.searchParams.set("state", request.state);
      return json(res, 200, { redirectUrl: redirect.href });
    }
    if (!input.confirm) return json(res, 400, { error: "Confirm the requested MCP authorization." });
    const credential = await identity.oauthCredential(req);
    if (!credential || credential.username !== session.username)
      return json(res, 401, { error: "Your ArcGIS identity could not be verified. Sign in again." });
    sweep();
    if (codes.size >= 100) return json(res, 429, { error: "Too many pending MCP authorizations. Try again shortly." });
    const code = random();
    codes.set(digest(code), { request, credential, expires: now() + 120000 });
    requests.delete(input.transactionId);
    const redirect = new URL(request.redirect);
    redirect.searchParams.set("code", code);
    redirect.searchParams.set("state", request.state);
    json(res, 200, { redirectUrl: redirect.href });
  }

  async function token(req, res) {
    if (req.method !== "POST") return json(res, 405, { error: "Use POST." }, { Allow: "POST" });
    const form = await readForm(req);
    const code = form.get("code"), clientId = form.get("client_id"), redirect = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (["grant_type", "code", "client_id", "redirect_uri", "resource", "code_verifier"]
      .some(key => form.getAll(key).length !== 1)
      || form.get("grant_type") !== "authorization_code" || !code || !clientId || !redirect
      || form.get("resource") !== resourceUrl
      || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
      return json(res, 400, { error: "invalid_request" });
    sweep();
    if (tokens.size >= 1000) return json(res, 429, { error: "Too many active MCP tokens. Try again shortly." });
    const key = digest(code), entry = codes.get(key);
    codes.delete(key);
    if (!entry || entry.expires <= now() || entry.request.clientId !== clientId || entry.request.redirect !== redirect
      || createHash("sha256").update(verifier).digest("base64url") !== entry.request.challenge)
      return json(res, 400, { error: "invalid_grant" });
    const expires = Math.floor(Math.max(0, entry.credential.expires - now()) / 1000);
    if (!expires) return json(res, 400, { error: "invalid_grant" });
    const accessToken = random();
    tokens.set(digest(accessToken), { credential: entry.credential, expires: now() + expires * 1000 });
    json(res, 200, { access_token: accessToken, token_type: "Bearer", expires_in: expires, scope });
  }

  async function authenticate(token) {
    await load();
    sweep();
    if (typeof token !== "string" || token.length > 16384) return null;
    return tokens.get(digest(token))?.credential || null;
  }

  async function handle(req, res, url) {
    const path = url.pathname;
    try {
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/api/mcp") {
        json(res, 200, resourceMetadata());
        return true;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        json(res, 200, serverMetadata());
        return true;
      }
      if (path === "/api/mcp/oauth/register") {
        await register(req, res);
        return true;
      }
      if (path === "/api/mcp/oauth/authorize") {
        if (req.method !== "GET") json(res, 405, { error: "Use GET." }, { Allow: "GET" });
        else await authorize(req, res, url);
        return true;
      }
      if (path === "/api/mcp/oauth/request") {
        if (req.method !== "GET") json(res, 405, { error: "Use GET." }, { Allow: "GET" });
        else await requestDetails(req, res, url);
        return true;
      }
      if (path === "/api/mcp/oauth/approve") {
        await approve(req, res, true);
        return true;
      }
      if (path === "/api/mcp/oauth/deny") {
        await approve(req, res, false);
        return true;
      }
      if (path === "/api/mcp/oauth/token") {
        await token(req, res);
        return true;
      }
      return false;
    } catch (error) {
      json(res, error.status || 500, { error: error.status ? error.message : "OAuth request could not be completed." });
      return true;
    }
  }

  return { handle, authenticate, resourceMetadata, resourceMetadataUrl, serverMetadata };
}

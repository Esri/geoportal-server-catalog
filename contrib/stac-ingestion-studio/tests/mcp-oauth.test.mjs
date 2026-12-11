import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createMcpOAuth } from "../server/mcp-oauth.mjs";
import { vaultDocument } from "../server/document-store.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";

const origin = "https://studio.example.test";

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "studio-mcp-oauth-test-"));
  let time = Date.now();
  const credential = { username: "member", orgId: "organization-1", expires: time + 3600000,
    authorization: { value: "arcgis-oauth-token", expires: time + 3600000 } };
  const identity = {
    async authorize() { return { csrf: "studio-csrf", username: credential.username }; },
    async oauthCredential() { return credential; }
  };
  const oauth = createMcpOAuth({ identity, publicOrigin: origin, publicAppUrl: options.publicAppUrl,
    clientFile: join(directory, "clients.json"), store: options.store, now: () => time });
  const clientFile = join(directory, "clients.json");
  const server = createServer(async (req, res) => { await oauth.handle(req, res, new URL(req.url, origin)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function json(path, value, headers = {}) {
    const response = await fetch(base + path, { method: value === undefined ? "GET" : "POST", redirect: "manual",
      headers: { ...(value === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, value: text ? JSON.parse(text) : null };
  }
  return { json, base, clientFile, oauth, credential, advance: ms => { time += ms; } };
}

async function register(f, redirectUri = "http://127.0.0.1:49152/callback") {
  const response = await f.json("/api/mcp/oauth/register", { client_name: "Test MCP", redirect_uris: [redirectUri],
    grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" });
  assert.equal(response.status, 201);
  return response.value;
}

async function authorize(f, client, redirectUri = client.redirect_uris[0]) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirectUri,
    response_type: "code", state: "state-value", code_challenge: challenge,
    code_challenge_method: "S256", resource: f.oauth.resourceMetadata().resource, scope: "studio:automation" });
  const response = await f.json(`/api/mcp/oauth/authorize?${query}`);
  return { response, verifier };
}

test("registered MCP clients persist in the encrypted vault, not in a file", async t => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const store = vaultDocument(vault, "mcp_clients");
  const first = await fixture(t, { store });
  const client = await register(first);
  const sealed = await engine.get("mcp_clients", "document");
  assert.match(sealed, /^v1\./);
  assert.ok(!sealed.includes(client.client_id));
  await assert.rejects(readFile(first.clientFile), { code: "ENOENT" });
  const restarted = await fixture(t, { store });
  assert.equal((await authorize(restarted, client)).response.status, 303, "a new instance recognizes the saved client");
  assert.equal((await authorize(restarted, { ...client, client_id: "unregistered" })).response.status, 400);
  const empty = await fixture(t, { store: vaultDocument(createVault({ master: randomBytes(32), engine: createMemoryEngine() }), "mcp_clients") });
  assert.equal((await authorize(empty, client)).response.status, 400);
});

test("MCP OAuth persists a registered client and enforces exact redirect binding, PKCE, resource and single-use codes", async t => {
  const f = await fixture(t, { publicAppUrl: `${origin}/studio/` });
  const client = await register(f);
  const registry = JSON.parse(await readFile(f.clientFile, "utf8"));
  assert.equal(registry.clients[0].client_id, client.client_id);

  const badRedirect = await authorize(f, client, "http://127.0.0.1:49152/other");
  assert.equal(badRedirect.response.status, 400);
  const { response, verifier } = await authorize(f, client);
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin, origin);
  assert.equal(location.pathname, "/studio/");
  const transactionId = location.searchParams.get("mcp_authorize");
  assert.ok(transactionId);
  const request = await f.json(`/api/mcp/oauth/request?id=${encodeURIComponent(transactionId)}`);
  assert.equal(request.value.clientName, "Test MCP");
  assert.equal(request.value.scope, "studio:automation");
  const approved = await f.json("/api/mcp/oauth/approve", { transactionId, confirm: true },
    { Origin: origin, "X-Studio-Session-CSRF": "studio-csrf" });
  assert.equal(approved.status, 200);
  const callback = new URL(approved.value.redirectUrl);
  assert.equal(callback.searchParams.get("state"), "state-value");
  const code = callback.searchParams.get("code");
  assert.ok(code);
  const form = new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id,
    redirect_uri: client.redirect_uris[0], code, code_verifier: verifier,
    resource: f.oauth.resourceMetadata().resource });
  const tokenResponse = await fetch(f.base + "/api/mcp/oauth/token", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json();
  assert.equal(token.token_type, "Bearer");
  assert.equal(token.scope, "studio:automation");
  assert.deepEqual(await f.oauth.authenticate(token.access_token), f.credential);
  assert.equal(await f.oauth.authenticate("not-a-token"), null);
  const metadata = await f.json("/.well-known/oauth-authorization-server");
  assert.equal(metadata.value.issuer, `${origin}/studio`);
  assert.equal(metadata.value.authorization_endpoint, `${origin}/studio/api/mcp/oauth/authorize`);
  assert.equal(metadata.value.token_endpoint, `${origin}/studio/api/mcp/oauth/token`);
  assert.equal(metadata.value.registration_endpoint, `${origin}/studio/api/mcp/oauth/register`);
  const resourceMetadata = await f.json("/.well-known/oauth-protected-resource/api/mcp");
  assert.equal(resourceMetadata.value.resource, `${origin}/studio/api/mcp`);
  assert.deepEqual(resourceMetadata.value.authorization_servers, [`${origin}/studio`]);

  const replay = await fetch(f.base + "/api/mcp/oauth/token", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  assert.equal(replay.status, 400);

  const second = await authorize(f, client);
  assert.equal(second.response.status, 303);
  const expiredId = new URL(second.response.headers.get("location")).searchParams.get("mcp_authorize");
  f.advance(5 * 60000 + 1);
  assert.equal((await f.json(`/api/mcp/oauth/request?id=${encodeURIComponent(expiredId)}`)).status, 404);
});

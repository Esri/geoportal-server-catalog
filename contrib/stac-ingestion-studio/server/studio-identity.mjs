import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, mkdir, readdir, rm, link, rename, realpath } from "node:fs/promises";
import { resolve, dirname, join, basename, relative, isAbsolute, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AuthenticationError, StudioSessionRequired, createBrowserAuthentication, providerJson, resolveAppPath, validateAuthentication } from "./geoportal-auth.mjs";
import { fileDocument } from "./document-store.mjs";
import { VaultError } from "./vault.mjs";
import { assetGroupIds } from "../src/asset-policy.ts";

const cookieName = "__Host-studio-arcgis";
const setupCookieName = "__Host-studio-setup";
const setupCodeFile = file => file + ".setup-code.json";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const usernamePattern = /^[^\s:<>]{1,200}$/, groupPattern = /^[a-f0-9]{32}$/;
export const administratorLimit = 100;
export const identityFile = (env = process.env) => resolve(env.STUDIO_IDENTITY_CONFIG || ".studio-identity.json");
// Administrators come only from this private file: named ArcGIS accounts and one group of Studio's own ArcGIS organization.
function validateAdministrators(value) {
  const group = value?.group;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.usernames)
    || value.usernames.length > administratorLimit
    || value.usernames.some(name => typeof name !== "string" || !usernamePattern.test(name))
    || new Set(value.usernames.map(name => name.toLowerCase())).size !== value.usernames.length
    || group !== undefined && (!group || typeof group !== "object" || !groupPattern.test(group.id)
      || typeof group.title !== "string" || group.title.length > 200))
    throw new Error("Invalid Studio ArcGIS identity settings.");
  return { usernames: [...value.usernames], ...(group ? { group: { id: group.id, title: group.title } } : {}) };
}
// Publishers are the members of one ArcGIS group of Studio's own organization; the operator alone chooses it.
function validatePublishers(value) {
  const group = value?.group;
  if (!value || typeof value !== "object" || Array.isArray(value) || !group || typeof group !== "object"
    || !groupPattern.test(group.id) || typeof group.title !== "string" || group.title.length > 200)
    throw new Error("Invalid Studio ArcGIS identity settings.");
  return { group: { id: group.id, title: group.title } };
}
function validate(value) {
  if (!value || value.version !== 1 || !uuid.test(value.id)
    || typeof value.ownerUsername !== "string" || !usernamePattern.test(value.ownerUsername)
    || value.organizationId !== undefined && (typeof value.organizationId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value.organizationId)))
    throw new Error("Invalid Studio ArcGIS identity settings.");
  const authentication = validateAuthentication({ method: "arcgis-oauth", portalUrl: value.portalUrl, clientId: value.clientId });
  const administrators = value.administrators === undefined ? undefined : validateAdministrators(value.administrators);
  const publishers = value.publishers === undefined ? undefined : validatePublishers(value.publishers);
  return { version: 1, id: value.id, portalUrl: authentication.portalUrl, clientId: authentication.clientId,
    ownerUsername: value.ownerUsername, ...(value.organizationId ? { organizationId: value.organizationId } : {}),
    ...(administrators ? { administrators } : {}), ...(publishers ? { publishers } : {}) };
}
async function readConfiguration(file) {
  try { return validate(JSON.parse(await readFile(file, "utf8"))); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
const identityNamespace = "identity", identityRow = "configuration";
// With encrypted storage the whole configuration, including who may administer and publish, is sealed there. The private
// file keeps only these identifying fields, so the offline setup command can tell Studio is configured and editing the file grants nothing.
const identifying = ({ version, id, portalUrl, clientId, ownerUsername, organizationId }) =>
  ({ version, id, portalUrl, clientId, ownerUsername, organizationId });
// Encrypted storage wins whenever it holds a configuration. Before that, the file is the only copy, as in deployments
// without encrypted storage, so a damaged sealed row never falls back to the file.
async function readSaved(file, vault) {
  if (!vault) return readConfiguration(file);
  let saved;
  try { saved = await vault.get(identityNamespace, identityRow); }
  catch (error) {
    if (error instanceof VaultError)
      throw new AuthenticationError(503, "Studio's saved identity settings could not be read. Ask the operator to inspect Studio's encrypted storage.");
    throw error;
  }
  return saved === undefined ? readConfiguration(file) : validate(saved);
}
// These fields change only when the organization is bound, so saving settings normally leaves the file alone.
async function writeMarker(files, saved) {
  const marker = identifying(saved), current = await files.read().catch(() => undefined);
  if (JSON.stringify(current) !== JSON.stringify(marker)) await files.write(marker);
}
// A bound configuration saved before encrypted storage moves into it once: sealed, read back, and only then is the file
// reduced to its identifying fields. One that is not bound yet stays in the file and moves at the first sign-in.
// A damaged sealed row is an error here, never something to repair from the file.
export async function migrateIdentityConfiguration(file, vault) {
  const files = fileDocument(file, { space: 2 });
  let saved = await vault.get(identityNamespace, identityRow), migrated = false;
  if (saved === undefined) {
    const legacy = await readConfiguration(file);
    if (!legacy?.organizationId) return { migrated };
    await vault.insert(identityNamespace, identityRow, legacy);
    saved = await vault.get(identityNamespace, identityRow);
    if (!isDeepStrictEqual(saved, legacy))
      throw new Error("Studio could not verify its identity settings in encrypted storage. The file was left unchanged.");
    migrated = true;
  }
  await writeMarker(files, validate(saved));
  return { migrated };
}
async function readSetupCode(file) {
  let value;
  try { value = JSON.parse(await readFile(setupCodeFile(file), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (value.version !== 1 || !uuid.test(value.id) || typeof value.code !== "string"
    || !/^[A-Za-z0-9_-]{43}$/.test(value.code) || !Number.isFinite(value.expires))
    throw new Error("Invalid deployment setup-code file.");
  return value;
}
async function withSetupLock(file, work) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".setup.lock";
  try { await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code === "EEXIST") throw new AuthenticationError(409, "Installation setup is already in progress.");
    throw error;
  }
  try { return await work(); }
  finally { await rm(lock); }
}
async function installConfiguration(file, candidate) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(validate(candidate), null, 2), { flag: "wx", mode: 0o600 });
    await link(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
async function physicalPath(path) {
  let current = resolve(path);
  const missing = [];
  for (;;) {
    try { return resolve(await realpath(current), ...missing); }
    catch (error) {
      if (error.code !== "ENOENT" || dirname(current) === current) throw error;
      missing.unshift(basename(current));
      current = dirname(current);
    }
  }
}
async function assertPrivateIdentityStorage(file, publicDirectory) {
  const publicRoot = await physicalPath(publicDirectory);
  for (const path of [file, setupCodeFile(file)]) {
    const location = relative(publicRoot, await physicalPath(path));
    if (!isAbsolute(location) && location !== ".." && !location.startsWith(".." + sep))
      throw new Error("Studio identity settings and setup codes must be outside the public STUDIO_DIST directory.");
  }
}
export async function initializeIdentitySetup(file, {
  rotate = false, now = Date.now(), publicDirectory = resolve(process.env.STUDIO_DIST || "dist"), vault
} = {}) {
  await assertPrivateIdentityStorage(file, publicDirectory);
  if (!rotate && await readSaved(file, vault)) return { configured: true };
  return withSetupLock(file, async () => {
    if (await readSaved(file, vault)) {
      if (rotate) throw new Error("Studio is configured; a setup code cannot replace its operator or ArcGIS provider.");
      return { configured: true };
    }
    let code = rotate ? null : await readSetupCode(file);
    if (!code) {
      code = { version: 1, id: randomUUID(), code: randomBytes(32).toString("base64url"), expires: now + 24 * 60 * 60000 };
      const temporary = `${setupCodeFile(file)}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(code, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temporary, setupCodeFile(file));
      } finally { await rm(temporary, { force: true }); }
    }
    return { configured: false, codeFile: setupCodeFile(file), expiresAt: new Date(code.expires).toISOString(),
      expired: code.expires <= now };
  });
}
export async function reopenIdentitySetup(file) {
  await assertPrivateIdentityStorage(file, resolve(process.env.STUDIO_DIST || "dist"));
  const backup = await withSetupLock(file, async () => {
    const current = await readConfiguration(file);
    if (!current || current.organizationId)
      throw new Error("Only an incomplete installation without a verified organization can reopen setup.");
    const backup = `${file}.incomplete-${randomUUID()}.json`;
    await link(file, backup);
    // Invalidate the old code before making setup available again.
    await rm(setupCodeFile(file), { force: true });
    await rm(file);
    return backup;
  });
  return { ...await initializeIdentitySetup(file, { rotate: true }), backup };
}
async function pending(file, now) {
  let names;
  try { names = await readdir(file + ".requests"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const results = [];
  for (const name of names) {
    if (!name.endsWith(".json") || !uuid.test(name.slice(0, -5))) continue;
    const path = join(file + ".requests", name);
    const raw = JSON.parse(await readFile(path, "utf8"));
    const configuration = validate(raw);
    if (!Number.isFinite(raw.expires)) throw new Error("Invalid ArcGIS setup request expiry.");
    if (raw.expires <= now) await rm(path, { force: true });
    else results.push({ ...configuration, expires: raw.expires });
  }
  return results;
}
export async function listIdentityRequests(file, now = Date.now()) {
  return (await pending(file, now)).map(({ expires, ...configuration }) =>
    ({ ...configuration, expiresAt: new Date(expires).toISOString() }));
}
export async function approveIdentityRequest(file, id, now = Date.now()) {
  if (!uuid.test(id)) throw new Error("Use the exact pending setup request ID.");
  return withSetupLock(file, async () => {
    if (await readConfiguration(file)) throw new Error("Studio already has an ArcGIS provider. Approval cannot replace it.");
    const candidate = (await pending(file, now)).find(entry => entry.id === id);
    if (!candidate) throw new Error("Setup request is missing or expired. Submit it again in Studio.");
    await installConfiguration(file, candidate);
    await rm(join(file + ".requests", `${id}.json`));
    return { approved: true, portalUrl: candidate.portalUrl, ownerUsername: candidate.ownerUsername };
  });
}
function cookie(req, name = cookieName) {
  return (req.headers.cookie || "").split(";").map(part => part.trim())
    .find(part => part.startsWith(name + "="))?.slice(name.length + 1);
}
function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new AuthenticationError(415, "Send application/json.");
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new AuthenticationError(413, "Setup requests are limited to 16 KiB.");
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new AuthenticationError(400, "Invalid setup JSON."); }
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new AuthenticationError(400, "Invalid setup request.");
  return input;
}
export function createStudioIdentity({ file, publicOrigin, publicAppUrl }, dependencies = {}) {
  const now = dependencies.now || Date.now, fetcher = dependencies.fetch || fetch;
  const vault = dependencies.vault, files = fileDocument(file, { space: 2 });
  const sessions = new Map(), installers = new Map(), attempts = new Map();
  let configuration = null, browser = null, bindingOrganization = false, savingSettings = false;
  // The first write is exclusive, so simultaneous installers can never replace each other's configuration.
  async function installSaved(candidate) {
    if (!vault) return installConfiguration(file, candidate);
    const installed = validate(candidate);
    if (!await vault.insert(identityNamespace, identityRow, installed))
      throw new AuthenticationError(409, "Studio is already configured.");
    await files.write(identifying(installed));
  }
  async function writeSaved(updated) {
    const saved = validate(updated);
    if (!vault) return files.write(saved);
    await vault.put(identityNamespace, identityRow, saved);
    await writeMarker(files, saved);
  }
  // publicOrigin is only validated as an exact HTTPS origin inside refresh(); descriptor() and
  // setup can run before that, so fall back to no prefix rather than throwing on a bad/missing origin.
  function appPath() {
    try { return publicOrigin ? resolveAppPath(publicOrigin, publicAppUrl) : ""; }
    catch { return ""; }
  }
  function discardInstaller(id) {
    installers.get(id)?.browser?.close();
    installers.delete(id);
  }
  function clearInstallers() {
    for (const id of installers.keys()) discardInstaller(id);
  }
  function limit(req) {
    for (const [ip, times] of attempts) {
      const recent = times.filter(time => time > now() - 60000);
      if (recent.length) attempts.set(ip, recent); else attempts.delete(ip);
    }
    for (const [id, session] of sessions) if (session.expires <= now()) sessions.delete(id);
    for (const [id, session] of installers) if (session.expires <= now()) discardInstaller(id);
    const ip = req.socket.remoteAddress, recent = attempts.get(ip) || [];
    if (recent.length >= 8 || [...attempts.values()].reduce((sum, times) => sum + times.length, 0) >= 40
      || sessions.size >= 100 || installers.size >= 20)
      throw new AuthenticationError(429, "Too many Studio sign-in/setup attempts. Wait a minute.");
    attempts.set(ip, [...recent, now()]);
  }
  function identify(user) {
    if (typeof user.username !== "string" || !user.username || user.username.length > 200
      || user.disabled === true || typeof user.orgId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(user.orgId))
      throw new AuthenticationError(403, "An active ArcGIS organization account is required for Studio.");
    if (user.orgId !== configuration.organizationId)
      throw new AuthenticationError(403, "This account is not in this Studio's configured ArcGIS organization.");
    const isOwner = user.username.toLowerCase() === configuration.ownerUsername.toLowerCase();
    return { username: user.username, orgId: user.orgId, isOwner, isAdmin: isOwner || administrator(user) };
  }
  // Studio admits its operator, its administrators and the members of the publisher group the operator chose.
  // With no group chosen only the first two can sign in, so a deployment never opens itself to the whole organization.
  function admit(identified, user) {
    const group = configuration.publishers?.group;
    if (!identified.isAdmin && !(group && Array.isArray(user.groups) && user.groups.some(entry => entry?.id === group.id)))
      throw new AuthenticationError(403, group
        ? `Studio is limited to members of its publisher group, and ${identified.username} is not one. Ask the Studio operator (${configuration.ownerUsername}) to add this account to the group.`
        : `Studio's publisher group has not been set up yet, so only the operator and administrators can sign in. Ask the Studio operator (${configuration.ownerUsername}) to choose the publisher group.`);
    return { ...identified, role: identified.isOwner ? "operator" : identified.isAdmin ? "administrator" : "publisher" };
  }
  function account(user) { return admit(identify(user), user); }
  // Membership is read from the provider response for this account's own token, so removing someone from the
  // group or the list revokes access on their next privileged request.
  function administrator(user) {
    const { usernames = [], group } = configuration.administrators || {};
    const name = user.username.toLowerCase();
    return usernames.some(entry => entry.toLowerCase() === name)
      || !!group && Array.isArray(user.groups) && user.groups.some(entry => entry?.id === group.id);
  }
  function setupAccount(user) {
    if (typeof user.username !== "string" || !/^[^\s:<>]{1,200}$/.test(user.username) || user.disabled === true
      || typeof user.orgId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(user.orgId))
      throw new AuthenticationError(403, "ArcGIS must verify an active account and organization ID before setup can finish.");
    return { username: user.username, orgId: user.orgId };
  }
  async function verify(user) {
    if (!configuration.organizationId) {
      if (typeof user.username !== "string" || !user.username || user.username.length > 200)
        throw new AuthenticationError(403, "ArcGIS did not return a valid username. Studio sign-in was not completed.");
      if (user.username.toLowerCase() !== configuration.ownerUsername.toLowerCase())
        throw new AuthenticationError(403, `ArcGIS signed you in as ${JSON.stringify(user.username)}, but this Studio's operator is ${JSON.stringify(configuration.ownerUsername)}. Sign in with the operator account, or ask the deployment administrator to correct the saved operator username.`);
      if (user.disabled === true)
        throw new AuthenticationError(403, "ArcGIS reports that the Studio operator account is disabled. Contact your ArcGIS administrator.");
      if (typeof user.orgId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(user.orgId))
        throw new AuthenticationError(403, "The operator username matches, but ArcGIS did not return a valid organization ID. Studio could not establish organization membership; contact the deployment administrator.");
      if (bindingOrganization) throw new AuthenticationError(409, "Operator verification is already in progress. Try again.");
      bindingOrganization = true;
      try {
        const current = await readSaved(file, vault);
        if (current?.id !== configuration.id) throw new AuthenticationError(409, "Studio identity configuration changed. Start again.");
        const updated = { ...current, organizationId: user.orgId, ownerUsername: user.username };
        await writeSaved(updated);
        configuration = updated;
      } finally { bindingOrganization = false; }
    }
    // createSession evaluates the account again from this result, so the provider's group list must travel with it.
    return { ...account(user), groups: Array.isArray(user.groups) ? user.groups : [] };
  }
  function sessionFor(req) {
    const id = cookie(req), session = sessions.get(id);
    if (!session || session.expires <= now()) {
      sessions.delete(id);
      throw new StudioSessionRequired("Sign in to Studio with ArcGIS. Your in-tab draft is unchanged.");
    }
    return session;
  }
  async function verifyBearer(token) {
    await refresh();
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+/-]{8,16384}=*$/.test(token))
      throw new AuthenticationError(401, "Supply an ArcGIS OAuth access token.");
    let response, value;
    try {
      response = await fetcher(`${configuration.portalUrl}/sharing/rest/community/self`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${token}` }, body: new URLSearchParams({ f: "json" }).toString()
      });
      value = await response.json();
    } catch {
      throw new AuthenticationError(502, "ArcGIS token verification is temporarily unavailable.");
    }
    if (value?.error || !response.ok) {
      const code = Number(value?.error?.code);
      if ([401, 498, 499].includes(response.status) || [498, 499].includes(code))
        throw new AuthenticationError(401, "ArcGIS OAuth token is invalid or expired. Sign in again.");
      throw new AuthenticationError(502, "ArcGIS could not verify this OAuth token.");
    }
    return { ...account(value), authorization: { value: `Bearer ${token}`, expires: now() + 60000 } };
  }
  const descriptor = () => ({ configured: !!configuration, publicOrigin,
    operatorSetupRequired: !!configuration && !configuration.organizationId,
    ...(configuration ? { portalUrl: configuration.portalUrl, clientId: configuration.clientId } : {}),
    callbackUrl: `${publicOrigin}${appPath()}/api/studio/oauth-callback`,
    geoportalCallbackUrl: `${publicOrigin}${appPath()}/api/geoportal/oauth-callback`,
    ...(publicOrigin ? {
      automationSchemaUrl: `${publicOrigin}${appPath()}/api/automation/v1/schema`,
      openApiUrl: `${publicOrigin}${appPath()}/api/automation/v1/openapi.json`,
      apiExplorerUrl: `${publicOrigin}${appPath()}/api-explorer.html`,
      mcpUrl: `${publicOrigin}${appPath()}/api/mcp`,
      protectedResourceUrl: `${publicOrigin}${appPath()}/.well-known/oauth-protected-resource/api/mcp`,
      authorizationServerUrl: `${publicOrigin}${appPath()}/.well-known/oauth-authorization-server`
    } : {}) });
  function publicSession(session) {
    return { ...descriptor(), signedIn: true, username: session.username, isOwner: session.isOwner,
      isAdmin: session.isAdmin, role: session.role, csrf: session.csrf, expiresAt: new Date(session.expires).toISOString() };
  }
  function createSession(req, res, user, authorization) {
    const verified = account(user);
    sessions.delete(cookie(req));
    const id = randomBytes(32).toString("hex"), csrf = randomBytes(24).toString("hex");
    const session = { ...verified, authorization, csrf, expires: authorization.expires, checkedAt: now() };
    sessions.set(id, session);
    const previous = res.getHeader("Set-Cookie");
    res.setHeader("Set-Cookie", [...(previous ? Array.isArray(previous) ? previous : [previous] : []),
      `${cookieName}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((session.expires - now()) / 1000))}`]);
    return publicSession(session);
  }
  async function setupSession(req) {
    if (configuration) return {};
    const code = await readSetupCode(file), id = cookie(req, setupCookieName);
    const installer = installers.get(id);
    const valid = installer && code && installer.setupId === code.id && installer.expires > now() && code.expires > now();
    if (!valid) discardInstaller(id);
    if (valid && installer.verified?.authorization.expires <= now()) delete installer.verified;
    return { setupReady: !!code && code.expires > now(), setupUnlocked: !!valid,
      ...(valid ? { setupCsrf: installer.csrf, setupExpiresAt: new Date(installer.expires).toISOString(),
        ...(installer.candidate ? { setupCandidate: installer.candidate } : {}),
        ...(installer.verified ? { setupVerification: { ...installer.verified.user,
          expiresAt: new Date(Math.min(installer.expires, installer.verified.authorization.expires)).toISOString() } } : {}) } : {}) };
  }
  async function requireInstaller(req) {
    const session = await setupSession(req);
    if (!session.setupUnlocked) throw new AuthenticationError(401, "Unlock installation setup with its current deployment code.");
    if (req.headers["x-studio-csrf"] !== session.setupCsrf) throw new AuthenticationError(403, "Invalid installation setup request token.");
    return installers.get(cookie(req, setupCookieName));
  }
  function clearSetupCookie(res) {
    res.setHeader("Set-Cookie", `${setupCookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
  }
  async function checkInstallerCurrent(installer) {
    const code = await readSetupCode(file);
    if (await readSaved(file, vault)) throw new AuthenticationError(409, "Studio is already configured.");
    if (!code || code.id !== installer.setupId || code.expires <= now() || installer.expires <= now()
      || ![...installers.values()].includes(installer))
      throw new AuthenticationError(401, "Setup authorization expired or changed; unlock setup again.");
  }
  function startSetupVerification(req, res, installer, input) {
    if (input.confirm !== true || Object.keys(input).some(key => !["portalUrl", "clientId", "confirm"].includes(key)))
      throw new AuthenticationError(400, "Confirm the ArcGIS organization and OAuth app.");
    let candidate;
    try {
      const auth = validateAuthentication({ method: "arcgis-oauth", portalUrl: input.portalUrl, clientId: input.clientId });
      candidate = { portalUrl: auth.portalUrl, clientId: auth.clientId };
    } catch (error) { throw new AuthenticationError(400, error.message); }
    installer.browser?.close();
    delete installer.verified;
    installer.candidate = candidate;
    const verifier = createBrowserAuthentication({ id: "studio-setup", publicOrigin, appPath: appPath(),
      authentication: { method: "arcgis-oauth", ...candidate } }, {
      fetch: fetcher, now, limit, context: () => installer.setupId,
      callbackPath: "/api/studio/oauth-callback", returnPath: "/api/studio/oauth-return",
      async verifyArcGISIdentity(user) {
        await checkInstallerCurrent(installer);
        return setupAccount(user);
      },
      createSession(_req, _res, user, authorization) {
        installer.verified = { user: setupAccount(user), authorization };
        return {};
      }
    });
    installer.browser = verifier;
    const started = verifier.start(req, res);
    installer.requestId = started.requestId;
    return started;
  }
  async function refresh() {
    if (!publicOrigin || new URL(publicOrigin).protocol !== "https:" || new URL(publicOrigin).origin !== publicOrigin)
      throw new AuthenticationError(503, "The operator must configure Studio's exact HTTPS public origin before ArcGIS setup.");
    const saved = await readSaved(file, vault);
    if (saved?.id !== configuration?.id || saved?.portalUrl !== configuration?.portalUrl
      || saved?.clientId !== configuration?.clientId
      || saved?.ownerUsername.toLowerCase() !== configuration?.ownerUsername.toLowerCase()) {
      browser?.close(); browser = null; sessions.clear();
    }
    configuration = saved;
    if (configuration) clearInstallers();
    if (configuration && !browser) {
      browser = createBrowserAuthentication({ id: "studio", publicOrigin, appPath: appPath(),
        authentication: { method: "arcgis-oauth", clientId: configuration.clientId, portalUrl: configuration.portalUrl } },
      { fetch: fetcher, now, limit, verifyArcGISIdentity: verify,
        callbackPath: "/api/studio/oauth-callback", returnPath: "/api/studio/oauth-return",
        createSession });
    }
  }
  async function revalidate(session) {
    const user = await providerJson(fetcher, `${configuration.portalUrl}/sharing/rest/community/self`,
      { f: "json" }, "Studio ArcGIS identity verification", session.authorization.value);
    const identified = identify(user);
    if (identified.username !== session.username || identified.orgId !== session.orgId)
      throw new StudioSessionRequired("Studio ArcGIS identity changed. Sign in again.");
    const current = admit(identified, user);
    session.isOwner = current.isOwner;
    session.isAdmin = current.isAdmin;
    session.role = current.role;
    session.checkedAt = now();
    session.groups = Array.isArray(user.groups) ? user.groups.filter(group =>
      /^[a-f0-9]{32}$/.test(group?.id) && typeof group.title === "string")
      .map(group => ({ id: group.id, title: group.title })) : [];
    return session;
  }
  // Ordinary requests do not revalidate, so this catches a removed publisher within a minute. An ArcGIS outage is not a
  // removal: the session continues, and the check is not repeated until the next minute.
  const recheckInterval = 60000;
  async function recheck(req, session) {
    session.rechecking ||= revalidate(session).catch(error => {
      if (error.status !== 502) throw error;
      session.checkedAt = now();
    }).finally(() => { session.rechecking = undefined; });
    try { await session.rechecking; }
    catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
      sessions.delete(cookie(req));
      throw error instanceof StudioSessionRequired ? error : new StudioSessionRequired(error.message);
    }
  }
  const administratorSettings = () => ({ usernames: [...(configuration.administrators?.usernames || [])],
    group: configuration.administrators?.group || null, limit: administratorLimit });
  const publisherSettings = () => ({ group: configuration.publishers?.group || null });
  const publishersDenial = "Only the Studio operator can choose who may sign in to Studio.";
  async function ownerSession(req, mutating, message = "Only the Studio operator can choose who administers connections.") {
    const session = sessionFor(req);
    if (mutating && req.headers["x-studio-csrf"] !== session.csrf)
      throw new AuthenticationError(403, "Invalid Studio setup request token.");
    await revalidate(session);
    if (!session.isOwner) throw new AuthenticationError(403, message);
    return session;
  }
  // One writer at a time, so changes to different settings cannot overwrite each other.
  async function updateConfiguration(change) {
    if (savingSettings) throw new AuthenticationError(409, "Studio identity settings are already being saved. Try again.");
    savingSettings = true;
    try {
      const current = { ...await readSaved(file, vault) };
      if (current.id !== configuration.id) throw new AuthenticationError(409, "Studio identity configuration changed. Reload and try again.");
      const updated = validate(change(current));
      await writeSaved(updated);
      configuration = updated;
    } finally { savingSettings = false; }
  }
  // Replaces the whole delegated list. The operator stays an administrator without being listed, so this cannot lock them out.
  async function saveAdministrators(session, input) {
    if (Object.keys(input).some(key => !["usernames", "groupId", "confirm"].includes(key))
      || !Array.isArray(input.usernames) || input.usernames.some(name => typeof name !== "string")
      || input.groupId != null && typeof input.groupId !== "string")
      throw new AuthenticationError(400, "Send the administrator usernames and an optional group.");
    const seen = new Set(), usernames = [];
    for (const name of input.usernames.map(entry => entry.trim()).filter(Boolean)) {
      if (!usernamePattern.test(name))
        throw new AuthenticationError(400, `${JSON.stringify(name.slice(0, 60))} is not a valid ArcGIS username. Usernames cannot contain spaces, colons or angle brackets.`);
      if (!seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); usernames.push(name); }
    }
    if (usernames.length > administratorLimit)
      throw new AuthenticationError(400, `Name up to ${administratorLimit} administrators. Use an ArcGIS group for larger teams.`);
    let group;
    if (input.groupId != null) {
      // Keeping the saved group needs no membership; choosing a new one is limited to the operator's own ArcGIS groups.
      const known = configuration.administrators?.group?.id === input.groupId
        ? configuration.administrators.group : session.groups.find(entry => entry.id === input.groupId);
      if (!known) throw new AuthenticationError(403, "Choose a group you currently belong to in Studio's ArcGIS organization.");
      group = { id: known.id, title: known.title.slice(0, 200) };
    }
    if ((usernames.length || group) && input.confirm !== true)
      throw new AuthenticationError(400, "Confirm that these people can add and edit Geoportal connections for everyone using Studio.");
    await updateConfiguration(current => {
      delete current.administrators;
      return { ...current, ...(usernames.length || group ? { administrators: { usernames, ...(group ? { group } : {}) } } : {}) };
    });
    return administratorSettings();
  }
  // The group is the audience: everyone in it can sign in to Studio and publish with their own ArcGIS identity.
  async function savePublishers(session, input) {
    if (Object.keys(input).some(key => !["groupId", "confirm"].includes(key)) || !("groupId" in input)
      || input.groupId !== null && typeof input.groupId !== "string")
      throw new AuthenticationError(400, "Send the publisher group, or null to remove it.");
    let group;
    if (input.groupId !== null) {
      // Keeping the saved group needs no membership; choosing a new one is limited to the operator's own ArcGIS groups.
      const known = configuration.publishers?.group?.id === input.groupId
        ? configuration.publishers.group : session.groups.find(entry => entry.id === input.groupId);
      if (!known) throw new AuthenticationError(403, "Choose a group you currently belong to in Studio's ArcGIS organization.");
      if (input.confirm !== true)
        throw new AuthenticationError(400, "Confirm that everyone in this group can sign in to Studio and publish to Geoportal.");
      group = { id: known.id, title: known.title.slice(0, 200) };
    }
    await updateConfiguration(current => {
      delete current.publishers;
      return { ...current, ...(group ? { publishers: { group } } : {}) };
    });
    return publisherSettings();
  }
  return {
    registration() { return configuration ? { method: "arcgis-oauth", portalUrl: configuration.portalUrl, clientId: configuration.clientId } : null; },
    async assetPolicy(req, selected = []) {
      let groups;
      try { groups = assetGroupIds(selected); }
      catch (error) { throw new AuthenticationError(400, error.message); }
      await refresh();
      const session = sessionFor(req);
      await revalidate(session);
      if (groups.some(id => !session.groups.some(group => group.id === id)))
        throw new AuthenticationError(403, "Select only groups you currently belong to in Studio's ArcGIS organization.");
      return { owner: `${session.orgId}:${session.username}`, groups };
    },
    async assetOwner(username) {
      await refresh();
      if (!configuration?.organizationId || typeof username !== "string" || !username)
        throw new AuthenticationError(503, "Verify Studio's organization before creating private asset links.");
      return { owner: `${configuration.organizationId}:${username}`, groups: [] };
    },
    async authorizeAsset(req, policy) {
      await refresh();
      const session = sessionFor(req);
      await revalidate(session);
      // Recheck local logout/expiry even if it happened while the Portal request was in flight.
      if (sessionFor(req) !== session)
        throw new AuthenticationError(401, "Studio sign-in changed. Sign in again.");
      if (typeof policy?.owner !== "string" || !policy.owner.startsWith(session.orgId + ":"))
        throw new AuthenticationError(403, "This asset belongs to a different ArcGIS organization.");
      const groups = assetGroupIds(policy.groups);
      if (policy.owner !== `${session.orgId}:${session.username}` && !groups.some(id => session.groups.some(group => group.id === id)))
        throw new AuthenticationError(403, "This asset is restricted to its publisher and selected ArcGIS groups.");
    },
    async withGeoportalAuthorization(req, authentication, connect) {
      await refresh();
      if (!configuration || authentication?.method !== "arcgis-oauth"
        || authentication.portalUrl !== configuration.portalUrl || authentication.clientId !== configuration.clientId)
        throw new AuthenticationError(409, "This Geoportal uses different authentication. Use its separate sign-in.");
      if (req.studioBearerPrincipal) {
        const principal = req.studioBearerPrincipal;
        if (req.method !== "POST" || !principal.authorization?.value || principal.authorization.expires <= now())
          throw new AuthenticationError(401, "Sign in to Studio again before connecting to Geoportal.");
        const user = await providerJson(fetcher, `${configuration.portalUrl}/sharing/rest/community/self`,
          { f: "json" }, "Studio ArcGIS identity verification", principal.authorization.value);
        const identified = identify(user);
        if (identified.username !== principal.username || identified.orgId !== principal.orgId)
          throw new AuthenticationError(401, "ArcGIS token identity changed. Sign in again.");
        admit(identified, user);
        return connect({ ...principal.authorization }, principal.username);
      }
      const session = sessionFor(req);
      if (req.method !== "POST" || req.headers.origin !== publicOrigin || req.headers["x-studio-csrf"] !== session.csrf)
        throw new AuthenticationError(403, "Invalid Studio connection request. Check your Studio sign-in again.");
      await revalidate(session);
      const result = await connect({ ...session.authorization }, session.username);
      if (sessionFor(req) !== session)
        throw new StudioSessionRequired("Studio sign-in changed while connecting. Check sign-in again.");
      return result;
    },
    close() { browser?.close(); sessions.clear(); clearInstallers(); attempts.clear(); },
    authenticateArcGISBearer(token) { return verifyBearer(token); },
    async oauthCredential(req) {
      await refresh();
      const session = sessionFor(req);
      await revalidate(session);
      if (sessionFor(req) !== session)
        throw new AuthenticationError(401, "Studio sign-in changed. Sign in again.");
      return { username: session.username, orgId: session.orgId, isOwner: session.isOwner, isAdmin: session.isAdmin,
        role: session.role, authorization: { ...session.authorization }, expires: session.expires };
    },
    // requirement: false (any signed-in account), "admin" (Geoportal connection managers) or true (the operator only).
    // denial replaces the default refusal message when the request is not about connections.
    async authorize(req, requirement = false, denial) {
      await refresh();
      const session = req.studioBearerPrincipal || sessionFor(req);
      if (session.expires <= now() || session.orgId !== configuration.organizationId)
        throw new AuthenticationError(401, "ArcGIS authorization expired. Sign in again.");
      if (!req.studioBearerPrincipal && req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== publicOrigin)
        throw new AuthenticationError(403, "Studio requests must use its exact origin.");
      if (requirement) {
        if (req.headers["x-studio-csrf"] !== session.csrf) throw new AuthenticationError(403, "Invalid Studio setup request token.");
        await revalidate(session);
        if (requirement === "admin" ? !session.isAdmin : !session.isOwner)
          throw new AuthenticationError(403, denial || (requirement === "admin"
            ? "Only Studio administrators can change shared connections."
            : "Only the Studio operator can change shared connections."));
      } else if (!req.studioBearerPrincipal && (session.checkedAt || 0) + recheckInterval <= now()) await recheck(req, session);
      req.studioAccount = { key: `${session.orgId}:${session.username}`, username: session.username };
      return publicSession(session);
    },
    async handle(req, res, url) {
      try {
        await refresh();
        const action = url.pathname.slice("/api/studio/".length);
        if (req.method === "GET" && action === "groups") {
          const session = sessionFor(req);
          await revalidate(session);
          json(res, 200, { groups: session.groups }); return;
        }
        if (req.method === "GET" && action === "administrators") {
          const session = await ownerSession(req, false);
          json(res, 200, { ...administratorSettings(), groups: session.groups }); return;
        }
        if (req.method === "GET" && action === "publishers") {
          const session = await ownerSession(req, false, publishersDenial);
          json(res, 200, { ...publisherSettings(), groups: session.groups }); return;
        }
        if (req.method === "GET" && action === "session") {
          let session;
          try { session = sessionFor(req); }
          catch (error) { if (error.status !== 401) throw error; }
          if (session) {
            try { await revalidate(session); }
            catch (error) { sessions.delete(cookie(req)); throw error; }
          }
          json(res, 200, session ? publicSession(session) : { ...descriptor(), signedIn: false, ...await setupSession(req) }); return;
        }
        if (req.method === "GET" && action === "oauth-callback") {
          const candidates = [browser, ...[...installers.values()].map(installer => installer.browser)]
            .filter(value => value?.matchesCallback(req, url));
          if (candidates.length !== 1) throw new AuthenticationError(410, "Browser sign-in expired or was cancelled. Start again.");
          await candidates[0].callback(req, res, url); return;
        }
        if (req.method === "GET" && action === "oauth-return") {
          const current = browser || [...installers.values()].find(installer => installer.browser)?.browser;
          if (!current) throw new AuthenticationError(410, "Browser sign-in expired. Return to Studio and start again.");
          current.returned(res); return;
        }
        if (req.method === "GET" && action === "setup-oauth-pending") {
          const status = await setupSession(req);
          const installer = status.setupUnlocked ? installers.get(cookie(req, setupCookieName)) : null;
          json(res, 200, installer?.browser?.pending(req) || { pending: false }); return;
        }
        if (req.method === "GET" && action === "oauth-pending") {
          json(res, 200, browser?.pending(req) || { pending: false }); return;
        }
        if (req.method !== "POST") throw new AuthenticationError(405, "Use POST for Studio sign-in actions.");
        if (req.headers.origin !== publicOrigin) {
          json(res, 403, { code: "origin_mismatch",
            error: `Studio requires ${publicOrigin}. Open Studio there. If you are already there, ask the operator to check that the proxy preserves the browser's Origin header.` });
          return;
        }
        const input = await body(req);
        if (action === "setup-unlock") {
          limit(req);
          if (configuration) throw new AuthenticationError(409, "Studio is already configured.");
          if (Object.keys(input).some(key => key !== "code") || typeof input.code !== "string" || input.code.length > 128)
            throw new AuthenticationError(400, "Enter the deployment setup code.");
          const code = await readSetupCode(file);
          const digest = value => createHash("sha256").update(value).digest();
          if (!code || code.expires <= now() || !timingSafeEqual(digest(input.code), digest(code.code)))
            throw new AuthenticationError(403, "The setup code is invalid or expired.");
          discardInstaller(cookie(req, setupCookieName));
          const id = randomBytes(32).toString("base64url"), csrf = randomBytes(24).toString("base64url");
          const expires = Math.min(now() + 15 * 60000, code.expires);
          installers.set(id, { csrf, expires, setupId: code.id });
          res.setHeader("Set-Cookie", `${setupCookieName}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor((expires - now()) / 1000)}`);
          json(res, 200, { ...descriptor(), signedIn: false, setupReady: true, setupUnlocked: true,
            setupCsrf: csrf, setupExpiresAt: new Date(expires).toISOString() });
          return;
        }
        if (action === "setup-lock") {
          await requireInstaller(req);
          discardInstaller(cookie(req, setupCookieName));
          clearSetupCookie(res);
          json(res, 200, { ...descriptor(), signedIn: false, ...await setupSession(req) });
          return;
        }
        if (["setup-oauth-start", "setup-oauth-status", "setup-oauth-cancel"].includes(action)) {
          if (configuration) throw new AuthenticationError(409, "Studio is already configured.");
          const installer = await requireInstaller(req);
          if (action === "setup-oauth-start") {
            json(res, 200, startSetupVerification(req, res, installer, input)); return;
          }
          if (!installer.browser || input.requestId !== installer.requestId
            || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.requestId))
            throw new AuthenticationError(410, "Start ArcGIS verification again.");
          if (action === "setup-oauth-cancel") {
            delete installer.verified;
            if (installer.browser.pending(req).pending) installer.browser.cancel(req, res, input.requestId);
            else installer.browser.close();
          } else installer.browser.status(req, res, input.requestId);
          json(res, 200, { ...descriptor(), signedIn: false, ...await setupSession(req) }); return;
        }
        if (action === "setup-complete") {
          limit(req);
          if (configuration) throw new AuthenticationError(409, "Studio is already configured.");
          const installer = await requireInstaller(req);
          if (input.confirm !== true || Object.keys(input).some(key => !["portalUrl", "clientId", "confirm"].includes(key)))
            throw new AuthenticationError(400, "Confirm the verified ArcGIS organization and app.");
          const verified = installer.verified, candidate = installer.candidate;
          if (!verified || verified.authorization.expires <= now() || input.portalUrl !== candidate?.portalUrl
            || input.clientId !== candidate?.clientId)
            throw new AuthenticationError(409, "Verify these ArcGIS settings before finishing setup.");
          const user = setupAccount(await providerJson(fetcher, `${candidate.portalUrl}/sharing/rest/community/self`,
            { f: "json" }, "Setup account verification", verified.authorization.value));
          if (user.username !== verified.user.username || user.orgId !== verified.user.orgId)
            throw new AuthenticationError(403, "The verified ArcGIS account changed. Verify sign-in again.");
          await withSetupLock(file, async () => {
            await checkInstallerCurrent(installer);
            if (installer.verified !== verified || installer.candidate !== candidate || verified.authorization.expires <= now())
              throw new AuthenticationError(409, "ArcGIS verification changed. Verify again before finishing setup.");
            await installSaved({ ...candidate, version: 1, id: randomUUID(),
              ownerUsername: user.username, organizationId: user.orgId });
          });
          clearInstallers();
          clearSetupCookie(res);
          await refresh();
          json(res, 201, createSession(req, res, user, verified.authorization));
          return;
        }
        if (action === "request-setup") throw new AuthenticationError(410, "Reload Studio to use initial configuration with the deployment setup code.");
        if (!browser) throw new AuthenticationError(409, "Complete Studio's initial configuration first.");
        if (action === "oauth-start") { json(res, 200, browser.start(req, res)); return; }
        if (["oauth-status", "oauth-cancel"].includes(action)) {
          if (typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.requestId))
            throw new AuthenticationError(400, "A browser-bound sign-in request is required.");
          json(res, 200, action === "oauth-status" ? browser.status(req, res, input.requestId) : browser.cancel(req, res, input.requestId)); return;
        }
        if (action === "logout") {
          const session = sessionFor(req);
          if (req.headers["x-studio-csrf"] !== session.csrf) throw new AuthenticationError(403, "Invalid Studio sign-out token.");
          sessions.delete(cookie(req));
          res.setHeader("Set-Cookie", `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
          json(res, 200, { ...descriptor(), signedIn: false }); return;
        }
        if (action === "administrators") {
          const session = await ownerSession(req, true);
          json(res, 200, await saveAdministrators(session, input)); return;
        }
        if (action === "publishers") {
          const session = await ownerSession(req, true, publishersDenial);
          json(res, 200, await savePublishers(session, input)); return;
        }
        throw new AuthenticationError(404, "Unknown Studio identity operation.");
      } catch (error) {
        if (error instanceof StudioSessionRequired) res.setHeader("X-Studio-Sign-In", "required");
        if (!(error instanceof AuthenticationError)) console.error("Studio ArcGIS identity operation failed; credentials were not logged.");
        json(res, error instanceof AuthenticationError ? error.status : 500,
          { ...(url.pathname === "/api/studio/session" ? { ...descriptor(), signedIn: false } : {}),
            error: error instanceof AuthenticationError ? error.message : "Studio identity setup failed. Ask the operator to inspect its configuration and storage." });
      }
    }
  };
}

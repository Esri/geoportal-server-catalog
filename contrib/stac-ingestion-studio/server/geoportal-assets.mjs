import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AuthenticationError, providerJson, validateAuthentication } from "./geoportal-auth.mjs";
import { assetGroupIds } from "../src/asset-policy.ts";

const cookieName = "__Secure-geoportal-assets";
const lifetime = 5 * 60000;

export function validateAssetBridge(value, targets) {
  if (!value || value.version !== 1 || Object.keys(value).some(key =>
    !["version", "targetId", "publicBase", "portalUrl", "organizationId"].includes(key)))
    throw new Error("Invalid Geoportal asset bridge configuration.");
  const target = targets.find(entry => entry.id === value.targetId);
  const base = new URL(value.publicBase);
  const portal = validateAuthentication({ method: "arcgis-oauth", clientId: "validation", portalUrl: value.portalUrl }).portalUrl;
  const portalHost = new URL(portal).hostname.toLowerCase();
  if (portalHost === "arcgis.com" || portalHost.endsWith(".arcgis.com"))
    throw new Error("The private asset bridge currently supports ArcGIS Enterprise Portals only.");
  if (!target || base.protocol !== "https:" || base.username || base.password || base.search || base.hash
    || !/^\/[A-Za-z0-9/_-]+\/$/.test(base.pathname)
    || base.href !== `${target.target.replace(/\/+$/, "")}/studio-assets/`
    || target.authentication?.method !== "arcgis-oauth" || target.authentication.portalUrl !== portal
    || typeof value.organizationId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(value.organizationId))
    throw new Error("Pin the asset bridge to a configured ArcGIS Geoportal, Portal and organization.");
  return { ...value, portalUrl: portal, publicBase: base.href };
}

export async function loadAssetBridge(targets, file = process.env.STUDIO_GEOPORTAL_ASSETS_CONFIG) {
  if (!file) return null;
  return validateAssetBridge(JSON.parse(await readFile(file, "utf8")), targets);
}

export function createGeoportalAssets(config, { fetch: fetcher = fetch, now = Date.now } = {}) {
  if (!config) return null;
  const base = new URL(config.publicBase);
  const sessions = new Map(), attempts = new Map();
  const cookie = (id, age) => `${cookieName}=${id}; Path=${base.pathname}; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
  const sessionId = req => {
    const values = (req.headers.cookie || "").split(";").map(value => value.trim())
      .filter(value => value.startsWith(cookieName + "="));
    return values.length === 1 ? values[0].slice(cookieName.length + 1) : "";
  };
  function current(req) {
    const id = sessionId(req), session = sessions.get(id);
    if (!session || session.expires <= now()) {
      sessions.delete(id);
      throw new AuthenticationError(401, "Open Geoportal and sign in again to access this asset.");
    }
    return session;
  }
  async function profile(authorization) {
    const user = await providerJson(fetcher, `${config.portalUrl}/sharing/rest/community/self`,
      { f: "json" }, "Geoportal asset identity verification", authorization);
    if (user.disabled === true || typeof user.username !== "string" || !/^[^\s:<>]{1,200}$/.test(user.username)
      || user.orgId !== config.organizationId)
      throw new AuthenticationError(403, "An active account in the configured ArcGIS organization is required.");
    if (!Array.isArray(user.groups) || user.groups.some(group => !/^[a-f0-9]{32}$/.test(group?.id)))
      throw new AuthenticationError(503, "Portal did not return verifiable group membership.");
    return user;
  }
  return {
    config,
    linkBase(target) { return target === config.targetId ? config.publicBase + "imagery/" : null; },
    path(path) { return path.startsWith(base.pathname + "imagery/") ? path.slice(base.pathname.length - 1) : null; },
    async authorizeAsset(req, policy, target) {
      if (target !== config.targetId) throw new AuthenticationError(403, "This asset belongs to another destination.");
      const session = current(req);
      const user = await profile(session.authorization);
      if (current(req) !== session || user.username !== session.username)
        throw new AuthenticationError(401, "Geoportal asset sign-in changed.");
      const groups = assetGroupIds(policy.groups);
      if (policy.owner !== `${user.orgId}:${user.username}`
        && !(policy.owner.startsWith(user.orgId + ":") && groups.some(id => user.groups.some(group => group.id === id))))
        throw new AuthenticationError(403, "This asset is restricted to its publisher and selected ArcGIS groups.");
    },
    async handle(req, res, path) {
      if (!path.startsWith(base.pathname) || path.startsWith(base.pathname + "imagery/")) return false;
      res.setHeader("Cache-Control", "private, no-store");
      const reply = (status, error) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(error ? { error } : { expiresIn: lifetime / 1000 }));
      };
      if (path !== base.pathname + "session") { reply(404, "Not found"); return true; }
      if (!["POST", "DELETE"].includes(req.method)) { reply(405, "Use POST or DELETE."); return true; }
      if (req.headers.origin !== base.origin || req.headers["x-geoportal-assets"] !== "1") {
        reply(403, "Use the configured Geoportal application."); return true;
      }
      if (req.method === "DELETE") {
        sessions.delete(sessionId(req));
        res.setHeader("Set-Cookie", cookie("", 0));
        reply(200); return true;
      }
      try {
        for (const [id, session] of sessions) if (session.expires <= now()) sessions.delete(id);
        for (const [ip, attempt] of attempts) if (attempt.until <= now()) attempts.delete(ip);
        const ip = req.socket.remoteAddress, attempt = attempts.get(ip) || { count: 0, until: now() + 60000 };
        if (attempt.count >= 20 || sessions.size >= 100 || attempts.size >= 1000)
          throw new AuthenticationError(429, "Too many asset sign-in attempts. Wait a minute.");
        attempt.count++;
        attempts.set(ip, attempt);
        const authorization = req.headers.authorization;
        if (typeof authorization !== "string" || !/^Bearer [A-Za-z0-9._~+/-]+=*$/.test(authorization)
          || authorization.length > 16384)
          throw new AuthenticationError(401, "A current Portal credential is required.");
        sessions.delete(sessionId(req));
        res.setHeader("Set-Cookie", cookie("", 0));
        // Expiry is enforced by Portal on every read, never by browser-supplied claims.
        const user = await profile(authorization);
        if (sessions.size >= 100)
          throw new AuthenticationError(429, "Too many active asset sessions. Wait a minute.");
        const id = randomBytes(32).toString("base64url");
        sessions.set(id, { authorization, username: user.username, expires: now() + lifetime });
        res.setHeader("Set-Cookie", cookie(id, lifetime / 1000));
        reply(200);
      } catch (error) {
        reply([401, 403, 429].includes(error.status) ? error.status : 503,
          [401, 403, 429].includes(error.status) ? error.message : "Current Portal access could not be verified.");
      }
      return true;
    }
  };
}

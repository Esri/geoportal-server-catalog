import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const contentTypes = { ".tif": "image/tiff", ".tiff": "image/tiff", ".jp2": "image/jp2", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const emptyThumbnail = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function loadSecret(file) {
  try {
    const secret = await readFile(file);
    if (secret.length !== 32) throw new Error("Imagery link signing key is invalid.");
    return secret;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const secret = randomBytes(32);
    await writeFile(file, secret, { flag: "wx", mode: 0o600 });
    return secret;
  }
}

// The signature binds an object and its audience; it is not viewer authentication.
export async function createImageryLinks({ origin, sources, identity, bridge, targetOrigin, file, secret }) {
  if (!origin || !sources?.enabled) return null;
  const base = new URL(origin).origin;
  const key = secret || await loadSecret(resolve(file || process.env.STUDIO_IMAGERY_LINKS_KEY || ".studio-imagery-links.key"));
  const sign = payload => createHmac("sha256", key).update(payload).digest("base64url");
  function link(object, user, target, policy, preview) {
    if (!policy?.owner || !Array.isArray(policy.groups))
      throw new Error("Private asset links require a verified publisher and explicit group policy.");
    const payload = encode({ v: 2, u: user, t: target, k: object.kind, l: object.location, p: object.path,
      a: policy, ...(object.service ? { s: true } : {}), ...(preview ? { q: preview } : {}) });
    const name = object.path.split("/").at(-1);
    return `${bridge?.linkBase(target) || base + "/imagery/"}${payload}.${sign(payload)}/${encodeURIComponent(name)}`;
  }
  function rewrite(items, user, target, policy, onUnmatchedImagery) {
    let changed = 0;
    for (const item of items) {
      const previewAsset = Object.values(item.assets || {}).find(asset => asset?.roles?.includes("thumbnail")
        && ["image/png", "image/jpeg", "image/webp"].includes(asset.type));
      const preview = previewAsset && sources.privateAsset(previewAsset.href, user, target);
      for (const asset of Object.values(item.assets || {})) {
        if (typeof asset?.href !== "string") continue;
        const object = sources.privateAsset(asset.href, user, target);
        if (!object) {
          if (!asset.roles?.length || asset.roles.some(role => ["data", "thumbnail", "overview", "visual"].includes(role)))
            onUnmatchedImagery?.(item);
          continue;
        }
        asset.href = link(object, user, target, policy, preview || undefined);
        changed++;
      }
    }
    return changed;
  }
  function verify(token) {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined) return null;
    const expected = Buffer.from(sign(payload)), given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return value?.v === 2 && value.a?.owner && Array.isArray(value.a.groups) ? value : null;
    } catch { return null; }
  }
  function requestOrigin(req) {
    if (req.headers.origin) return req.headers.origin;
    try { return req.headers.referer ? new URL(req.headers.referer).origin : null; } catch { return null; }
  }
  async function handle(req, res, path) {
    const bridgePath = bridge?.path(path);
    if (bridgePath) path = bridgePath;
    const match = /^\/imagery\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\/[^/]+$/.exec(path);
    if (!path.startsWith("/imagery/")) return false;
    res.setHeader("Cache-Control", "private, no-store");
    const fail = (status, message) => { if (!res.headersSent) { res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }); res.end(message); } };
    const claim = match && verify(match[1]);
    if (!claim) { fail(404, "Not found"); return true; }
    const destination = targetOrigin(claim.t);
    if (!destination) { fail(404, "The asset's catalog destination is no longer configured."); return true; }
    const allowed = [destination, base];
    const caller = requestOrigin(req);
    if (caller && !allowed.includes(caller)) { fail(403, "Use Studio or the configured catalog to access this asset."); return true; }
    if (caller) {
      res.setHeader("Access-Control-Allow-Origin", caller);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    res.setHeader("Vary", "Origin, Sec-Fetch-Dest");
    res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, ETag");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, If-None-Match, If-Match", "Access-Control-Max-Age": "3600" });
      res.end();
      return true;
    }
    if (!["GET", "HEAD"].includes(req.method)) { fail(405, "Method not allowed"); return true; }
    const url = new URL(req.url, base);
    if (!bridgePath && req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && !url.searchParams.has("download")) {
      res.writeHead(303, { Location: `/?asset=${encodeURIComponent(url.pathname)}` }); res.end(); return true;
    }
    try {
      const authorizer = bridgePath ? bridge : identity;
      if (!authorizer) { fail(503, "Asset authorization is unavailable."); return true; }
      await authorizer.authorizeAsset(req, claim.a, claim.t);
    } catch (error) {
      // An image error body can be transparent without turning a denial into HTTP success.
      if (bridgePath && [401, 403].includes(error?.status) && req.method === "GET"
        && req.headers["sec-fetch-dest"] === "image" && !req.headers.range
        && !url.searchParams.has("download") && !url.searchParams.has("info")
        && claim.q?.kind === claim.k && claim.q.location === claim.l && claim.q.path === claim.p
        && /\.(png|jpe?g|webp)$/i.test(claim.p)) {
        res.writeHead(error.status, { "Content-Type": "image/gif", "Content-Length": String(emptyThumbnail.length),
          "X-Studio-Asset-Error": error.status === 401 ? "sign-in-required" : "access-denied",
          "X-Content-Type-Options": "nosniff" });
        res.end(emptyThumbnail);
        return true;
      }
      fail([401, 403].includes(error?.status) ? error.status : 503,
        error?.status === 401 ? (bridgePath ? "Open Geoportal and sign in to access this asset." : "Sign in to Studio to access this asset.")
          : error?.status === 403 ? "This asset is restricted to its publisher and selected ArcGIS groups."
          : "Studio could not verify current ArcGIS access. Try again later.");
      return true;
    }
    let object;
    try {
      object = await sources.openAsset({ kind: claim.k, location: claim.l, path: claim.p, ...(claim.s ? { service: true } : {}) }, claim.u, claim.t,
        req.headers.range, req.method === "HEAD" || url.searchParams.has("info"));
    } catch (error) {
      fail(error?.status === 403 || error?.status === 404 ? 404 : 502,
        error?.status === 403 ? "Imagery is no longer readable with Studio's configured storage connection." : "Imagery could not be read.");
      return true;
    }
    if (url.searchParams.has("info")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: claim.p.split("/").at(-1), size: object.size,
        preview: claim.q ? link(claim.q, claim.u, claim.t, claim.a) : null }));
      return true;
    }
    if (object.range === false) {
      res.writeHead(416, { "Content-Range": `bytes */${object.size}` });
      res.end();
      return true;
    }
    const extension = /\.[a-z0-9]+$/i.exec(claim.p)?.[0].toLowerCase() || "";
    const headers = { "Content-Type": contentTypes[extension] || "application/octet-stream", "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store", ...(object.etag ? { ETag: object.etag } : {}),
      ...(url.searchParams.has("download") ? { "Content-Disposition":
        `attachment; filename*=UTF-8''${encodeURIComponent(claim.p.split("/").at(-1)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))}` } : {}),
      "Content-Length": String(object.range ? object.range.end - object.range.start + 1 : object.size),
      ...(object.range ? { "Content-Range": `bytes ${object.range.start}-${object.range.end}/${object.size}` } : {}) };
    res.writeHead(object.range ? 206 : 200, headers);
    if (req.method === "HEAD" || !object.body) { object.body?.destroy?.(); res.end(); return true; }
    try { await pipeline(object.body, res); }
    catch { res.destroy(); }
    return true;
  }
  return { link, rewrite, handle, supportsGeoportal(target, owner) {
    return !!bridge?.config?.organizationId && !!bridge.linkBase(target) && owner.startsWith(bridge.config.organizationId + ":");
  } };
}

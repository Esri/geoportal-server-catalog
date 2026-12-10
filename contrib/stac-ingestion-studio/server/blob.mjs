import { readFile } from "node:fs/promises";
import { ManagedIdentityCredential } from "@azure/identity";
import { ContainerClient } from "@azure/storage-blob";
import { createRemoteJWKSet, jwtVerify, errors } from "jose";
import { parseBlobLocation } from "../src/blob-location.ts";
import { safePath } from "../src/workspace.ts";

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxRange = 1024 * 1024;
class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function validateBlobConfig(value) {
  if (!value || !["tenantId", "browserClientId", "apiClientId"].every(key => guid.test(value[key])))
    throw new Error("Blob configuration requires tenantId, browserClientId and apiClientId UUIDs.");
  const origin = new URL(value.publicOrigin);
  if (origin.protocol !== "https:" || origin.origin !== value.publicOrigin)
    throw new Error("Blob publicOrigin must be an HTTPS origin without a path or credentials.");
  if (value.managedIdentityClientId !== undefined && !guid.test(value.managedIdentityClientId))
    throw new Error("managedIdentityClientId must be a UUID.");
  if (!Array.isArray(value.allowedRoots) || !value.allowedRoots.length || value.allowedRoots.length > 20)
    throw new Error("Configure 1-20 approved container/folder URLs in allowedRoots.");
  const allowedRoots = value.allowedRoots.map(root => parseBlobLocation(root));
  return {
    tenantId: value.tenantId, browserClientId: value.browserClientId, apiClientId: value.apiClientId,
    publicOrigin: origin.origin, managedIdentityClientId: value.managedIdentityClientId, allowedRoots
  };
}
export async function loadBlobConfig(env = process.env) {
  if (!env.STUDIO_BLOB_CONFIG) return null;
  return validateBlobConfig(JSON.parse(await readFile(env.STUDIO_BLOB_CONFIG, "utf8")));
}
export function approvedLocation(config, value) {
  let location;
  try { location = parseBlobLocation(value); }
  catch (error) { throw new Problem(400, error.message); }
  if (!config.allowedRoots.some(root => location.containerUrl === root.containerUrl && location.prefix.startsWith(root.prefix)))
    throw new Problem(403, "This location is outside the approved storage roots.");
  return location;
}
function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
export function storageProblem(error) {
  if (error instanceof Problem) return error;
  if (error.statusCode === 403 || error.statusCode === 401)
    return new Problem(403, "Storage access denied. Check the runtime identity's Blob permissions and storage network rules.");
  if (error.statusCode === 404) return new Problem(404, "The storage container or blob was not found.");
  if (error.statusCode === 412) return new Problem(409, "The blob changed. Refresh the source before extracting again.");
  if (error.statusCode === 416) return new Problem(416, "The requested byte range is outside the blob.");
  if (error.name === "CredentialUnavailableError" || error.name === "AuthenticationRequiredError")
    return new Problem(503, "Managed identity is unavailable in this runtime.");
  if (error.name === "AbortError") return new Problem(504, "Storage request timed out or was cancelled.");
  console.error("Blob request failed; inspect runtime identity, storage availability and networking.");
  return new Problem(503, "Blob service unavailable. Check runtime identity and storage connectivity.");
}
export function createBlobBackend(config, dependencies = {}) {
  if (!config) return {
    enabled: false,
    async handle(req, res, url) {
      if (url.pathname === "/api/blob/config") json(res, 200, { enabled: false, message: "Blob access is not configured on this server." });
      else json(res, 503, { error: "Blob access is not configured on this server." });
    }
  };
  const issuer = `https://login.microsoftonline.com/${config.tenantId}/v2.0`;
  const key = dependencies.resolveKey || createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${config.tenantId}/discovery/v2.0/keys`), { timeoutDuration: 5000 });
  const credential = dependencies.credential || new ManagedIdentityCredential(
    config.managedIdentityClientId ? { clientId: config.managedIdentityClientId } : {}
  );
  const container = dependencies.containerClient || (url => new ContainerClient(url, credential, {
    retryOptions: { maxTries: 1, tryTimeoutInMs: 15000 }
  }));
  async function authorize(req) {
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !/^Bearer [A-Za-z0-9_.-]+$/.test(authorization) || authorization.length > 16000)
      throw new Problem(401, "Sign in to the application to use Blob storage.");
    let payload;
    try {
      ({ payload } = await jwtVerify(authorization.slice(7), key, {
        algorithms: ["RS256"], issuer, audience: config.apiClientId,
        requiredClaims: ["exp", "iat", "sub", "tid", "azp"]
      }));
    } catch (error) {
      if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout)
        throw new Problem(503, "Application sign-in verification is temporarily unavailable.");
      throw new Problem(401, "Application sign-in is invalid or expired. Sign in again.");
    }
    if (payload.tid !== config.tenantId || payload.azp !== config.browserClientId
      || typeof payload.scp !== "string" || !payload.scp.split(" ").includes("access_as_user")
      || !Array.isArray(payload.roles) || !payload.roles.includes("Imagery.Reader"))
      throw new Problem(403, "Your application account is not authorized for imagery access.");
  }
  async function download(client, offset, count, etag, signal) {
    const result = await client.download(offset, count, { conditions: { ifMatch: etag }, abortSignal: signal });
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(result.contentRange || "");
    if (!range || Number(range[1]) !== offset || Number(range[2]) < offset || Number(range[2]) >= offset + count
      || Number(range[3]) > 4 * 1024 ** 3 || result.etag !== etag)
      throw new Problem(502, "Storage did not return the expected bounded blob version.");
    const chunks = [];
    let length = 0;
    for await (const chunk of result.readableStreamBody) {
      length += chunk.length;
      if (length > count) throw new Problem(502, "Storage returned more bytes than requested.");
      chunks.push(chunk);
    }
    if (length !== Number(range[2]) - offset + 1) throw new Problem(502, "Storage returned an incomplete byte range.");
    return { body: Buffer.concat(chunks), contentRange: result.contentRange, etag };
  }
  return {
    enabled: true,
    async handle(req, res, url) {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "GET") { res.writeHead(405, { Allow: "GET" }); res.end(); return; }
      if (url.pathname === "/api/blob/config") {
        json(res, 200, {
          enabled: true, tenantId: config.tenantId, clientId: config.browserClientId,
          scope: `api://${config.apiClientId}/access_as_user`, publicOrigin: config.publicOrigin
        });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const abort = () => controller.abort();
      res.on("close", abort);
      try {
        await authorize(req);
        if (req.headers.origin && req.headers.origin !== config.publicOrigin)
          throw new Problem(403, "Requests must originate from the configured application.");
        if (!["/api/blob/list", "/api/blob/content"].includes(url.pathname))
          throw new Problem(404, "Unknown Blob operation.");
        const location = approvedLocation(config, url.searchParams.get("location") || "");
        const client = container(location.containerUrl);
        if (url.pathname === "/api/blob/list") {
          const files = [], skipped = [];
          let scanned = 0, skippedCount = 0;
          for await (const page of client.listBlobsFlat({ prefix: location.prefix, abortSignal: controller.signal }).byPage({ maxPageSize: 100 })) {
            for (const blob of page.segment.blobItems) {
              if (++scanned > 2000) throw new Problem(422, "More than 2,000 entries. Choose a smaller folder prefix.");
              if (!blob.name.startsWith(location.prefix)) throw new Problem(502, "Storage returned an out-of-scope entry.");
              const path = blob.name.slice(location.prefix.length);
              if (!/\.tiff?$/i.test(path) || !safePath(path)) {
                skippedCount++;
                if (skipped.length < 20) skipped.push({ path, reason: "Unsupported format or relative path." });
                continue;
              }
              if (files.length >= 500) throw new Problem(422, "More than 500 GeoTIFFs. Choose a smaller folder prefix.");
              const { contentLength: size, lastModified, etag } = blob.properties;
              const modified = lastModified?.getTime();
              if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modified) || !/^"[^"\r\n]{1,128}"$/.test(etag))
                throw new Problem(502, "Storage returned incomplete file metadata.");
              files.push({ path, size, modified, etag });
            }
          }
          const probe = files.find(file => file.size > 0 && file.size <= 4 * 1024 ** 3);
          if (probe) await download(client.getBlobClient(location.prefix + probe.path), 0, Math.min(16, probe.size), probe.etag, controller.signal);
          json(res, 200, { location: location.location, files, scanned, skipped, skippedCount, readVerified: !!probe });
        } else {
          const path = url.searchParams.get("path") || "";
          if (!safePath(path) || !/\.tiff?$/i.test(path)) throw new Problem(400, "Select a supported relative GeoTIFF path.");
          const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || "");
          const start = Number(range?.[1]), end = Number(range?.[2]);
          if (!range || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start
            || end >= 4 * 1024 ** 3 || end - start + 1 > maxRange)
            throw new Problem(416, "Request one explicit byte range of at most 1 MiB within the 4 GiB limit.");
          const etag = req.headers["if-match"];
          if (typeof etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(etag))
            throw new Problem(400, "Refresh the source to obtain its blob version.");
          const result = await download(client.getBlobClient(location.prefix + path), start, end - start + 1, etag, controller.signal);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream", "Content-Length": result.body.length,
            "Content-Range": result.contentRange, "Accept-Ranges": "bytes", ETag: etag
          });
          res.end(result.body);
        }
      } catch (error) {
        const problem = storageProblem(error);
        if (!res.destroyed) json(res, problem.status, { error: problem.message });
      } finally { clearTimeout(timer); res.off("close", abort); }
    }
  };
}

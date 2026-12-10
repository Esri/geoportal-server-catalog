import { isObject } from "../src/domain.ts";
import { SourceError, sourceProblem } from "./sources.mjs";

export function createCloudSources({ identity, sources, targets, defaultTarget, registry, staticStac, sdma }) {
  let activeHarvests = 0;
  const harvest = async read => {
    if (activeHarvests >= 2) throw new SourceError(429, "Two source harvests are already running. Try again after one finishes.");
    activeHarvests++;
    try { return await read(); } finally { activeHarvests--; }
  };
  return async (req, res, url) => {
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method !== "POST" || !["/api/sources/registry", "/api/sources/stac-crawl", "/api/sources/sdma-assets", "/api/sources/connections", "/api/sources/list",
        "/api/sources/extract", "/api/sources/products-list", "/api/sources/products-extract",
        "/api/sources/forget-key", "/api/sources/thumbnail"].includes(url.pathname))
        throw new SourceError(405, "Use a supported cloud source operation.");
      const session = await identity.authorize(req);
      if (!req.studioBearerPrincipal && req.headers["x-studio-csrf"] !== session.csrf)
        throw new SourceError(403, "Invalid Studio source request token. Refresh your Studio sign-in.");
      if (req.headers["content-type"]?.split(";")[0] !== "application/json")
        throw new SourceError(415, "Send application/json.");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) throw new SourceError(413, "Source requests are limited to 32 KiB.");
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw new SourceError(400, "Invalid source JSON."); }
      if (url.pathname === "/api/sources/registry") {
        if (!registry || !req.studioAccount?.key) throw new SourceError(503, "Account source registration is not configured.");
        json(200, await registry.operate(req.studioAccount.key, input));
        return;
      }
      if (url.pathname === "/api/sources/stac-crawl") {
        if (!staticStac) throw new SourceError(503, "STAC discovery is not configured.");
        if (!isObject(input) || input.consent !== true || Object.keys(input).some(key => !["url", "consent"].includes(key)))
          throw new SourceError(400, "Provide the STAC source URL and explicit discovery consent only.");
        json(200, await harvest(() => staticStac.crawl(input.url)));
        return;
      }
      if (url.pathname === "/api/sources/sdma-assets") {
        if (!sdma) throw new SourceError(503, "No SDMA project is configured for harvesting.");
        if (!isObject(input) || input.consent !== true || typeof input.connectionId !== "string"
          || !/^[a-z][a-z0-9-]{0,39}$/.test(input.connectionId) || Object.keys(input).some(k => !["connectionId", "assetId", "consent"].includes(k)))
          throw new SourceError(400, "Provide an approved SDMA connection ID, optional asset ID and explicit discovery consent.");
        json(200, await harvest(() => sdma.harvest(input.connectionId, req.studioAccount?.key, input.assetId)));
        return;
      }
      if (!isObject(input) || !["azure", "s3"].includes(input.kind))
        throw new SourceError(400, "Provide an Azure Blob URL or S3 path.");
      if (url.pathname === "/api/sources/connections") {
        if (input.kind !== "s3" || Object.keys(input).some(key => key !== "kind"))
          throw new SourceError(400, "Request approved S3 connections without runtime overrides.");
        json(200, sources.connections(session.username, defaultTarget() || targets()[0]?.id || "runtime-cloud"));
        return;
      }
      const allowed = url.pathname.endsWith("/products-list") ? ["kind", "location"]
        : url.pathname.endsWith("/products-extract") ? ["kind", "location", "key"]
        : url.pathname.endsWith("/list") ? ["kind", "location", "credential", "cursor", "folder"]
        : url.pathname.endsWith("/forget-key") ? ["kind", "location"]
        : url.pathname.endsWith("/thumbnail")
          ? ["kind", "location", "path", "etag", "thumbnailPath", "thumbnailHref", "expectedHref"]
          : ["kind", "location", "path", "size", "modified", "etag", "filenameTimezone"];
      if (Object.keys(input).some(key => !allowed.includes(key)))
        throw new SourceError(400, "Source requests cannot override identities or runtime settings.");
      if (input.filenameTimezone !== undefined && input.filenameTimezone !== "UTC")
        throw new SourceError(400, "Filename timezone must be UTC when configured.");
      const targetId = sources.cloudTarget(input, session.username, defaultTarget() || targets()[0]?.id || "runtime-cloud");
      const result = url.pathname.endsWith("/forget-key") ? { forgotten: await sources.forgetKey(input, session.username) }
        : url.pathname.endsWith("/list")
        ? await sources.list(input, session.username, targetId, { runtimeIdentity: true, paged: true })
        : url.pathname.endsWith("/products-list")
        ? await sources.productInventory(input, session.username, targetId, true)
        : url.pathname.endsWith("/products-extract")
        ? await sources.extractProductForSource(input, session.username, targetId, true)
        : url.pathname.endsWith("/thumbnail")
        ? await sources.writeThumbnail(input, session.username, targetId, true, req.studioAccount?.key)
        : await sources.extract(input, session.username, targetId, undefined, undefined, true, req.studioAccount?.key);
      json(200, result);
    } catch (error) {
      const problem = error.status ? error : sourceProblem(error);
      if (!res.destroyed) json(problem.status, { error: problem.message, ...(error.needsKey ? { needsKey: true } : {}),
        ...(problem.code === "extraction_busy" ? { code: "extraction_busy" } : {}) });
    }
  };
}

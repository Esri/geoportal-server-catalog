import { MAX_COLLECTION_ITEMS, isObject } from "../src/domain.ts";
import { SourceError, sourceProblem } from "./sources.mjs";

// A background read may outlast a browser tab, so it gets far more time than the 90 seconds a waiting page is given.
const BACKGROUND_CRAWL_MS = 20 * 60e3;
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const hostOf = value => { try { return new URL(value).hostname; } catch { return "catalog"; } };
const validName = name => typeof name === "string" && name.trim().length >= 1 && name.length <= 80 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name);

export function createCloudSources({ identity, sources, targets, defaultTarget, registry, staticStac, sdma, jobs }) {
  let activeHarvests = 0;
  const reserve = () => {
    if (activeHarvests >= 2) throw new SourceError(429, "Two source harvests are already running. Try again after one finishes.");
    activeHarvests++;
    let held = true;
    return () => { if (held) { held = false; activeHarvests--; } };
  };
  const harvest = async read => {
    const release = reserve();
    try { return await read(); } finally { release(); }
  };
  function startCatalogRead(owner, { url, name }) {
    const release = reserve();
    try {
      return jobs.start({
        owner, kind: "harvest", title: `Read STAC catalog "${name || hostOf(url)}"`, meta: { url, ...(name ? { name } : {}) },
        async run(job) {
          try {
            job.event("info", "Reading the catalog…");
            let reported = 0;
            const result = await staticStac.crawl(url, { signal: job.signal, timeoutMs: BACKGROUND_CRAWL_MS,
              onProgress({ documents, items }) {
                job.progress({ done: documents, unit: "documents", note: `${plural(items, "item")} found` });
                if (Math.floor(documents / 500) > reported) {
                  reported = Math.floor(documents / 500);
                  job.event("info", `Read ${plural(documents, "document")} so far; ${plural(items, "item")} found.`);
                }
              } });
            if (result?.truncated && result.truncationReason) job.event("warning", result.truncationReason);
            return result;
          } finally { release(); }
        },
        describe: error => (error.status ? error : sourceProblem(error)).message,
        summarize: result => `Found ${plural(result.itemCount, "item")} in ${plural(result.documentsFetched, "document")}.`
          + (result.truncated && result.truncationReason ? ` ${result.truncationReason}` : "")
          + (result.itemCount > MAX_COLLECTION_ITEMS ? ` Studio reviews up to ${MAX_COLLECTION_ITEMS} items at once; narrow the catalog or collection URL before reviewing.` : "")
      });
    } catch (error) { release(); throw error; }
  }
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
        if (isObject(input) && input.operation === "list-all") {
          if (Object.keys(input).length !== 1) throw new SourceError(400, "Invalid source registration request.");
          // Checked live: a session's cached role can lag an administrator's removal.
          await identity.authorize(req, "admin", "Only Studio administrators can see every account's registered sources.");
          json(200, await registry.all(req.studioAccount.key));
          return;
        }
        json(200, await registry.operate(req.studioAccount.key, input, { username: req.studioAccount.username }));
        return;
      }
      if (url.pathname === "/api/sources/stac-crawl") {
        if (!staticStac) throw new SourceError(503, "STAC discovery is not configured.");
        const queued = isObject(input) && "background" in input;
        const allowed = queued ? ["url", "consent", "background", "name"] : ["url", "consent"];
        if (!isObject(input) || input.consent !== true || Object.keys(input).some(key => !allowed.includes(key)))
          throw new SourceError(400, "Provide the STAC source URL and explicit discovery consent only.");
        if (!queued) {
          json(200, await harvest(() => staticStac.crawl(input.url)));
          return;
        }
        if (input.background !== true || (input.name !== undefined && !validName(input.name)))
          throw new SourceError(400, "Provide background as true and, optionally, a catalog name of up to 80 characters on one line.");
        if (!jobs || !req.studioAccount?.key) throw new SourceError(503, "Background reading is not available.");
        staticStac.check?.(input.url);
        json(202, { job: startCatalogRead(req.studioAccount.key, { url: input.url, name: input.name?.trim() }) });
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

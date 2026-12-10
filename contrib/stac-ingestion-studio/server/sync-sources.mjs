import { AutomationError, digest } from "./automation.mjs";
import { buildItem, extractedDraft, importItems, isObject, validateUrl } from "../src/domain.ts";
import { assetUrl, safePath } from "../src/workspace.ts";
import { SourceError } from "./sources.mjs";

function identify(item, workflow, key) {
  const result = structuredClone(item);
  result.properties = { ...result.properties, "studio:source_id": result.id,
    ...(result.collection ? { "studio:source_collection": result.collection } : {}) };
  result.id = `${workflow.id}-${digest(key).slice(0, 32)}`;
  return result;
}
async function jsonResponse(response) {
  if (!response.ok || !response.headers.get("content-type")?.includes("json"))
    throw new AutomationError(`STAC source returned HTTP ${response.status} or a non-JSON response.`, 502);
  const reader = response.body?.getReader();
  if (!reader) throw new AutomationError("STAC response has no body.", 502);
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 5 * 1024 ** 2) { await reader.cancel(); throw new AutomationError("STAC page exceeds 5 MiB. Use smaller server pages.", 422); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new AutomationError("STAC source returned invalid JSON.", 502); }
}
export async function discoverStac(workflow, dependencies = {}) {
  const fetcher = dependencies.fetch || fetch;
  const queue = [{ url: workflow.source.url, method: "GET", chain: 0 }];
  const visited = new Set(), records = [], ids = new Set();
  const chains = new Map();
  let nextChain = 1;
  const signal = AbortSignal.timeout(120000);
  while (queue.length) {
    signal.throwIfAborted();
    const request = queue.shift();
    let chain = chains.get(request.chain);
    if (!chain) {
      chain = { returned: 0, matched: null };
      chains.set(request.chain, chain);
    }
    if (validateUrl(request.url) || !workflow.source.allowedRoots.some(root => request.url.startsWith(root)))
      throw new AutomationError("STAC traversal left the administrator-approved URL roots.", 403);
    const signature = digest(request);
    if (visited.has(signature)) throw new AutomationError("STAC pagination/catalog cycle detected; no partial scan published.", 422);
    if (visited.size >= 200) throw new AutomationError("STAC scan exceeds 200 pages. Narrow the source query.", 422);
    visited.add(signature);
    const response = await fetcher(request.url, { method: request.method, redirect: "error", signal,
      headers: { Accept: "application/geo+json, application/json", ...(request.body ? { "Content-Type": "application/json" } : {}) },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}) });
    const document = await jsonResponse(response);
    if (!isObject(document) || !["Feature", "FeatureCollection", "Catalog", "Collection"].includes(document.type))
      throw new AutomationError("Use a STAC Catalog, Collection, Item or API items/search URL.", 422);
    const features = document.type === "Feature" ? [document] : document.type === "FeatureCollection" ? document.features : [];
    if (!Array.isArray(features)) throw new AutomationError("STAC source has no valid features array.", 422);
    if (document.numberMatched !== undefined && (!Number.isSafeInteger(document.numberMatched) || document.numberMatched < 0))
      throw new AutomationError("STAC result count is invalid; completeness cannot be checked.", 422);
    if (document.type === "FeatureCollection") {
      if (document.numberMatched !== undefined) {
        if (chain.matched !== null && chain.matched !== document.numberMatched)
          throw new AutomationError("STAC query result count changed between pages; completeness cannot be checked.", 422);
        chain.matched = document.numberMatched;
      }
      chain.returned += features.length;
      if (chain.matched !== null && chain.returned > chain.matched)
        throw new AutomationError("STAC query returned more results than its reported numberMatched.", 422);
    }
    for (const raw of features) {
      if (!isObject(raw) || typeof raw.id !== "string" || !raw.id || !isObject(raw.assets))
        throw new AutomationError("STAC source contains a record without a stable ID or assets.", 422);
      if (records.length >= 5000) throw new AutomationError("STAC scan exceeds 5,000 records. Narrow the configured query.", 422);
      const item = structuredClone(raw);
      for (const asset of Object.values(item.assets)) {
        if (!isObject(asset) || typeof asset.href !== "string") throw new AutomationError("STAC asset URL missing.", 422);
        asset.href = new URL(asset.href, request.url).href;
      }
      if (Array.isArray(item.links)) for (const link of item.links) {
        if (isObject(link) && typeof link.href === "string") link.href = new URL(link.href, request.url).href;
      }
      const key = `${raw.collection || ""}/${raw.id}`;
      if (ids.has(key)) throw new AutomationError("STAC source returned duplicate scene IDs in the same collection.", 422);
      ids.add(key);
      records.push({ key, version: digest(item), prepare: async () => {
        const identified = identify(item, workflow, key);
        const draft = importItems(identified, "Automatic STAC source")[0];
        return buildItem(draft, workflow.collection.id);
      } });
    }
    const links = Array.isArray(document.links) ? document.links : [];
    for (const link of links) {
      if (!isObject(link) || !["next", "item", "child", "items"].includes(link.rel)) continue;
      if (document.type === "Feature") continue;
      if (typeof link.href !== "string" || !["GET", "POST"].includes(link.method || "GET"))
        throw new AutomationError("Unsupported STAC traversal link.", 422);
      const body = link.merge === true ? { ...(request.body || {}), ...(link.body || {}) } : link.body;
      if (body !== undefined && (!isObject(body) || JSON.stringify(body).length > 16000))
        throw new AutomationError("Invalid STAC pagination request body.", 422);
      queue.push({ url: new URL(link.href, request.url).href, method: link.method || "GET",
        chain: link.rel === "next" ? request.chain : nextChain++,
        ...(body ? { body } : {}) });
      if (queue.length > 5000) throw new AutomationError("STAC catalog has too many traversal links.", 422);
    }
  }
  for (const chain of chains.values()) {
    if (chain.matched !== null && chain.returned !== chain.matched)
      throw new AutomationError(`STAC query returned ${chain.returned} of ${chain.matched} matched results; pagination is incomplete.`, 422);
  }
  return { records, diagnostics: [] };
}
export function createSyncDiscovery(sources, dependencies = {}) {
  return async workflow => {
    if (workflow.source.kind === "stac") return discoverStac(workflow, dependencies);
    if (!sources?.enabled) throw new AutomationError("Runtime source readers are not configured.", 503);
    const productMode = workflow.source.mode === "products";
    const runtime = workflow.source.runtime === true;
    const user = runtime ? workflow.sourceUser : workflow.owner;
    const source = { kind: workflow.source.kind, location: workflow.source.location };
    const inventory = await sources.list(runtime ? source : workflow.source, user, workflow.targetId,
      { products: productMode, runtimeIdentity: runtime });
    // Matches interactive extraction: private Blob sources link to their container URL.
    if (runtime && !inventory.assetBase && source.kind === "azure")
      inventory.assetBase = source.location.endsWith("/") ? source.location : source.location + "/";
    if (!inventory.assetBase) throw new AutomationError("Configure stable HTTPS asset hosting for this source before enabling ingestion.", 422);
    if (productMode) {
      const groups = sources.productGroups(inventory.files);
      const records = [], recordKeys = new Set(), inventoryPaths = new Set(inventory.files.map(file => file.path));
      for (const group of groups.packages) {
        let result;
        try {
          result = await sources.extractProduct({ ...workflow.source, key: group.key,
            files: group.files, prefix: group.prefix }, workflow.owner, workflow.targetId,
            workflow.source.runtime === true);
        } catch (error) {
          if (error instanceof SourceError && error.status === 422)
            throw new AutomationError(error.message, 422);
          throw error;
        }
        const entries = Array.isArray(result.items) ? result.items
          : isObject(result.item) ? [{ item: result.item, assetPaths: result.facts?.assetPaths,
            facts: result.facts, warnings: result.warnings }] : [];
        if (!entries.length || entries.length > 5000)
          throw new AutomationError("Product reader returned no items or exceeded the 5,000-item package limit.", 422);
        for (const entry of entries) {
          if (!isObject(entry) || !isObject(entry.item) || !isObject(entry.item.assets))
            throw new AutomationError("Product reader returned an invalid item contract.", 422);
          const item = structuredClone(entry.item);
          for (const [assetKey, asset] of Object.entries(item.assets)) {
            const sourcePath = entry.assetPaths?.[assetKey] || result.facts?.assetPaths?.[assetKey];
            if (!isObject(asset) || typeof asset.href !== "string" || typeof sourcePath !== "string")
              throw new AutomationError("Product asset reference is missing.", 422);
            let path;
            if (sourcePath.startsWith("source:")) {
              const reference = sourcePath.slice("source:".length);
              const candidates = [reference, group.prefix + reference].filter(candidate => safePath(candidate));
              path = candidates.find(candidate => inventoryPaths.has(candidate));
            } else {
              const candidate = group.prefix + sourcePath;
              if (safePath(sourcePath) && group.files.some(file => file.path === candidate)) path = candidate;
            }
            if (!path || !inventoryPaths.has(path))
              throw new AutomationError("Product asset reference is missing or outside the approved source inventory.", 422);
            asset.href = assetUrl(inventory.assetBase, path);
          }
          const sourceKey = `${group.key}/${item.id}`;
          if (recordKeys.has(sourceKey))
            throw new AutomationError("Product reader returned duplicate item IDs within a source dataset.", 422);
          recordKeys.add(sourceKey);
          const extractionFacts = entry.facts || result.facts || {};
          const extractionWarnings = entry.warnings || result.warnings || [];
          item.properties = { ...item.properties,
            "studio:extraction_facts": extractionFacts,
            "studio:extraction_warnings": extractionWarnings };
          const version = digest([group.files.map(file => [file.path, file.etag, file.size]), item]);
          records.push({
            key: sourceKey, version,
            prepare: async () => buildItem(
              importItems(identify(item, workflow, sourceKey), "Automatic product source")[0],
              workflow.collection.id)
          });
        }
      }
      return { diagnostics: groups.diagnostics, records };
    }
    return { diagnostics: inventory.skippedCount ? [`${inventory.skippedCount} files were not recognized. Use products mode for vendor scenes.`] : [],
      records: inventory.files.map(file => ({
        key: file.path, version: digest([file.etag, file.size]),
        prepare: async () => {
          const { previews, ...entry } = file;
          const metadata = runtime
            ? await sources.extract({ ...source, ...entry }, user, workflow.targetId, undefined, undefined, true, workflow.studioAccount)
            : await sources.extract({ ...workflow.source, ...entry }, workflow.owner, workflow.targetId);
          const draft = extractedDraft(metadata, file.path);
          draft.href = assetUrl(inventory.assetBase, file.path);
          const links = (previews || []).map(path => assetUrl(inventory.assetBase, path)).filter(Boolean);
          if (links.length) draft.previews = links;
          draft.id = `${workflow.id}-${digest(file.path).slice(0, 32)}`;
          return buildItem(draft, workflow.collection.id);
        }
      })) };
  };
}

import { isObject, validateUrl } from "../src/domain.ts";
import { publicGet, publicHostname, readHarvestJson } from "./harvest-http.mjs";
import { SourceError } from "./sources.mjs";

const MAX_DEPTH = 12, MAX_ITEMS = 2000, MAX_DOCUMENTS = 4000, MAX_QUEUE = 20000, MAX_PAGES = 100;
const MAX_DOC_BYTES = 5 * 1024 ** 2, MAX_TOTAL_BYTES = 32 * 1024 ** 2;
const STAC_VERSIONS = ["1.0.0", "1.1.0"];

function absoluteHref(href, base) {
  if (typeof href !== "string" || !href || href.length > 2000 || /[\\\u0000-\u001f]/.test(href))
    throw new SourceError(422, "Invalid or oversized link in the STAC source.");
  try { return new URL(href, base).href; }
  catch { throw new SourceError(422, "Invalid link in the STAC source."); }
}

function documentScope(root) {
  const parsed = new URL(root);
  const prefix = /\.(?:geo)?json$/i.test(parsed.pathname) ? new URL(".", parsed).pathname : parsed.pathname;
  return href => {
    const url = new URL(href);
    if (url.protocol !== "https:") throw new SourceError(422, "Refusing a non-HTTPS STAC document link.");
    if (href.length > 2000 || validateUrl(href) || sensitiveParameters(url) || !publicHostname(url.hostname) || url.port
      || /%(?:2[35ef]|3[fb]|5c|0[0-9a-f]|1[0-9a-f]|7f)|;/i.test(url.pathname))
      throw new SourceError(422, "STAC documents require stable public HTTPS URLs without ambiguous paths, credentials or signed parameters.");
    if (url.origin !== parsed.origin || !(url.pathname === prefix || url.pathname.startsWith(prefix.endsWith("/") ? prefix : prefix + "/")))
      throw new SourceError(422, "A document link leaves the selected STAC origin or path. Select its root separately.");
    return url.href;
  };
}

function readOnly(link) {
  if (link.method !== undefined && link.method !== "GET" || ["headers", "body", "merge"].some(key => key in link))
    throw new SourceError(422, "STAC discovery follows only plain GET links, without custom headers or a request body.");
}

function sensitiveParameters(url) {
  return [...url.searchParams.keys()].some(k => /^(?:signature|policy|key-pair-id|authorization|client_secret)$/i.test(k));
}

function checkMetadataUrl(_key, value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { return value; }
  // Metadata may cite an external HTTP vocabulary URI or fragment. It is
  // never fetched, but signed links must not enter the caller's review data.
  url.protocol = "https:"; url.hash = "";
  if (validateUrl(url.href) || sensitiveParameters(url))
    throw new SourceError(422, "A STAC Item contains a credential-bearing URL. Request stable upstream asset and metadata URLs.");
  return value;
}

async function fetchDocument(start, scope, signal, fetcher, budget) {
  let url = start;
  for (let hop = 0; hop <= 5; hop++) {
    let response;
    try { response = await fetcher(scope(url), { method: "GET", redirect: "manual", signal,
      headers: { Accept: "application/json, application/geo+json" } }); }
    catch (error) {
      if (error instanceof SourceError || signal.aborted) throw error;
      throw new SourceError(502, "Could not reach the public STAC source.");
    }
    if (![301, 302, 303, 307, 308].includes(response.status))
      return { document: await readHarvestJson(response, MAX_DOC_BYTES, budget), url };
    await response.body?.cancel();
    url = scope(absoluteHref(response.headers.get("location"), url));
  }
  throw new SourceError(502, "Too many STAC source redirects.");
}

function requireVersion(value) {
  if (!STAC_VERSIONS.includes(value?.stac_version))
    throw new SourceError(422, `STAC document has no supported "stac_version" (expected ${STAC_VERSIONS.join(" or ")}).`);
}

function rootScope(rootUrl) {
  if (typeof rootUrl !== "string" || !rootUrl || rootUrl.length > 2000 || validateUrl(rootUrl))
    throw new SourceError(400, "Provide a stable public HTTPS STAC catalog, collection or items URL without credentials or signed parameters.");
  const scope = documentScope(rootUrl);
  return { scope, root: scope(absoluteHref(rootUrl)) };
}

/** Throws the same refusal a crawl would, without reading anything. */
export const checkCrawlUrl = rootUrl => rootScope(rootUrl).root;

const cancelled = () => new SourceError(409, "The crawl was cancelled.");

/**
 * Reads a STAC catalog, collection or API under rootUrl. A caller may pass `signal` to cancel, `timeoutMs` to change the
 * 90-second budget (a crawl that runs out keeps what it read and reports why), and `onProgress({documents, items})`,
 * called before each document is read and once at the end.
 */
export async function crawlStaticStac(rootUrl, dependencies = {}, { signal: cancel, timeoutMs = 90000, onProgress } = {}) {
  const { scope, root } = rootScope(rootUrl);
  const signal = cancel ? AbortSignal.any([AbortSignal.timeout(timeoutMs), cancel]) : AbortSignal.timeout(timeoutMs);
  const queue = [{ url: root, depth: 0 }], scheduled = new Set([root]), visited = new Set(), seenItems = new Set();
  const budget = { remaining: MAX_TOTAL_BYTES };
  const items = [];
  let documentsFetched = 0, pages = 0, outputBytes = 0, truncationReason = "", itemCapped = false;
  function baseOf(document, url) {
    const link = Array.isArray(document.links) && document.links.find(l => l?.rel === "self" && typeof l.href === "string");
    return link ? scope(absoluteHref(link.href, url)) : url;
  }
  function addItem(raw, url) {
    if (items.length >= MAX_ITEMS) {
      itemCapped = true;
      truncationReason = `The crawl stopped after discovering ${MAX_ITEMS.toLocaleString()} items. Narrow the source URL.`;
      return;
    }
    if (raw?.type !== "Feature") throw new SourceError(422, "Expected STAC Items in the features array.");
    requireVersion(raw);
    if (typeof raw.id !== "string" || !raw.id) throw new SourceError(422, 'A STAC Item has no "id".');
    if (!isObject(raw.properties)) throw new SourceError(422, 'A STAC Item has no "properties".');
    if (!isObject(raw.assets)) throw new SourceError(422, 'A STAC Item has no "assets".');
    const key = JSON.stringify([raw.collection ?? "", raw.id]);
    if (seenItems.has(key)) throw new SourceError(422, `Duplicate STAC item ID "${raw.id}" within a collection.`);
    seenItems.add(key);
    const base = baseOf(raw, url);
    const assets = Object.values(raw.assets), links = Array.isArray(raw.links) ? raw.links : [];
    if (assets.length + links.length > 2048) throw new SourceError(422, "A STAC Item has too many asset and metadata links.");
    for (const asset of assets) if (typeof asset?.href === "string") asset.href = absoluteHref(asset.href, base);
    for (const link of links) if (typeof link?.href === "string")
      link.href = link.rel === "self" ? base : absoluteHref(link.href, base);
    outputBytes += Buffer.byteLength(JSON.stringify(raw, checkMetadataUrl));
    if (outputBytes > MAX_TOTAL_BYTES) throw new SourceError(422, "Resolved STAC metadata exceeds the harvest byte limit.");
    items.push(raw);
  }
  function enqueue(link, base, depth, expected) {
    readOnly(link);
    const url = scope(absoluteHref(link.href, base));
    if (scheduled.has(url)) {
      if (link.rel === "next") throw new SourceError(422, "The STAC source repeated a pagination link.");
      return;
    }
    if (expected && pages >= MAX_PAGES) { truncationReason = `The crawl reached its ${MAX_PAGES}-page API limit. Narrow the source URL.`; return; }
    if (depth > MAX_DEPTH) { truncationReason = `The crawl reached its maximum depth of ${MAX_DEPTH}. Narrow the source URL.`; return; }
    if (queue.length >= MAX_QUEUE) { truncationReason = "The crawl reached its catalog link limit. Narrow the source URL."; return; }
    scheduled.add(url);
    queue.push({ url, depth, expected });
  }
  function catalogLinks(document, url, depth) {
    requireVersion(document);
    const base = baseOf(document, url);
    const links = Array.isArray(document.links) ? document.links.filter(isObject) : [];
    const apiItems = links.some(l => l.rel === "items" && jsonLink(l));
    const children = links.some(l => l.rel === "child" && jsonLink(l));
    const apiLanding = document.type === "Catalog" && Array.isArray(document.conformsTo) && document.conformsTo.some(uri =>
      typeof uri === "string" && /^https?:\/\/api\.stacspec\.org\/v1(?:\.\d+){2}\/(?:core|collections|ogcapi-features)\/?$/.test(uri));
    for (const link of links) {
      if (!jsonLink(link)) continue;
      if (link.rel === "items") enqueue(link, base, depth + 1, "features");
      else if (link.rel === "child" || link.rel === "item" && !apiItems) enqueue(link, base, depth + 1);
      else if (link.rel === "data" && apiLanding && !children) enqueue(link, base, depth + 1, "collections");
    }
  }
  function jsonLink(link) {
    return !link.type || /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(link.type);
  }
  while (queue.length && !itemCapped) {
    if (cancel?.aborted) throw cancelled();
    onProgress?.({ documents: documentsFetched, items: items.length });
    if (documentsFetched >= MAX_DOCUMENTS) { truncationReason = "The crawl reached its STAC document limit. Narrow the source URL."; break; }
    const task = queue.shift();
    if (task.expected && pages >= MAX_PAGES) { truncationReason = `The crawl reached its ${MAX_PAGES}-page API limit. Narrow the source URL.`; continue; }
    if (visited.has(task.url)) continue;
    let fetched;
    try { fetched = await fetchDocument(task.url, scope, signal, dependencies.fetch || publicGet, budget); }
    catch (error) {
      if (cancel?.aborted) throw cancelled();
      if (signal.aborted) { truncationReason = "The crawl reached its time limit. Narrow the source URL."; break; }
      throw error;
    }
    documentsFetched++;
    const { document, url } = fetched;
    if (visited.has(url)) {
      if (task.expected) throw new SourceError(422, "The STAC source redirected to a previously read page.");
      continue;
    }
    visited.add(task.url); visited.add(url); scheduled.add(url);
    if (!isObject(document)) throw new SourceError(422, "Expected a STAC JSON object.");
    const features = document.type === "FeatureCollection", collections = !document.type && Array.isArray(document.collections);
    if (task.expected === "features" && !features || task.expected === "collections" && !collections)
      throw new SourceError(422, "The STAC API link did not return the expected page type.");
    if (features || collections) {
      if (++pages > MAX_PAGES) { truncationReason = `The crawl reached its ${MAX_PAGES}-page API limit. Narrow the source URL.`; break; }
      const base = baseOf(document, url);
      if (features) {
        if (!Array.isArray(document.features)) throw new SourceError(422, "Invalid STAC API features array.");
        for (const item of document.features) { addItem(item, base); if (itemCapped) break; }
      } else {
        for (const collection of document.collections) {
          if (collection?.type !== "Collection") throw new SourceError(422, "Expected STAC Collections in the collections array.");
          catalogLinks(collection, base, task.depth);
        }
      }
      if (!itemCapped && Array.isArray(document.links))
        for (const link of document.links) if (link?.rel === "next" && jsonLink(link))
          enqueue(link, base, task.depth, features ? "features" : "collections");
    } else if (document.type === "Feature") addItem(document, url);
    else if (["Catalog", "Collection"].includes(document.type)) catalogLinks(document, url, task.depth);
    else throw new SourceError(422, "Expected a STAC Catalog, Collection, Item or API items/collections page.");
  }
  onProgress?.({ documents: documentsFetched, items: items.length });
  return { items, itemCount: items.length, documentsFetched, truncated: !!truncationReason,
    ...(truncationReason ? { truncationReason } : {}) };
}

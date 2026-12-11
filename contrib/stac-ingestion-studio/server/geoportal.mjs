import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { MAX_COLLECTION_ITEMS, buildItem, exportCollection, importItems, isObject, issues, validDatetime } from "../src/domain.ts";
import { sourceProblem } from "./sources.mjs";
import { isoMetadata, xmlText } from "../src/iso-metadata.ts";
import { ThumbnailError } from "./thumbnails.mjs";
import { AutomationError, assertCoverage } from "./automation.mjs";
import { AuthenticationError, StudioSessionRequired, authenticationDescriptor, createBrowserAuthentication, discoverAuthentication, exchangeArcGISAuthorization, refreshArcGISAuthorization, resolveAppPath, validateAuthentication } from "./geoportal-auth.mjs";
import { spatialCapabilities } from "./spatial-capabilities.mjs";
import { destinationRequests } from "./destination-requests.mjs";
import { fileDocument, vaultDocument } from "./document-store.mjs";
import { fileReceipts } from "./receipt-store.mjs";

const lifetime = 30 * 60 * 1000;
// An import runs as long as its size needs, but never past the sign-in that authorizes it.
const importBudget = count => Math.min(lifetime, Math.max(10 * 60 * 1000, count * 6000));
const itemsPhrase = count => `${count} item${count === 1 ? "" : "s"}`;
const needsAttention = count => `${itemsPhrase(count)} ${count === 1 ? "needs" : "need"} attention`;
// What the background job list shows while an import runs. It only reads the receipt's job and never changes it.
function importReport(handle, job) {
  const total = job.items.length, step = Math.max(1, Math.min(100, Math.ceil(total / 4)));
  handle.progress({ done: 0, total, unit: "items" });
  return {
    widened: applied => handle.event(applied ? "info" : "warning", applied
      ? "Widened the collection's extent to fit the items you approved."
      : "The collection's extent could not be widened, so the items outside it were not published."),
    collection: () => handle.event("info", job.mode === "create"
      ? `Created the collection "${job.collectionId}".` : `Adding to the existing collection "${job.collectionId}".`),
    processed(done) {
      const needs = job.items.filter(item => item.error).length;
      handle.progress({ done, total, unit: "items", ...(needs ? { note: needsAttention(needs) } : {}) });
      if (done % step === 0 || done === total)
        handle.event(needs ? "warning" : "info", `Processed ${done} of ${itemsPhrase(total)}.${needs ? ` ${needsAttention(needs)}.` : ""}`);
    },
    verifying: () => handle.event("info", "Checking that every item is in the catalog."),
    finish() {
      if (job.state === "completed")
        return handle.finish("completed", `Published ${itemsPhrase(total)} to "${job.collectionId}" and confirmed ${total === 1 ? "it" : "them"} in the catalog.`);
      return handle.finish(job.state === "failed" ? "failed" : "attention", job.error || "The import did not finish. Check the saved result.");
    }
  };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class Problem extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.code = extra.code; this.details = extra.details; }
}
// Private viewing is optional: every refusal carrying this code is cleared by reviewing again with the original links.
const privateViewingProblem = (status, message, details) => new Problem(status, message, { code: "private_viewing", details });
function rejectionDetail(value, authorization) {
  if (!isObject(value) || typeof value.message !== "string") return "";
  let message = value.message;
  const diagnoses = {
    mapper_parsing_exception: "Search index rejected an item field or its type.",
    document_parsing_exception: "Search index could not parse the item.",
    strict_dynamic_mapping_exception: "Search index rejected a field not allowed by its mapping.",
    cluster_block_exception: "Search index blocked the write; check index blocks and disk capacity.",
    security_exception: "Search index denied the receiver's write permission.",
    illegal_argument_exception: "Search index rejected an argument; inspect its mapping and receiver logs."
  };
  const types = new Set();
  function collect(detail, depth = 0) {
    if (depth > 4) return;
    if (Array.isArray(detail)) { for (const entry of detail.slice(0, 10)) collect(entry, depth + 1); }
    else if (isObject(detail)) {
      if (typeof detail.type === "string" && Object.hasOwn(diagnoses, detail.type)) types.add(detail.type);
      for (const key of ["error", "root_cause", "caused_by"]) collect(detail[key], depth + 1);
    }
  }
  collect(value.detail);
  for (const type of types) message += ` ${type}: ${diagnoses[type]}`;
  const credentials = authorization.startsWith("Basic ")
    ? Buffer.from(authorization.slice(6), "base64").toString("utf8") : "";
  const password = credentials.slice(credentials.indexOf(":") + 1);
  for (const secret of [authorization, authorization.split(" ")[1], credentials, password].filter(Boolean))
    message = message.split(secret).join("[redacted]");
  return message.replace(/https?:\/\/\S+/gi, "[URL omitted]")
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, "[authorization omitted]")
    .replace(/\b(password|token|access_token|client_secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1000).trim();
}
// Who added a saved destination and when: Studio's record, set by the server and never by the client.
function provenance({ addedBy, addedAt }) {
  if (addedBy !== undefined && (typeof addedBy !== "string" || !/^[^\s:<>]{1,200}$/.test(addedBy))
    || addedAt !== undefined && (typeof addedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(addedAt)
      || Number.isNaN(Date.parse(addedAt))))
    throw new Error("A saved destination's record of who added it and when is malformed.");
  return { ...(addedBy === undefined ? {} : { addedBy }), ...(addedAt === undefined ? {} : { addedAt }) };
}
export function validateGeoportalConfig(value, { allowEmpty = false } = {}) {
  const origin = new URL(value.publicOrigin);
  if (origin.protocol !== "https:" || origin.origin !== value.publicOrigin)
    throw new Error("Geoportal publishing publicOrigin must be an exact HTTPS origin.");
  const entries = value.targets ?? [{ id: "default", label: value.label || "Geoportal", target: value.target }];
  if (!Array.isArray(entries) || (!entries.length && !allowEmpty) || entries.length > 10)
    throw new Error("Configure 1-10 approved Geoportal destinations.");
  if (!entries.length) return { publicOrigin: origin.origin, targets: [] };
  const targets = entries.map(entry => {
    if (!isObject(entry) || typeof entry.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(entry.id)
      || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 80)
      throw new Error("Each Geoportal destination needs a unique ID and label.");
    const target = new URL(entry.target);
    const applicationPath = target.pathname === "/"
      || /^\/[A-Za-z0-9/_-]+$/.test(target.pathname) && !target.pathname.endsWith("/");
    if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash
      || !applicationPath)
      throw new Error("Geoportal target must be an HTTPS application URL without credentials, query or fragment.");
    return { id: entry.id, label: entry.label.trim(),
      target: target.pathname === "/" ? target.origin : target.href,
      authentication: validateAuthentication(entry.authentication), ...provenance(entry) };
  });
  if (new Set(targets.map(entry => entry.id)).size !== targets.length
    || new Set(targets.map(entry => entry.target)).size !== targets.length)
    throw new Error("Geoportal destination IDs and URLs must be unique.");
  const defaultTarget = value.defaultTarget ?? targets[0].id;
  const selected = targets.find(entry => entry.id === defaultTarget);
  if (!selected) throw new Error("Default Geoportal destination is not configured.");
  return { publicOrigin: origin.origin, targets, defaultTarget, target: selected.target, label: selected.label };
}
export async function loadGeoportalConfig(env = process.env, { vault } = {}) {
  if (!env.STUDIO_GEOPORTAL_CONFIG && !env.STUDIO_PUBLIC_ORIGIN) return null;
  const configured = env.STUDIO_GEOPORTAL_CONFIG
    ? validateGeoportalConfig(JSON.parse(await readFile(env.STUDIO_GEOPORTAL_CONFIG, "utf8")))
    : validateGeoportalConfig({ publicOrigin: env.STUDIO_PUBLIC_ORIGIN, targets: [] }, { allowEmpty: true });
  // Saved destinations and their sign-in overrides are encrypted in the vault when one is open, else private files.
  const destinationFile = resolve(env.STUDIO_GEOPORTAL_DESTINATIONS || ".studio-geoportal-destinations.json");
  const authenticationFile = destinationFile + ".authentication.json";
  const persistence = vault ? {
    destinationStore: vaultDocument(vault, "geoportal", "destinations"),
    authenticationStore: vaultDocument(vault, "geoportal", "authentication"),
    requestsStore: vaultDocument(vault, "geoportal", "requests")
  } : { destinationFile, authenticationFile };
  const saved = (await (persistence.destinationStore || fileDocument(destinationFile)).read()) ?? [];
  if (!Array.isArray(saved)) throw new Error("Saved Geoportal destinations must be an array.");
  const authenticationOverrides = (await (persistence.authenticationStore || fileDocument(authenticationFile)).read()) ?? [];
  const targets = [...configured.targets, ...saved];
  if (!Array.isArray(authenticationOverrides)
    || new Set(authenticationOverrides.map(entry => entry?.id)).size !== authenticationOverrides.length)
    throw new Error("Invalid saved Geoportal authentication settings.");
  for (const entry of authenticationOverrides) {
    const target = targets.find(target => target.id === entry?.id);
    if (!target || !isObject(entry) || Object.keys(entry).some(key => !["id", "label", "authentication"].includes(key)))
      throw new Error("Saved authentication settings must match an existing destination.");
    target.label = entry.label;
    target.authentication = entry.authentication;
  }
  const combined = validateGeoportalConfig({ ...configured, targets }, { allowEmpty: !configured.targets.length });
  const appPath = resolveAppPath(combined.publicOrigin, env.STUDIO_PUBLIC_APP_URL);
  return { ...combined, appPath, ...persistence, authenticationOverrides,
    trustedTargetIds: configured.targets.map(target => target.id) };
}
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Geoportal's metadata PUT reserializes the ISO document, unlike its STAC POST.
const isoParser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, ignoreDeclaration: true,
  trimValues: false, parseTagValue: false, parseAttributeValue: false });
function sameUpdatedXml(actual, expected) {
  if (typeof actual !== "string" || /<!|<\?(?!xml\s)/i.test(actual) || XMLValidator.validate(actual) !== true) return false;
  return isDeepStrictEqual(isoParser.parse(actual), isoParser.parse(expected));
}
export function mapLayerLinks(item) {
  return spatialCapabilities(item).imageryDisplay.links;
}
function itemEvidence(item, expected) {
  const properties = isObject(item.properties) ? Object.fromEntries(Object.entries(item.properties).filter(([key]) => key !== "datetime")) : {};
  const evidence = { id: item.id, collection: item.collection, geometry: item.geometry, bbox: item.bbox,
    assets: item.assets, datetime: item.properties?.datetime, properties,
    stac_extensions: item.stac_extensions, description: item.description, links_s: item.links_s,
    sys_xml_clob: item.sys_xml_clob, sys_metadatatype_s: item.sys_metadatatype_s,
    ...(item.sys_owner_s !== undefined ? { sys_owner_s: item.sys_owner_s } : {}),
    ...(item.thumbnail_s !== undefined ? { thumbnail_s: item.thumbnail_s } : {}) };
  if (expected?.properties) evidence.properties = Object.fromEntries(Object.keys(expected.properties).map(key => [key, properties[key]]));
  if (Array.isArray(expected?.stac_extensions) && Array.isArray(item.stac_extensions)
    && expected.stac_extensions.every(schema => item.stac_extensions.includes(schema)))
    evidence.stac_extensions = expected.stac_extensions;
  return expected ? Object.fromEntries(Object.keys(expected).map(key => [key, evidence[key]])) : evidence;
}
function collectionEvidence(collection) {
  return { id: collection.id, type: collection.type, ...(collection.title !== undefined ? { title: collection.title } : {}), description: collection.description,
    license: collection.license, ...(collection.providers !== undefined ? { providers: collection.providers } : {}),
    ...(collection.assets !== undefined ? { assets: collection.assets } : {}),
    ...(collection.keywords !== undefined ? { keywords: collection.keywords } : {}),
    bbox: collection.extent?.spatial?.bbox, interval: collection.extent?.temporal?.interval };
}
function appendEvidence(collection) {
  // Pin the existing definition without copying unreviewed asset URLs into the receipt.
  const { links, ...definition } = collection;
  const canonical = JSON.stringify(definition, (_, value) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return { appendDigest: createHash("sha256").update(canonical).digest("hex") };
}
function matchesCollection(collection, expected) {
  return isDeepStrictEqual(expected?.appendDigest ? appendEvidence(collection) : collectionEvidence(collection), expected);
}
// A receipt also accepts the definitions Studio itself widened its collection to.
function matchesJob(collection, job) {
  return matchesCollection(collection, job.expectedCollection)
    || Array.isArray(job.definitionChanges) && job.definitionChanges.some(change => matchesCollection(collection, change?.to));
}
function utcKey(time) {
  const [seconds, fraction = ""] = time.slice(0, -1).split(".");
  return `${seconds}.${fraction.padEnd(9, "0")}`;
}
function itemTimes(item) {
  return [item.properties.datetime, item.properties.start_datetime, item.properties.end_datetime].filter(time => time != null);
}
function validWgs84Box(box) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)
    && box[0] >= -180 && box[2] <= 180 && box[0] <= box[2] && box[1] >= -90 && box[3] <= 90 && box[1] <= box[3];
}
// Union of the collection's one bbox and interval with the items'; open ends stay open.
function widenedExtent(collection, items) {
  const from = { bbox: [...collection.extent.spatial.bbox[0]], interval: [...collection.extent.temporal.interval[0]] };
  const bbox = [...from.bbox];
  let [start, end] = from.interval;
  for (const item of items) {
    bbox[0] = Math.min(bbox[0], item.bbox[0]); bbox[1] = Math.min(bbox[1], item.bbox[1]);
    bbox[2] = Math.max(bbox[2], item.bbox[2]); bbox[3] = Math.max(bbox[3], item.bbox[3]);
    for (const time of itemTimes(item)) {
      if (start !== null && utcKey(time) < utcKey(start)) start = time;
      if (end !== null && utcKey(time) > utcKey(end)) end = time;
    }
  }
  return { from, to: { bbox, interval: [start, end] } };
}
// JSON.parse rounds integers beyond 2^53, so rewriting a record that holds one would silently change it.
function hasUnsafeInteger(text) {
  let unsafe = false;
  JSON.parse(text, (_, value, { source } = {}) => {
    if (typeof value === "number" && /^-?\d+$/.test(source ?? "") && !Number.isSafeInteger(value)) unsafe = true;
    return value;
  });
  return unsafe;
}
function checkAppendCompatibility(collection, payload, exceptions) {
  const { spatial, temporal } = collection.extent || {};
  const boxes = spatial?.bbox, intervals = temporal?.interval;
  const box = boxes?.[0], interval = intervals?.[0];
  if (collection.id !== payload.collection.id || collection.type !== "Collection"
    || !["1.0.0", "1.1.0"].includes(collection.stac_version)
    || typeof collection.description !== "string" || !collection.description.trim()
    || spatial?.crs !== undefined || temporal?.trs !== undefined
    || !Array.isArray(boxes) || boxes.length !== 1 || !Array.isArray(box) || box.length !== 4
    || !box.every(Number.isFinite) || box[0] < -180 || box[2] > 180 || box[0] > box[2]
    || box[1] < -90 || box[3] > 90 || box[1] > box[3]
    || !Array.isArray(intervals) || intervals.length !== 1 || !Array.isArray(interval) || interval.length !== 2
    || !interval.every(time => time === null || typeof time === "string" && validDatetime(time))
    || interval.every(time => time !== null) && utcKey(interval[0]) > utcKey(interval[1])
    || !Array.isArray(collection.links) || collection.links.some(link => link?.rel === "license")
    || collection.assets !== undefined && !isObject(collection.assets)
    || collection.stac_extensions !== undefined && !(Array.isArray(collection.stac_extensions) && !collection.stac_extensions.length)
    || collection.item_assets !== undefined || collection.summaries !== undefined)
    throw new Problem(409, "Append needs a supported STAC collection with one WGS84 extent and time interval, without extension-specific collection constraints. Its definition will not be changed.");
  if (!isDeepStrictEqual(collection.providers ?? [], payload.collection.providers))
    throw new Problem(409, "Reviewed item rights or providers differ from the existing collection. Nothing will be appended.");
  for (const item of payload.items) {
    const [west, south, east, north] = item.bbox;
    const times = itemTimes(item);
    let error, widenable;
    if ((item.properties.license ?? "other") !== collection.license) error = "Reviewed item rights or providers differ from the existing collection.";
    else if (collection.assets && Object.hasOwn(collection.assets, item.id)
      && !isDeepStrictEqual(collection.assets[item.id], payload.legacyCollectionAssets[item.id]))
      error = `Collection asset "${item.id}" differs from the reviewed asset.`;
    else if (west < box[0] || south < box[1] || east > box[2] || north > box[3]
      || !times.length || times.some(time => typeof time !== "string" || !validDatetime(time)
        || interval[0] !== null && utcKey(time) < utcKey(interval[0])
        || interval[1] !== null && utcKey(time) > utcKey(interval[1]))) {
      error = `Item "${item.id}" is outside the existing collection extent or time interval.`;
      widenable = validWgs84Box(item.bbox) && times.length > 0 && times.every(time => typeof time === "string" && validDatetime(time));
    }
    if (error) {
      if (!exceptions) throw new Problem(409, error + " Nothing will be appended.");
      exceptions.push({ id: item.id, error, ...(widenable === undefined ? {} : { kind: "extent", widenable }) });
    }
  }
}
export function preparePublication(value, target, publisher, rewriteAssets) {
  if (!isObject(value) || typeof value.collectionId !== "string" || !Array.isArray(value.items))
    throw new Problem(400, "A reviewed collection and its items are required.");
  if (value.canonicalAssets !== undefined && typeof value.canonicalAssets !== "boolean")
    throw new Problem(400, "Collection canonical asset setting must be a boolean.");
  if (value.browserAssets !== undefined && typeof value.browserAssets !== "boolean"
    || value.browserAssets === true && value.canonicalAssets === true)
    throw new Problem(400, "Choose browser access or canonical asset URLs, not both.");
  const sourceItems = value.sourceItems ?? [];
  if (!Array.isArray(sourceItems) || sourceItems.length > MAX_COLLECTION_ITEMS
    || sourceItems.some(id => typeof id !== "string" || !id) || new Set(sourceItems).size !== sourceItems.length)
    throw new Problem(400, "Source-preserved item references are invalid.");
  let drafts;
  try { drafts = importItems({ type: "FeatureCollection", features: value.items }, "Reviewed Studio batch"); }
  catch { throw new Problem(400, "The batch contains invalid STAC items or unsafe asset URLs."); }
  if (sourceItems.some(id => !drafts.some(draft => draft.id === id)))
    throw new Problem(400, "Source-preserved item references do not match the reviewed batch.");
  if (drafts.some(d => issues(d, value.collectionId, drafts).length))
    throw new Problem(400, "Resolve all metadata errors before importing.");
  if (drafts.some(d => d.original.properties["studio:sample"] === true || new URL(d.href).hostname.endsWith(".invalid")))
    throw new Problem(400, "Illustrative samples cannot be published. Select real imagery with reviewed asset URLs.");
  const catalog = `${target}/stac`;
  let privateAssets = 0;
  const items = drafts.map(draft => {
    const item = buildItem(draft, value.collectionId, catalog);
    // Derive search links and ISO XML only after the reviewed access mode is applied.
    if (value.canonicalAssets !== true && rewriteAssets && (value.browserAssets === true || !sourceItems.includes(draft.id)))
      privateAssets += rewriteAssets([item]);
    // Presentation fields are derived from reviewed STAC, never imported ownership/access fields.
    const standard = Object.fromEntries(["type", "stac_version", "stac_extensions", "id", "collection",
      "bbox", "geometry", "properties", "assets", "links"].map(key => [key, item[key]]));
    standard.properties = { ...standard.properties };
    delete standard.properties["studio:publisher"];
    if (publisher) standard.properties["studio:publisher"] = publisher;
    const description = typeof item.properties?.description === "string" && item.properties.description.trim()
      ? item.properties.description.trim() : draft.title.trim();
    const links = mapLayerLinks(item);
    const preview = Object.values(item.assets).find(asset => isObject(asset)
      && Array.isArray(asset.roles) && asset.roles.includes("thumbnail")
      && ["image/png", "image/jpeg", "image/webp"].includes(asset.type));
    // Geoportal otherwise converts a zero-area bbox to an envelope OpenSearch cannot tessellate.
    const pointEnvelope = item.geometry?.type === "Point" && item.bbox[0] === item.bbox[2] && item.bbox[1] === item.bbox[3]
      ? { envelope_geo: [{ type: "Point", coordinates: item.geometry.coordinates.slice(0, 2) }] } : {};
    return { ...standard, description, ...(links.length ? { links_s: links } : {}), ...(publisher ? { sys_owner_s: publisher } : {}),
      ...pointEnvelope,
      ...(preview ? { thumbnail_s: preview.href } : {}),
      sys_xml_clob: isoMetadata(standard), sys_metadatatype_s: "iso19115" };
  });
  // Per-item asset keys become dynamic OpenSearch fields. Keep imagery on Items,
  // not in Collection assets; retain the old listing only to check older definitions.
  const { assets: legacyCollectionAssets, ...collection } = exportCollection(drafts, value.collectionId, catalog);
  if (value.browserAssets === true) drafts.forEach((draft, index) => {
    legacyCollectionAssets[draft.id].href = items[index].assets[draft.assetKey].href;
  });
  return { collection, items, privateAssets, legacyCollectionAssets };
}
function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new Problem(415, "Send application/json.");
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 25 * 1024 ** 2) throw new Problem(413, "Publication requests are limited to 25 MB.");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Problem(400, "Invalid JSON request."); }
}
export function createGeoportalBackend(config, dependencies = {}) {
  const backends = new Map();
  // Saved destinations, sign-in overrides and connection requests are documents: encrypted vault rows when a vault
  // is open, otherwise private files. They resolve at use time so the configuration can change after construction.
  const destinationDocument = () => config.destinationStore
    || (config.destinationFile ? fileDocument(config.destinationFile, { space: 2 }) : null);
  const authenticationDocument = () => config.authenticationStore
    || (config.authenticationFile ? fileDocument(config.authenticationFile, { space: 2 }) : null);
  const proposals = config?.requestsStore ? destinationRequests(config.requestsStore)
    : config?.destinationFile ? destinationRequests(config.destinationFile + ".requests.json") : null;
  let savingDestination = false;
  const trusted = new Set(config?.trustedTargetIds || []);
  const publicTargets = () => config.targets.map(target => ({ ...target,
    ...(trusted.has(target.id) ? { configured: true } : {}),
    authentication: authenticationDescriptor(target, config.publicOrigin, config.appPath) }));
  async function inspectDestination(input) {
    if (!isObject(input) || input.confirm !== true)
      throw new Problem(400, "Confirm contacting the destination anonymously to discover its sign-in method.");
    let checked;
    try {
      checked = validateGeoportalConfig({ publicOrigin: config.publicOrigin,
        targets: [{ id: "discovery", label: "Discovery", target: input.target }] }).targets[0].target;
    } catch { throw new Problem(400, "Enter a complete HTTPS Geoportal application URL without credentials, query or fragment."); }
    if (checked.length > 2000 || /\/(?:stac|rest)\/?$/.test(checked))
      throw new Problem(400, "Use the application URL, not a /stac or /rest endpoint.");
    const registration = dependencies.studioIdentity?.registration();
    const registeredTargets = registration ? [...config.targets, { authentication: registration }] : config.targets;
    return { ...await discoverAuthentication(checked, registeredTargets, dependencies.fetch || fetch),
      callbackUrl: `${config.publicOrigin}${config.appPath || ""}/api/geoportal/oauth-callback` };
  }
  function addBackend(target) {
    backends.set(target.id, createTargetBackend({ ...target, publicOrigin: config.publicOrigin, appPath: config.appPath }, dependencies));
  }
  async function addDestination(input, by) {
    const document = destinationDocument();
    if (!document) throw new Problem(503, "Destination persistence is not configured.");
    if (!isObject(input) || input.confirm !== true)
      throw new Problem(400, "Confirm saving this destination for everyone using Studio.");
    if (savingDestination) throw new Problem(409, "Another destination is being saved. Reload the destination list before trying again.");
    savingDestination = true;
    try {
      const entry = { id: `saved-${randomBytes(8).toString("hex")}`, label: input.label, target: input.target,
        authentication: input.authentication, ...(by ? { addedBy: by } : {}),
        addedAt: new Date((dependencies.now || Date.now)()).toISOString() };
      if (typeof entry.target !== "string" || entry.target.length > 2000 || /\/(?:stac|rest)\/?$/.test(entry.target))
        throw new Problem(400, "Use the HTTPS Geoportal application URL, not its /stac or /rest endpoint.");
      let updated;
      try { updated = validateGeoportalConfig({ ...config, targets: [...config.targets, entry] }); }
      catch (error) { throw new Problem(400, error instanceof TypeError ? "Enter a complete HTTPS Geoportal application URL." : error.message); }
      await document.write(updated.targets.filter(target => !trusted.has(target.id)));
      config.targets = updated.targets;
      config.defaultTarget = updated.defaultTarget;
      config.target = updated.target;
      config.label = updated.label;
      const saved = updated.targets.at(-1);
      addBackend(saved);
      return { targets: publicTargets(), added: saved.id };
    } finally {
      savingDestination = false;
    }
  }
  async function updateAuthentication(input) {
    const document = authenticationDocument();
    if (!document) throw new Problem(503, "Authentication persistence is not configured.");
    if (!isObject(input) || input.confirm !== true || typeof input.id !== "string"
      || Object.keys(input).some(key => !["id", "label", "authentication", "confirm"].includes(key)))
      throw new Problem(400, "Confirm updating only this destination's name and sign-in settings.");
    const existing = config.targets.find(target => target.id === input.id);
    if (!existing) throw new Problem(404, "Choose an existing destination.");
    if (savingDestination) throw new Problem(409, "Another connection change is being saved. Try again shortly.");
    let updated;
    try { updated = validateGeoportalConfig({ ...config, targets: config.targets.map(target =>
      target.id === input.id ? { ...target, label: input.label, authentication: input.authentication } : target) }); }
    catch (error) { throw new Problem(400, error.message); }
    const backend = backends.get(input.id);
    backend.beginConfigurationChange();
    savingDestination = true;
    try {
      const overrides = [...(config.authenticationOverrides || []).filter(entry => entry.id !== input.id),
        { id: input.id, label: input.label, authentication: validateAuthentication(input.authentication) }];
      await document.write(overrides);
      config.authenticationOverrides = overrides;
      config.targets = updated.targets;
      config.label = updated.label;
      backend.close();
      addBackend(updated.targets.find(target => target.id === input.id));
      return { targets: publicTargets(), updated: input.id };
    } finally {
      backend.endConfigurationChange();
      savingDestination = false;
    }
  }
  for (const target of config?.targets || []) addBackend(target);
  async function automaticOperation(workflow, action) {
    const backend = backends.get(workflow.targetId);
    backend.beginOperation();
    try { return await action(backend); }
    finally { backend.endOperation(); }
  }
  return {
    enabled: !!config,
    assetOrigins: () => (config?.targets || []).map(target => new URL(target.target).origin),
    targetOrigin: id => { const target = config?.targets.find(entry => entry.id === id); return target ? new URL(target.target).origin : null; },
    automaticIdentity(workflow, auth) {
      return automaticOperation(workflow, backend => backend.automaticIdentity(auth));
    },
    automaticPublish(workflow, item, id, auth) {
      return automaticOperation(workflow, backend => backend.automaticPublish(workflow, item, id, auth));
    },
    automaticReconcile(workflow, id, auth) {
      return automaticOperation(workflow, backend => backend.automaticReconcile(workflow, id, auth));
    },
    automaticCredential(workflow, stored) {
      const backend = backends.get(workflow.targetId);
      if (!backend) throw new AutomationError("The automatic source's destination is no longer configured.", 503);
      return backend.automaticCredential(stored);
    },
    close() { for (const backend of backends.values()) backend.close(); },
    async handle(req, res, url) {
      if (req.method === "GET" && url.pathname === "/api/geoportal/config") {
        json(res, 200, config ? { enabled: true, targets: publicTargets(), defaultTarget: config.defaultTarget,
          automationEnabled: !!dependencies.automation,
          automationSetup: !!dependencies.automation?.create && !!dependencies.sources?.enabled,
          sourceExtraction: dependencies.sources?.publicConfig || { enabled: false },
          target: config.target, label: config.label }
          : { enabled: false, message: "Geoportal publishing is not configured on this server." });
        return;
      }
      if (!config) { json(res, 503, { error: "Geoportal publishing is not configured." }); return; }
      if (url.pathname.startsWith("/api/geoportal/setup/")) {
        try {
          if (!dependencies.studioIdentity) throw new Problem(503, "Studio ArcGIS ownership is not configured.");
          if (req.method !== "POST") throw new Problem(405, "Use POST for connection setup.");
          const action = url.pathname.slice("/api/geoportal/setup/".length);
          // Studio administrators (the operator and whoever the operator names) manage shared connections; other members only propose one.
          const managing = action !== "request";
          const session = await dependencies.studioIdentity.authorize(req, managing && "admin");
          if (!managing && (!session?.csrf || req.headers["x-studio-csrf"] !== session.csrf || !req.studioAccount?.key))
            throw new Problem(403, "Use your signed-in Studio account to request a connection.");
          const input = await body(req);
          if (["request", "requests", "dismiss-request"].includes(action)) {
            if (!proposals) throw new Problem(503, "Connection request persistence is not configured.");
            if (!isObject(input)) throw new Problem(400, "Invalid connection request.");
            if (action === "request") {
              if (Object.keys(input).some(key => !["label", "target"].includes(key))
                || typeof input.target !== "string" || input.target.length > 2000 || /\/(?:rest|stac)\/?$/.test(input.target))
                throw new Problem(400, "Provide only a name and a credential-free HTTPS Geoportal application URL.");
              let proposal;
              try { proposal = validateGeoportalConfig({ publicOrigin: config.publicOrigin,
                targets: [{ id: "proposal", label: input.label, target: input.target }] }).targets[0]; }
              catch { throw new Problem(400, "Provide a name and a valid HTTPS application URL without credentials, query or fragment."); }
              if (config.targets.some(entry => entry.target === proposal.target)) throw new Problem(409, "This Geoportal is already available in Connections.");
              await proposals.propose(req.studioAccount.key, req.studioAccount.username, proposal.label, proposal.target);
              json(res, 201, { pending: true });
            } else {
              if (action === "dismiss-request" && (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id)))
                throw new Problem(400, "Select a pending connection request.");
              const entries = action === "requests" ? await proposals.list() : await proposals.dismiss(input.id);
              json(res, 200, { requests: entries.map(({ id, username, label, target }) => ({ id, username, label, target })) });
            }
          } else if (action === "discovery") json(res, 200, await inspectDestination(input));
          else if (action === "destinations") json(res, 201, await addDestination(input, session?.username));
          else if (action === "authentication") json(res, 200, await updateAuthentication(input));
          else throw new Problem(404, "Unknown connection setup operation.");
        } catch (error) {
          if (!error.status) console.error("Studio connection setup failed; request/credentials were not logged.");
          if (error instanceof StudioSessionRequired) res.setHeader("X-Studio-Sign-In", "required");
          json(res, error.status || 500, { error: error.status ? error.message : "Connection settings could not be saved. No automatic retry was made." });
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/geoportal/oauth-callback") {
        const matching = [...backends.values()].filter(backend => backend.matchesCallback(req, url));
        if (matching.length !== 1) { json(res, 400, { error: "Invalid or expired browser-bound sign-in callback." }); return; }
        await matching[0].handle(req, res, url); return;
      }
      const parts = url.pathname.slice("/api/geoportal/".length).split("/");
      const backend = backends.get(parts[0]);
      if (backend && parts.length === 2) {
        const routed = new URL(url);
        routed.pathname = `/api/geoportal/${parts[1]}`;
        await backend.handle(req, res, routed);
      } else if (parts.length === 1 && backends.size === 1) {
        await backends.get(config.defaultTarget).handle(req, res, url);
      } else json(res, 404, { error: "Choose an approved Geoportal destination. Reload Studio if this tab predates destination selection." });
    }
  };
}
function createTargetBackend(config, dependencies) {
  const cookieName = `__Host-studio-geoportal-${config.id}`;
  const fetcher = dependencies.fetch || fetch;
  const now = dependencies.now || Date.now;
  const delay = dependencies.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  // Receipts persist to the encrypted vault when one is supplied, otherwise to private files in `directory`.
  const store = dependencies.receipts
    || fileReceipts(dependencies.directory || ".studio-publish", { readReceipt: dependencies.readReceipt });
  const sessions = new Map(), attempts = new Map(), locks = new Set(), running = new Map();
  let configuring = false, inFlight = 0;
  function limitSignIn(req) {
    for (const [id, session] of sessions) if (session.expires <= now()) sessions.delete(id);
    const ip = req.socket.remoteAddress;
    const recent = (attempts.get(ip) || []).filter(time => time > now() - 60000);
    if (recent.length >= 8 || sessions.size >= 100) throw new Problem(429, "Too many sign-in attempts. Wait a minute.");
    recent.push(now()); attempts.set(ip, recent);
  }
  function createSession(req, res, user, authorization) {
    const username = user.username, expires = Math.min(now() + lifetime, authorization.expires);
    const canManageDestinations = false;
    const id = randomBytes(32).toString("hex"), csrf = randomBytes(32).toString("hex");
    const previous = sessionId(req);
    if (previous) sessions.delete(previous);
    sessions.set(id, { username, authorization: { ...authorization, expires }, csrf, expires, plan: null, canManageDestinations,
      studioAccount: req.studioAccount?.key });
    res.setHeader("Set-Cookie", `${cookieName}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.floor((expires - now()) / 1000))}`);
    return { username, csrf, canManageDestinations, expiresAt: new Date(expires).toISOString() };
  }
  const browserAuth = createBrowserAuthentication(config, { fetch: fetcher, now, identity, createSession, limit: limitSignIn,
    context: req => req.studioAccount?.key });
  const sweep = setInterval(() => {
    browserAuth.sweep();
    for (const [id, session] of sessions) if (session.expires <= now()) sessions.delete(id);
    for (const [ip, times] of attempts) if (times.every(time => time <= now() - 60000)) attempts.delete(ip);
  }, 60000);
  sweep.unref();
  // A receipt that cannot be authenticated was altered or damaged; say so instead of showing a generic failure.
  const stored = async read => {
    try { return await read(); }
    catch (error) {
      if (error?.code === "tampered")
        throw new Problem(500, "A saved import receipt could not be decrypted. Ask the operator to inspect private receipt storage.");
      throw error;
    }
  };
  const save = job => store.write(job);
  // One item's progress is recorded alone where the store can, so a large batch never rewrites every other item's evidence.
  const saveItem = (job, entry) => {
    const index = job.items.indexOf(entry);
    return index < 0 ? save(job) : store.writeItem(job, index);
  };
  async function load(id, session) {
    if (!uuid.test(id)) throw new Problem(400, "Invalid import receipt.");
    let job = await stored(() => store.read(id));
    if (!job) throw new Problem(404, "Import receipt not found.");
    // A read opened before the final atomic rename can finish after the worker leaves.
    if (job.state === "running" && !running.has(id)) {
      job = await stored(() => store.read(id));
      if (!job) throw new Problem(404, "Import receipt not found.");
    }
    if (job.owner !== session.username || job.target !== config.target)
      throw new Problem(403, "This receipt belongs to a different account or destination.");
    if (job.state === "running" && !running.has(id)) {
      job.state = "interrupted";
      job.error = "The server restarted during this import. Check the saved result before attempting further work.";
    }
    return job;
  }
  let receiptWrites = Promise.resolve();
  // A receipt is read, changed and saved whole, so overlapping updates are queued to keep one from erasing another's change.
  function amend(id, change) {
    const run = receiptWrites.then(async () => {
      const current = await stored(() => store.read(id));
      if (!current) throw new Problem(404, "Import receipt not found.");
      const next = change(current);
      if (next) await save(next);
    });
    receiptWrites = run.catch(() => {});
    return run;
  }
  function summary(job) {
    const { owner, expectedCollection, definitionChanges, ...rest } = job;
    return { ...rest, publisher: owner, items: job.items.map(({ expected, beforeDigest, ...item }) => ({ ...item, metadataViewsRequired: !!expected?.sys_xml_clob })) };
  }
  // Browsing needs a receipt's own fields and how many items it holds, so an encrypted receipt's items stay unread.
  const itemTotal = job => Array.isArray(job.items) ? job.items.length : job.itemCount;
  async function* receipts(include) {
    let scanned = 0;
    const deadline = Date.now() + 10000;
    for await (const entry of store.scan()) {
      if (++scanned > 10000 || Date.now() > deadline)
        throw new Problem(503, "Import history exceeds the browsing budget. Ask the operator to archive old receipts; known receipt IDs can still be checked.");
      if (!entry.id) continue;
      const job = await stored(entry.head);
      if (!job || !include(job)) continue;
      if (job.id !== entry.id || typeof job.collectionId !== "string"
        || typeof job.startedAt !== "string" || !Number.isFinite(Date.parse(job.startedAt))
        || typeof job.state !== "string" || !Number.isSafeInteger(itemTotal(job)) || itemTotal(job) < 0)
        throw new Problem(500, "A saved import receipt is invalid. Ask the operator to inspect private receipt storage.");
      yield job;
    }
  }
  const savedJobs = session => receipts(job => job.owner === session.username && job.target === config.target);
  async function history(url, session) {
    const offsetText = url.searchParams.get("offset") || "0";
    if (!/^(0|[1-9]\d{0,5})$/.test(offsetText))
      throw new Problem(400, "Invalid import history offset.");
    const offset = Number(offsetText), jobs = [];
    for await (const job of savedJobs(session)) {
      jobs.push({ id: job.id, collectionId: job.collectionId, startedAt: job.startedAt,
        state: job.state === "running" && !running.has(job.id) ? "interrupted" : job.state,
        itemCount: itemTotal(job) });
    }
    jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
    const page = jobs.slice(offset, offset + 20);
    return { jobs: page, nextOffset: offset + page.length < jobs.length ? offset + page.length : null };
  }
  async function remote(path, authorization, options = {}) {
    if (typeof authorization !== "string" && authorization.expires <= now())
      throw new Problem(401, "The Geoportal sign-in or the import time limit expired. Check the saved result before any further work.");
    const header = typeof authorization === "string" ? authorization : authorization.value;
    let response;
    try {
      response = await fetcher(config.target + path, {
        method: options.method || "GET", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { Accept: options.format === "xml" ? "application/xml" : options.format === "html" ? "text/html" : "application/geo+json, application/json", Authorization: header,
          ...(options.body ? { "Content-Type": "application/json" } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {})
      });
    } catch { throw new Problem(502, "Geoportal did not return a response. A submitted write may have completed; do not retry blindly."); }
    if (response.status === 401) throw new Problem(401, "Geoportal rejected the sign-in. Sign in again.");
    if (response.status === 403) throw new Problem(403, "Geoportal denied this operation. Your account needs publishing permission.", { code: "geoportal_denied" });
    if (options.missing === true && response.status === 404) { await response.body?.cancel(); return null; }
    if (options.unsupported && (response.status === 501 || response.status === 405)) { await response.body?.cancel(); return null; }
    const reader = response.body?.getReader();
    if (!reader) throw new Problem(502, `Geoportal returned an empty response to ${options.method || "GET"} ${path.split("?")[0]} (HTTP ${response.status}). No automatic write retry was made.`);
    let text = "", size = 0;
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8 * 1024 ** 2) {
          await reader.cancel();
          throw new Problem(502, "Geoportal response exceeded the verification limit.");
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(502, "Geoportal response was interrupted. Check the result before retrying.");
    } finally { reader.releaseLock(); }
    if (options.format) {
      if (!response.ok) throw new Problem(502, `Geoportal ${options.format.toUpperCase()} metadata view failed (HTTP ${response.status}). No writes were retried.`);
      const mime = response.headers.get("content-type") || "";
      if (!mime.includes(options.format === "xml" ? "xml" : "text/html"))
        throw new Problem(502, `Geoportal returned the wrong content type for its ${options.format.toUpperCase()} metadata view.`);
      return { status: response.status, text };
    }
    let value;
    try { value = JSON.parse(text); }
    catch {
      throw new Problem(502, `Geoportal returned a non-JSON response to ${options.method || "GET"} ${path.split("?")[0]} (HTTP ${response.status}). No automatic write retry was made.`);
    }
    if (!isObject(value)) throw new Problem(502, `Geoportal returned an invalid object to ${options.method || "GET"} ${path.split("?")[0]} (HTTP ${response.status}). No automatic write retry was made.`);
    if (options.missing === "item" && response.status === 404 && (value.error?.message === "Id not found."
      || value.found === false && !value._source && (!value._id || value._id === options.itemId))) return null;
    if (!response.ok || (value.code && Number(value.code) >= 400)) {
      const detail = rejectionDetail(value, header);
      throw new Problem(response.status === 409 || value.code === "409" ? 409 : 502,
        `Geoportal rejected ${options.method || "GET"} ${path.split("?")[0]} (HTTP ${response.status}${value.code ? `; code ${String(value.code).replace(/[^0-9]/g, "").slice(0, 3)}` : ""}).`
        + (detail ? ` ${detail}` : "") + " No automatic write retry was made.");
    }
    return { status: response.status, value, text };
  }
  async function identity(authorization, details = false) {
    const result = await remote("/rest/geoportal", authorization);
    const user = result.value.user;
    if (!user || typeof user.username !== "string" || !user.username.trim() || user.username.length > 200 || user.isAnonymous === true)
      throw new Problem(401, "Geoportal did not verify a signed-in identity. Reconnect using this destination's configured sign-in method.");
    if (user.isAdmin !== true && user.isPublisher !== true)
      throw new Problem(403, "This Geoportal account does not have publishing permission.");
    return details ? user : user.username;
  }
  async function lookupItem(id, authorization) {
    const result = await remote(`/rest/metadata/item/${encodeURIComponent(id)}`, authorization, { missing: "item", itemId: id });
    if (!result || result.value.found === false && !result.value._source && !result.value.error
      && (result.value._id === undefined || result.value._id === id)) return null;
    const doc = result.value;
    if (doc.found !== true || !isObject(doc._source) || (doc._id !== undefined && doc._id !== id))
      throw new Problem(502, `Geoportal did not confirm whether item "${id}" exists. Check this ID on the selected destination.`);
    return doc;
  }
  async function itemFailure(error, authorization, publisher) {
    if (error instanceof Problem && error.code === "geoportal_denied") {
      if (await identity(authorization) !== publisher) throw new Problem(403, "Geoportal publisher identity changed. Import stopped.");
      return true;
    }
    return (error instanceof Problem || error instanceof ThumbnailError) && ![401, 403].includes(error.status);
  }
  async function noConflicts(payload, authorization, { mode: expectedMode, automatic, appendUser, expectedCollection, detect, individual } = {}) {
    const result = await remote(`/stac/collections/${encodeURIComponent(payload.collection.id)}`, authorization, { missing: true });
    if (detect && result) throw new Problem(409, `Collection "${payload.collection.id}" exists on this Geoportal. Review adding items to it?`, { code: "collection_exists" });
    if (appendUser && !result) throw new Problem(409, "The collection selected for append does not exist. Append cannot create a collection.");
    let mode = result ? automatic || appendUser ? "append" : "complete-empty" : "create";
    if (appendUser && individual && !expectedMode) {
      const expected = collectionEvidence(payload.collection);
      if (result.value.assets !== undefined) expected.assets = Object.keys(result.value.assets || {}).length ? payload.legacyCollectionAssets : {};
      if (matchesCollection(result.value, expected)) {
        const members = await remote(`/stac/collections/${encodeURIComponent(payload.collection.id)}/items?limit=1`, authorization);
        if (Array.isArray(members.value.features) && !members.value.features.length && [0, "0"].includes(members.value.numberMatched)) {
          appendUser = undefined; mode = "complete-empty";
        }
      }
    }
    if (expectedMode && mode !== expectedMode)
      throw new Problem(409, "The collection changed since review. Review again before importing; nothing was overwritten.");
    const definition = appendUser ? appendEvidence(result.value) : collectionEvidence(result ? result.value : payload.collection);
    const exceptions = [];
    if (appendUser) {
      checkAppendCompatibility(result.value, payload, individual ? exceptions : null);
      if (expectedCollection && !isDeepStrictEqual(definition, expectedCollection))
        throw new Problem(409, "The collection changed since append review. No items were submitted.");
      if (appendUser.isAdmin !== true) {
        // The receiver's collection GET is submitted STAC, not an assertion of its owner.
        let creator = false;
        for await (const prior of savedJobs(appendUser)) {
          if (prior.automatic || prior.mode !== "create" || !["completed", "partial", "unverified"].includes(prior.state) || prior.collectionCreated !== true
            || prior.collectionVerified !== true || prior.collectionId !== payload.collection.id
            || !matchesJob(result.value, prior)) continue;
          creator = true; break;
        }
        if (!creator) throw new Problem(403, "Append requires a verified Geoportal administrator or this account's verified Studio creation receipt for the same destination and collection definition.");
      }
    } else if (result) {
      const expected = collectionEvidence(payload.collection);
      if (result.value.assets !== undefined)
        expected.assets = isObject(result.value.assets) && !Object.keys(result.value.assets).length
          ? {} : payload.legacyCollectionAssets;
      if (!isDeepStrictEqual(collectionEvidence(result.value), expected))
        throw new Problem(409, "That collection ID already exists with different metadata. Studio will not change its definition. Review an append for a new batch, or check the earlier import receipt.");
      if (!automatic) {
        const existing = await remote(`/stac/collections/${encodeURIComponent(payload.collection.id)}/items?limit=1`, authorization);
        const count = existing.value.numberMatched;
        if (!Array.isArray(existing.value.features) || existing.value.features.length
          || !["number", "string"].includes(typeof count) || !/^0$/.test(String(count)))
          throw new Problem(409, "The existing collection is not confirmed empty. Check its receipt for a partial import, or review an append for a new batch.");
      }
    }
    if (!individual) for (const item of payload.items) {
      if (await lookupItem(item.id, authorization))
        throw new Problem(409, `Item ID "${item.id}" already exists on this Geoportal. Choose a new ID.`);
    }
    return { mode, definition, exceptions, collection: result?.value };
  }
  async function verifyItem(job, item, authorization) {
      const result = await remote(`/rest/metadata/item/${encodeURIComponent(item.id)}`, authorization, { missing: true });
      const source = result?.value.found === true ? result.value._source : null;
      if (job.assignOwner && !item.ownerUnsupported) item.ownerVerified = source?.sys_owner_s === job.owner;
      const stored = source ? itemEvidence(source, item.expected) : null;
      if (item.overwrite && stored && item.expected.sys_xml_clob && sameUpdatedXml(stored.sys_xml_clob, item.expected.sys_xml_clob))
        stored.sys_xml_clob = item.expected.sys_xml_clob;
      item.storedDifferences = stored
        ? Object.keys(item.expected).filter(key => !isDeepStrictEqual(stored[key], item.expected[key])) : ["record"];
      if (item.overwrite && source && protectionDigest(source) !== item.protectionDigest)
        item.storedDifferences.push("record access or approval");
      item.verified = !!source && !item.storedDifferences.length;
      item.searchable = false;
      item.searchDifferences = [];
      item.xmlVerified = false;
      item.htmlVerified = false;
      if (item.verified) {
        if (item.expected.sys_xml_clob) {
          const xml = await remote(`/rest/metadata/item/${encodeURIComponent(item.id)}/xml`, authorization, { format: "xml" });
          item.xmlVerified = item.overwrite ? sameUpdatedXml(xml.text, item.expected.sys_xml_clob) : xml.text.trim() === item.expected.sys_xml_clob.trim();
          const html = await remote(`/rest/metadata/item/${encodeURIComponent(item.id)}/html`, authorization, { format: "html" });
          const title = item.expected.properties.title || item.id;
          const escapedTitle = xmlText(title).replace(/&quot;/g, '"').replace(/&apos;/g, "'");
          item.htmlVerified = /<html\b/i.test(html.text)
            && (html.text.includes(xmlText(title)) || html.text.includes(escapedTitle));
        }
        const query = new URLSearchParams({ collections: job.collectionId, ids: item.id, limit: "2", outCRS: "EPSG:4326" });
        const search = await remote(`/stac/search?${query}`, authorization);
        const feature = Array.isArray(search.value.features)
          ? search.value.features.find(feature => feature.id === item.id && feature.collection === job.collectionId) : undefined;
        item.searchable = !!feature;
        if (feature) {
          const searchExpected = Object.fromEntries(Object.entries(item.expected).filter(([key]) => !["description", "links_s", "sys_xml_clob", "sys_metadatatype_s", "sys_owner_s", "thumbnail_s"].includes(key)));
          const evidence = itemEvidence(feature, searchExpected);
          item.searchDifferences = Object.keys(searchExpected).filter(key => !isDeepStrictEqual(evidence[key], searchExpected[key]));
        }
      }
  }
  async function verify(job, authorization) {
    const result = await remote(`/stac/collections/${encodeURIComponent(job.collectionId)}`, authorization, { missing: true });
    job.collectionVerified = !!result && matchesJob(result.value, job);
    for (const item of job.items) {
      if (item.submitted === false) continue;
      try {
        await verifyItem(job, item, authorization);
        delete item.verificationError;
      } catch (error) {
        if (!job.individual || !await itemFailure(error, authorization, job.owner)) throw error;
        item.verificationError = error.message;
      }
    }
    return job.collectionVerified && job.items.every(item => !item.verificationError && (!item.overwrite || item.updated)
      && item.verified && item.searchable && !item.searchDifferences.length
      && (!item.expected.sys_xml_clob || item.xmlVerified && item.htmlVerified));
  }
  function verificationError(job) {
    const stored = [...new Set(job.items.flatMap(item => item.storedDifferences || []))];
    if (stored.length)
      return `Stored metadata differs: ${stored.join(", ")}. Not retried; don't reimport.`;
    const differences = [...new Set(job.items.flatMap(item => item.searchDifferences || []))];
    return differences.length
      ? `Stored; search shows different ${differences.join(", ")}. Don't reimport.`
      : "The collection or some item metadata, XML/HTML views or search results are missing or different. No writes were retried.";
  }
  async function checkUnconfirmedCollection(job, authorization) {
    let status;
    try {
      const result = await remote(`/stac/collections/${encodeURIComponent(job.collectionId)}`, authorization, { missing: true });
      status = !result ? "not-found" : matchesJob(result.value, job) ? "matching" : "different";
    } catch (error) {
      if (!(error instanceof Problem) || [401, 403].includes(error.status)) throw error;
      status = "unavailable";
    }
    job.collectionCheck = { status, checkedAt: new Date(now()).toISOString(), action: {
      matching: "A matching collection is visible. This does not prove which request created it. Review a new plan only after checking collection membership and item IDs.",
      "not-found": "The collection is not visible at this check. Visibility may lag. Ask the Geoportal operator to check receiver logs and storage before starting a new plan.",
      different: "A different definition is visible for this ID. Do not retry or replace it. Ask the Geoportal operator to resolve the conflict.",
      unavailable: "Studio could not read the collection. Check the destination and consult the Geoportal operator before further publication."
    }[status] };
    job.collectionVerified = status === "matching";
    job.state = "unverified";
  }
  async function waitForIndexedCollection(payload, authorization, expectedCollection) {
    // Geoportal's item transaction checks the collection search index, not its realtime document GET.
    for (let attempt = 0; attempt < 10; attempt++) {
      const result = await remote("/stac/collections?limit=10000", authorization);
      if (!Array.isArray(result.value.collections))
        throw new Problem(502, "Geoportal did not return a collection list. No items were submitted.");
      const indexed = result.value.collections.find(collection => collection.id === payload.collection.id);
      if (indexed) {
        if (!matchesCollection(indexed, expectedCollection))
          throw new Problem(409, "The indexed collection does not match your review. No items were submitted.");
        return;
      }
      if (attempt < 9) await delay(500);
    }
    throw new Problem(502, "The collection is not yet visible in Geoportal's collection index. No items were submitted. Check the saved result before another import.");
  }
  async function confirmExtent(id, authorization, expected) {
    // A later append reads the collection index, so both views must show the change.
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await remote(`/stac/collections/${encodeURIComponent(id)}`, authorization, { missing: true });
      if (current && isDeepStrictEqual(appendEvidence(current.value), expected)) {
        const list = await remote("/stac/collections?limit=10000", authorization);
        const indexed = Array.isArray(list.value.collections) ? list.value.collections.find(entry => entry.id === id) : undefined;
        if (indexed && isDeepStrictEqual(appendEvidence(indexed), expected)) return true;
      }
      if (attempt < 9) await delay(500);
    }
    return false;
  }
  // Runs inside the publish job once the approval asked for it. It returns the new definition's evidence, or null
  // when Studio declined before changing anything, so the items inside the extent are still published.
  async function widenInJob(job, payload, authorization, collection) {
    const id = job.collectionId, pending = job.widening, ids = pending.itemIds;
    const administrator = "Ask a Geoportal administrator to widen it in Geoportal's Collections panel, or publish these items to a new collection.";
    const declined = (code, message) => new Problem(409, `${message} ${administrator}`, { code });
    const refuse = (code, error) => { job.widening = { state: "refused", itemIds: ids, code, error }; return null; };
    const related = [];
    let stored;
    try {
      const automatic = declined("extent_automatic", "An automatic source keeps this collection's definition, so Studio will not change it.");
      if (dependencies.automation?.covers(config.id, id)) throw automatic;
      for await (const receipt of receipts(entry => entry.target === config.target && entry.collectionId === id && entry.id !== job.id)) {
        if (receipt.automatic) throw automatic;
        related.push(receipt);
      }
      const unavailable = declined("extent_unavailable", "Geoportal did not give Studio this collection's stored record, so nothing was changed.");
      try { stored = await remote(`/stac/allCollections/${encodeURIComponent(id)}`, authorization, { missing: true }); }
      catch (error) { throw error instanceof Problem && error.status === 401 ? error : unavailable; }
      if (!stored) throw unavailable;
      const withoutLinks = ({ links, ...definition }) => definition;
      if (!isDeepStrictEqual(withoutLinks(stored.value), withoutLinks(collection)))
        throw declined("extent_unavailable", "The collection's stored record differs from what Geoportal publishes, so Studio will not rewrite it.");
      if (stored.value.extent?.spatial?.geometry !== undefined)
        throw declined("extent_unavailable", "This collection has a custom boundary set in Geoportal, which Studio will not replace.");
      if (!Object.hasOwn(stored.value, "providers"))
        throw declined("extent_unavailable", "Geoportal requires providers on a collection record and this one has none, so Studio will not rewrite it.");
      if (hasUnsafeInteger(stored.text))
        throw declined("extent_unavailable", "This collection's stored record holds numbers that cannot be written back exactly, so Studio will not rewrite it.");
    } catch (error) {
      if (!(error instanceof Problem) || error.status === 401) throw error;
      return refuse(error.code ?? "extent_unavailable", error.message);
    }
    const { from, to } = widenedExtent(collection, payload.items.filter(item => ids.includes(item.id)));
    const withExtent = definition => {
      const next = structuredClone(definition);
      next.extent.spatial.bbox = [to.bbox];
      next.extent.temporal.interval = [to.interval];
      return next;
    };
    const record = withExtent(stored.value), after = withExtent(collection), expected = appendEvidence(after);
    const change = { at: new Date(now()).toISOString(), by: job.owner, change: "extent-widened" };
    // Receipts learn the new definition first, so an interrupted write never strands their owners.
    const recorded = [];
    for (const receipt of related.filter(entry => matchesJob(collection, entry))) {
      const successor = receipt.expectedCollection?.appendDigest ? expected : collectionEvidence(after);
      await amend(receipt.id, latest => {
        if (latest.definitionChanges?.some(known => isDeepStrictEqual(known.to, successor))) return null;
        latest.definitionChanges = [...latest.definitionChanges ?? [], { ...change, to: successor }];
        recorded.push({ receipt: receipt.id, successor });
        return latest;
      });
    }
    // Saved before the write: a crash from here on leaves a receipt that says the collection may be wider.
    job.widening = { state: "unconfirmed", itemIds: ids, from, to };
    job.definitionChanges = [{ ...change, to: expected }];
    await save(job);
    // Refused before anything changed, so lineage recorded ahead of the write would describe a change that never happened.
    const forget = async () => {
      delete job.definitionChanges;
      for (const { receipt, successor } of recorded)
        await amend(receipt, latest => {
          const kept = (latest.definitionChanges ?? []).filter(known => !isDeepStrictEqual(known.to, successor));
          if (kept.length) latest.definitionChanges = kept; else delete latest.definitionChanges;
          return latest;
        }).catch(() => {});
    };
    let uncertain;
    try {
      const result = await remote("/stac/collections", authorization, { method: "PUT", body: record });
      if (result.status !== 200 || String(result.value.code) !== "200") uncertain = new Problem(502, "Geoportal did not confirm the extent change.");
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      if (error.status === 401 || error.status === 403) await forget();
      if (error.status === 401) { job.widening = pending; throw error; }
      if (error.status === 403)
        return refuse("extent_denied", `Geoportal did not allow this account to change the collection's extent, so nothing was changed. ${administrator}`);
      uncertain = error;
    }
    let confirmed = false;
    try { confirmed = await confirmExtent(id, authorization, expected); }
    catch (error) {
      if (!(error instanceof Problem)) throw error;
      // The write was already sent, so an expired sign-in must not read as "nothing changed".
      if (error.status === 401) throw new Problem(401, "Geoportal sign-in expired before Studio could confirm the change. The collection may already be wider. Sign in and review this batch again.", { code: "extent_unconfirmed" });
    }
    if (!confirmed) throw new Problem(502, uncertain
      ? `${uncertain.message} Studio could not confirm the new extent. Check the collection in Geoportal before trying again.`
      : "Geoportal accepted the extent change but it is not visible yet. Review this batch again shortly; the collection may already be wider.", { code: "extent_unconfirmed" });
    job.widening = { state: "applied", itemIds: ids, from, to };
    return expected;
  }
  async function assignPublisherOwner(job, item, authorization) {
    const path = `/rest/metadata/item/${encodeURIComponent(item.id)}`;
    const stored = await remote(path, authorization);
    const source = stored.value.found === true ? stored.value._source : null;
    const expected = Object.fromEntries(Object.entries(item.expected).filter(([key]) => key !== "sys_owner_s"));
    if (!source || !isDeepStrictEqual(itemEvidence(source, expected), expected))
      throw new Problem(409, "The newly created item does not match the reviewed metadata. Ownership was not changed; check the receipt.");
    if (source.sys_owner_s === job.owner) { item.ownerVerified = true; return; }
    if (source.sys_owner_s != null && source.sys_owner_s !== "")
      throw new Problem(409, "The newly created item already belongs to another account. Ownership was not changed.");
    if (await identity(authorization) !== job.owner)
      throw new Problem(403, "Publisher identity changed. Ownership was not changed.");
    item.ownerAssignmentAttempted = true;
    await saveItem(job, item);
    // Some Geoportal versions do not implement owner reassignment; the item stays as Geoportal created it.
    if (!await remote(`${path}/owner/${encodeURIComponent(job.owner)}`, authorization, { method: "PUT", unsupported: true })) {
      item.ownerUnsupported = true;
      delete item.expected.sys_owner_s;
      await saveItem(job, item); return;
    }
    const confirmed = await remote(path, authorization);
    item.ownerVerified = confirmed.value.found === true && confirmed.value._source?.sys_owner_s === job.owner;
    if (!item.ownerVerified)
      throw new Problem(502, "Geoportal did not retain the publisher as owner. No ownership write was retried; check the receipt.");
  }
  function canOverwrite(doc, item, owner) {
    const source = doc?._source;
    return source?.type === "Feature" && source.id === item.id && source.collection === item.collection && source.sys_owner_s === owner;
  }
  function protectionDigest(source) {
    return hash(["sys_owner_s", "sys_access_s", "sys_access_groups_s", "sys_approval_status_s", "src_collections_s"]
      .map(key => source[key] ?? null));
  }
  async function submitItem(job, item, entry, authorization) {
        const prior = await lookupItem(item.id, authorization);
        if (entry.overwrite) {
          if (!canOverwrite(prior, item, job.owner) || hash(prior) !== entry.beforeDigest)
            throw new Problem(409, "The existing item changed since review or no longer belongs to you. Nothing was overwritten.");
          entry.protectionDigest = protectionDigest(prior._source);
        } else if (prior) throw new Problem(409, `Item ID "${item.id}" already exists on this destination. Nothing was overwritten.`);
        if (dependencies.thumbnails) {
          const previews = await dependencies.thumbnails.check([item], job.owner, config.id, job.studioAccount);
          if (previews.length) {
            entry.previewPublicationAttempted = true;
            await saveItem(job, entry);
            entry.publishedPreviews = await dependencies.thumbnails.publish([item], job.owner, config.id, job.studioAccount);
          }
        }
        entry.submitted = true;
        await saveItem(job, entry);
        if (entry.overwrite) {
          // Geoportal's STAC PUT resets owner/access. Its metadata PUT checks ownership
          // and retains receiver-managed fields; send XML through its metadata contract.
          const { sys_xml_clob: xml, sys_owner_s: owner, sys_metadatatype_s: metadataType, ...feature } = item;
          const [west, south, east, north] = item.bbox;
          const result = await remote(`/rest/metadata/item/${encodeURIComponent(item.id)}`, authorization, {
            method: "PUT", body: { ...feature, xml, title: item.properties.title || item.id, shape_geo: item.geometry,
              envelope_geo: item.envelope_geo || [{ type: "envelope", coordinates: [[west, north], [east, south]] }],
              url_granule_s: item.assets.thumbnail?.href ?? null }
          });
          if (result.status !== 200 || result.value.id !== item.id || result.value.status !== "updated")
            throw new Problem(502, "Geoportal did not confirm an update to the existing item. Check the receipt; do not retry.");
          entry.updated = true;
          await saveItem(job, entry);
          return;
        }
        const result = await remote(`/stac/collections/${encodeURIComponent(job.collectionId)}/items?async=false`,
          authorization, { method: "POST", body: item });
        if (result.status !== 201 || result.value.id !== item.id)
          throw new Problem(502, "Geoportal did not confirm item creation. Check the result; do not retry.");
        entry.created = true;
        await saveItem(job, entry);
        if (job.assignOwner) {
          await assignPublisherOwner(job, entry, authorization);
          await saveItem(job, entry);
        }
  }
  // A failure to list the import in the background job list must never touch the import that already holds its locks.
  function track(job) {
    if (!dependencies.jobs || !job.studioAccount) return null;
    try {
      return importReport(dependencies.jobs.begin({ owner: job.studioAccount, kind: "publish", total: job.items.length,
        title: `Publish ${itemsPhrase(job.items.length)} to ${job.collectionId}`, link: { receipt: job.id } }), job);
    } catch { console.error("The background job list could not start tracking this import."); return null; }
  }
  async function execute(job, payload, authorization, report = null) {
    try {
      if (job.individual && job.items.every(item => item.error))
        throw new Problem(409, "No items were eligible after source thumbnail preparation. No catalog writes were made.");
      const appendUser = job.mode === "append" && !job.automatic ? await identity(authorization, true) : undefined;
      if (appendUser && appendUser.username !== job.owner) throw new Problem(403, "Publisher identity changed since append review.");
      const review = { mode: job.mode, automatic: job.automatic, appendUser, individual: job.individual };
      let expectedCollection = job.expectedCollection;
      let { exceptions, collection } = await noConflicts(payload, authorization, { ...review, expectedCollection });
      if (job.widening?.state === "pending") {
        const widened = await widenInJob(job, payload, authorization, collection);
        report?.widened(Boolean(widened));
        if (widened) {
          // The items now fit, and the batch continues against the definition this job just wrote.
          expectedCollection = widened;
          ({ exceptions } = await noConflicts(payload, authorization, { ...review, expectedCollection }));
        }
      }
      for (const exception of exceptions) {
        const entry = job.items.find(item => item.id === exception.id);
        entry.error ||= job.widening?.state === "refused" && exception.kind === "extent" && job.widening.itemIds.includes(exception.id)
          ? `Not published: the collection's extent could not be widened. ${job.widening.error}` : exception.error;
      }
      if (job.mode === "create") {
        job.collectionSubmitted = true;
        await save(job);
        const collectionResult = await remote("/stac/collections", authorization, { method: "POST", body: payload.collection });
        if (collectionResult.status !== 201 || String(collectionResult.value.code) !== "201")
          throw new Problem(502, "Geoportal did not confirm collection creation. Check the result; do not retry.");
        job.collectionCreated = true;
      } else job.collectionReused = true;
      report?.collection();
      await save(job);
      await waitForIndexedCollection(payload, authorization, expectedCollection);
      for (const [index, item] of payload.items.entries()) {
        const entry = job.items[index];
        if (!entry.error) {
          try { await submitItem(job, item, entry, authorization); }
          catch (error) {
            if (!job.individual || !await itemFailure(error, authorization, job.owner)) throw error;
            entry.error = error.message;
            await saveItem(job, entry);
          }
        }
        report?.processed(index + 1);
      }
      report?.verifying();
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await verify(job, authorization)) { job.state = "completed"; break; }
        if (attempt < 2) await delay(1000);
      }
      if (job.state !== "completed") {
        job.state = job.items.some(item => item.error) ? "partial" : "unverified";
        job.error = job.state === "partial" ? "Batch finished with item exceptions. Check the listed items before any further import." : verificationError(job);
      }
    } catch (error) {
      job.state = job.collectionSubmitted || job.items.some(item => item.submitted) ? "partial" : "failed";
      job.error = error instanceof Problem || error instanceof ThumbnailError ? error.message : "Import stopped because its local receipt could not be updated. Check the result before further work.";
      if (!(error instanceof Problem) && !(error instanceof ThumbnailError)) console.error("Geoportal import receipt failed; no further writes attempted.");
    } finally {
      job.finishedAt = new Date(now()).toISOString();
      try { await save(job); }
      catch { console.error("Geoportal final import receipt could not be saved."); }
      for (const id of [job.collectionId, ...job.items.map(item => item.id)]) locks.delete(id);
      running.delete(job.id);
      // The job list is advisory: it is closed only after the locks are free, and it can never fail the import.
      try { await report?.finish(); }
      catch { console.error("The background job list could not record this import's outcome."); }
    }
  }
  function sessionId(req) {
    return (req.headers.cookie || "").split(";").map(part => part.trim()).find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  }
  function sessionFor(req) {
    const id = sessionId(req);
    const session = sessions.get(id);
    if (!session || session.expires <= now() || session.studioAccount !== req.studioAccount?.key) {
      if (id) sessions.delete(id);
      throw new Problem(401, "Your Studio publishing sign-in expired. Sign in again; saved import receipts are retained.");
    }
    return session;
  }
  function usesStudioAuthentication() {
    const registration = dependencies.studioIdentity?.registration?.();
    return !!registration && config.authentication?.method === "arcgis-oauth"
      && config.authentication.portalUrl === registration.portalUrl
      && config.authentication.clientId === registration.clientId;
  }
  return {
    enabled: !!config,
    beginOperation() {
      if (configuring) throw new Problem(409, "Destination sign-in settings are being updated.");
      inFlight++;
    },
    endOperation() { inFlight--; },
    beginConfigurationChange() {
      if (inFlight || running.size || locks.size)
        throw new Problem(409, "This destination is busy. Finish its active operations before changing sign-in settings.");
      configuring = true;
    },
    endConfigurationChange() { configuring = false; },
    matchesCallback: browserAuth.matchesCallback,
    automaticIdentity: auth => identity(auth.authorization),
    async automaticCredential(stored) {
      if (!isObject(stored) || stored.target !== config.target) throw new Problem(503, "The stored publisher credential belongs to another destination. Authorize again.");
      if (stored.method === "basic")
        return { username: stored.username, authorization: "Basic " + Buffer.from(`${stored.username}:${stored.password}`).toString("base64") };
      if (stored.method !== "arcgis-refresh" || config.authentication?.method !== "arcgis-oauth"
        || stored.refresh?.portalUrl !== config.authentication.portalUrl)
        throw new Problem(503, "The stored publisher credential no longer matches this destination's sign-in. Authorize again.");
      let arcgis;
      try { arcgis = await refreshArcGISAuthorization(stored.refresh, { fetch: fetcher, now }); }
      catch (error) {
        throw new Problem(401, "ArcGIS refused the stored publisher authorization (it may have expired after 90 days or been revoked). Remove and add the automatic source again.");
      }
      const exchanged = await exchangeArcGISAuthorization(config, arcgis.authorization, stored.username, { fetch: fetcher, now, identity });
      return { username: exchanged.user.username, authorization: exchanged.authorization.value,
        ...(arcgis.updated ? { updated: { ...stored, refresh: arcgis.updated } } : {}) };
    },
    async automaticPublish(workflow, item, id, auth) {
      if (configuring) throw new Problem(409, "Destination sign-in settings are being updated.");
      if (!uuid.test(id)) throw new Problem(400, "Invalid automatic receipt ID.");
      if (await identity(auth.authorization) !== workflow.owner) throw new Problem(403, "Automatic publisher identity changed.");
      assertCoverage(item, workflow.collection);
      const assetPolicy = workflow.source?.runtime && workflow.sourceUser && dependencies.imageryLinks
        ? await dependencies.studioIdentity.assetOwner(workflow.sourceUser) : null;
      const { privateAssets: _, ...payload } = preparePublication({ collectionId: workflow.collection.id, items: [item] }, config.target, workflow.owner,
        workflow.source?.runtime && workflow.sourceUser && dependencies.imageryLinks
          ? items => dependencies.imageryLinks.rewrite(items, workflow.sourceUser, config.id, assetPolicy) : null);
      payload.collection = { ...structuredClone(workflow.collection), providers: workflow.collection.providers || [],
        assets: workflow.collection.assets || {}, links: payload.collection.links };
      if (JSON.stringify(payload).length > 5 * 1024 ** 2)
        throw new Problem(413, "Prepared automatic metadata exceeds the 5 MiB publication limit.");
      const ids = [payload.collection.id, item.id];
      if (ids.some(id => locks.has(id))) throw new Problem(409, "Another Studio import is using these IDs.");
      const { mode } = await noConflicts(payload, auth.authorization, { automatic: true });
      const job = { id, owner: workflow.owner, target: config.target, collectionId: payload.collection.id,
        automatic: true, mode, digest: hash(payload), state: "running", startedAt: new Date(now()).toISOString(),
        collectionSubmitted: false, collectionCreated: false, collectionVerified: false,
        expectedCollection: collectionEvidence(payload.collection),
        items: payload.items.map(item => ({ id: item.id, expected: itemEvidence(item), submitted: false, created: false, verified: false, searchable: false })),
        assetAccessVerified: false };
      if (ids.some(id => locks.has(id))) throw new Problem(409, "Another Studio import is using these IDs.");
      for (const id of ids) locks.add(id);
      running.set(id, job);
      // Receipt existence is the write-ahead boundary. Never reuse an automatic request ID.
      try {
        await store.create(job);
      } catch (error) {
        for (const id of ids) locks.delete(id);
        running.delete(id);
        throw error;
      }
      await execute(job, payload, { value: auth.authorization, expires: now() + 10 * 60000 });
      return summary(job);
    },
    async automaticReconcile(workflow, id, auth) {
      if (await identity(auth.authorization) !== workflow.owner) throw new Problem(403, "Automatic publisher identity changed.");
      const job = await load(id, { username: workflow.owner });
      if (running.has(id)) return summary(job);
      if (await verify(job, auth.authorization)) { job.state = "completed"; delete job.error; }
      else { job.state = "unverified"; job.error = verificationError(job); }
      await save(job);
      return summary(job);
    },
    close() { clearInterval(sweep); sessions.clear(); browserAuth.close(); },
    async handle(req, res, url) {
      res.setHeader("Cache-Control", "no-store");
      inFlight++;
      try {
        if (configuring) throw new Problem(409, "Destination sign-in settings are being updated. Try again shortly.");
        if (req.method === "GET" && url.pathname === "/api/geoportal/config") {
          json(res, 200, config ? { enabled: true, target: config.target, label: config.label }
            : { enabled: false, message: "Geoportal publishing is not configured on this server." });
          return;
        }
        if (!config) throw new Problem(503, "Geoportal publishing is not configured.");
        if (!["GET", "POST"].includes(req.method)) throw new Problem(405, "Method not supported.");
        if (req.method === "POST" && req.headers.origin !== config.publicOrigin)
          throw new Problem(403, "Publishing requests must originate from this Studio.");
        if (req.method === "GET" && url.pathname === "/api/geoportal/oauth-callback") {
          await browserAuth.callback(req, res, url); return;
        }
        if (req.method === "GET" && url.pathname === "/api/geoportal/oauth-return") {
          browserAuth.returned(res); return;
        }
        if (req.method === "GET" && url.pathname === "/api/geoportal/oauth-pending") {
          json(res, 200, browserAuth.pending(req)); return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/oauth-start") {
          await body(req);
          json(res, 200, browserAuth.start(req, res)); return;
        }
        if (req.method === "POST" && ["/api/geoportal/oauth-status", "/api/geoportal/oauth-cancel"].includes(url.pathname)) {
          const input = await body(req);
          if (!isObject(input) || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.requestId))
            throw new Problem(400, "A browser-bound sign-in request is required.");
          json(res, 200, url.pathname.endsWith("/oauth-status")
            ? browserAuth.status(req, res, input.requestId) : browserAuth.cancel(req, res, input.requestId)); return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/login") {
          if (config.authentication?.method && config.authentication.method !== "basic")
            throw new Problem(409, "Password sign-in is not enabled for this destination. Use its configured authentication method.");
          limitSignIn(req);
          const input = await body(req);
          if (!isObject(input) || typeof input.username !== "string" || !input.username.trim()
            || input.username.length > 200 || /[:\r\n]/.test(input.username)
            || typeof input.password !== "string" || !input.password || input.password.length > 1024)
            throw new Problem(400, "Enter your Geoportal username and password.");
          const authorization = "Basic " + Buffer.from(`${input.username.trim()}:${input.password}`).toString("base64");
          input.password = "";
          const user = await identity(authorization, true);
          json(res, 200, createSession(req, res, user, { value: authorization, expires: now() + lifetime }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/studio-session") {
          const input = await body(req);
          if (!isObject(input) || Object.keys(input).length)
            throw new Problem(400, "Studio connection does not accept credentials or destination overrides.");
          if (!usesStudioAuthentication() || !dependencies.studioIdentity?.withGeoportalAuthorization)
            throw new Problem(409, "This Geoportal uses different authentication. Use its separate sign-in.");
          limitSignIn(req);
          const result = await dependencies.studioIdentity.withGeoportalAuthorization(req, config.authentication,
            (authorization, username) => exchangeArcGISAuthorization(config, authorization, username, { fetch: fetcher, now, identity }));
          json(res, 200, { signedIn: true, ...createSession(req, res, result.user, result.authorization) });
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/geoportal/session") {
          try {
            const session = sessionFor(req);
            const user = await identity(session.authorization, true);
            if (user.username !== session.username) throw new Problem(401, "Geoportal identity changed. Sign in again.");
            session.canManageDestinations = false;
            json(res, 200, { signedIn: true, username: session.username, csrf: session.csrf,
              canManageDestinations: session.canManageDestinations });
          } catch (error) {
            if (!(error instanceof Problem) || ![401, 403].includes(error.status)) throw error;
            const existed = sessions.delete(sessionId(req));
            json(res, 200, { signedIn: false, canReuseStudio: usesStudioAuthentication() && sessionId(req) !== "signed-out",
              ...(existed ? { message: error.message } : {}) });
          }
          return;
        }
        const session = sessionFor(req);
        if (req.method === "POST" && req.headers["x-studio-csrf"] !== session.csrf)
          throw new Problem(403, "Publishing confirmation expired. Reload the publishing panel.");
        if (req.method === "POST" && ["/api/geoportal/destinations", "/api/geoportal/destination-discovery"].includes(url.pathname)) {
          throw new Problem(403, "Use Connections & setup with the separate Studio owner account. Geoportal roles do not grant setup access.");
        }
        if (url.pathname === "/api/geoportal/automation") {
          if (req.method === "GET") {
            json(res, 200, { workflows: dependencies.automation?.status(session.username, config.id) || [] });
          } else {
            if (!dependencies.automation) throw new Problem(503, "Automatic sources are not configured.");
            const input = await body(req);
            if (!isObject(input)) throw new Problem(400, "An automatic source request is required.");
            let workflows;
            if (input.action === "create") {
              if (!req.studioAccount?.username) throw new Problem(401, "Sign in to Studio to add automatic sources.");
              workflows = await dependencies.automation.create(input, { user: session.username, target: config.id,
                sourceUser: req.studioAccount.username, studioAccount: req.studioAccount.key,
                checkCollection: async id => {
                  if (await remote(`/stac/collections/${encodeURIComponent(id)}`, session.authorization.value, { missing: true }))
                    throw new Problem(409, "That collection already exists. Automatic updates need a new, dedicated collection ID.");
                },
                grant: async publisher => {
                  if (config.authentication?.method === "arcgis-oauth") {
                    if (publisher !== undefined) throw new Problem(400, "This Geoportal uses ArcGIS sign-in; no password is needed.");
                    if (!session.authorization.refresh)
                      throw new Problem(409, "Sign out of publishing and sign in again, then add the automatic source. Studio needs a fresh ArcGIS authorization to store.");
                    return { method: "arcgis-refresh", target: config.target, username: session.username, refresh: session.authorization.refresh };
                  }
                  if ((config.authentication?.method || "basic") !== "basic") throw new Problem(409, "This destination's sign-in method cannot run unattended.");
                  if (!isObject(publisher) || typeof publisher.username !== "string" || !publisher.username.trim()
                    || /[:\r\n]/.test(publisher.username) || publisher.username.length > 200
                    || typeof publisher.password !== "string" || !publisher.password || publisher.password.length > 1024)
                    throw new Problem(400, "Enter the publisher account's username and password.");
                  return { method: "basic", target: config.target, username: publisher.username.trim(), password: publisher.password };
                } });
            } else if (input.action === "remove") workflows = await dependencies.automation.remove(input.id, session.username, config.id);
            else workflows = await dependencies.automation.setEnabled(input.id, input.enabled, session.username, config.id, input.confirm);
            json(res, 200, { workflows });
          }
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/logout") {
          for (const [id, value] of sessions) if (value === session) sessions.delete(id);
          res.setHeader("Set-Cookie", `${cookieName}=signed-out; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=1800`);
          json(res, 200, { signedOut: true }); return;
        }
        if (req.method === "POST" && ["/api/geoportal/source-roots", "/api/geoportal/source-list",
          "/api/geoportal/source-products-list", "/api/geoportal/extract-products",
          "/api/geoportal/extract-source", "/api/geoportal/extract-upload", "/api/geoportal/source-thumbnail"].includes(url.pathname)) {
          try {
            if (!dependencies.sources?.enabled) throw new Problem(503, "Source extraction is not configured.");
            const upload = url.pathname.endsWith("/extract-upload");
            const thumbnailWrite = url.pathname.endsWith("/source-thumbnail");
            if (upload && req.headers["content-type"] !== "application/octet-stream")
              throw new Problem(415, "Upload raw file bytes with application/octet-stream.");
            const input = upload ? {
              path: url.searchParams.get("path") || "", size: Number(url.searchParams.get("size")),
              consent: url.searchParams.get("consent") === "true",
              ...(url.searchParams.has("filenameTimezone")
                ? { filenameTimezone: url.searchParams.get("filenameTimezone") } : {})
            } : await body(req);
            if (!isObject(input)) throw new Problem(400, "A source request is required.");
            if (thumbnailWrite && input.kind !== "server")
              throw new Problem(400, "Use the Studio storage connection to write cloud thumbnails.");
            const result = url.pathname.endsWith("/source-roots") ? dependencies.sources.roots(session.username, config.id)
              : url.pathname.endsWith("/source-list")
              ? await dependencies.sources.list(input, session.username, config.id)
              : url.pathname.endsWith("/source-products-list")
              ? await dependencies.sources.productInventory(input, session.username, config.id)
              : url.pathname.endsWith("/extract-products")
              ? await dependencies.sources.extractProductForSource(input, session.username, config.id)
              : thumbnailWrite
              ? await dependencies.sources.writeThumbnail(input, session.username, config.id, false, req.studioAccount?.key)
              : await dependencies.sources.extract(input, session.username, config.id, upload ? req : undefined, undefined, false, req.studioAccount?.key);
            json(res, 200, result);
          } catch (error) {
            const problem = error instanceof Problem ? error : sourceProblem(error);
            if (!res.destroyed) json(res, problem.status, { error: problem.message,
              ...(problem.code === "extraction_busy" ? { code: "extraction_busy" } : {}) });
          }
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/plan") {
          if ([...running.values()].some(job => job.owner === session.username))
            throw new Problem(409, "An import is already running for this account.");
          const input = await body(req);
          if (!isObject(input)) throw new Problem(400, "A reviewed collection and its items are required.");
          session.plan = null;
          if (input.collectionAction !== undefined && !["append", "detect"].includes(input.collectionAction))
            throw new Problem(400, "Choose detect or append, or omit the collection action for standard publication review.");
          if (input.individual !== undefined && typeof input.individual !== "boolean")
            throw new Problem(400, "The item-by-item review setting must be a boolean.");
          const linkUser = req.studioAccount?.username;
          if (input.browserAssets === true && (!linkUser || !dependencies.imageryLinks))
            throw privateViewingProblem(503, "Private browser access needs Studio sign-in and a configured storage gateway. You can use the original links instead.");
          const assetPolicy = linkUser && dependencies.imageryLinks
            ? await dependencies.studioIdentity.assetPolicy(req, input.browserAssets === true ? input.assetGroups : []) : null;
          if (input.browserAssets === true && !dependencies.imageryLinks.supportsGeoportal(config.id, assetPolicy.owner))
            throw privateViewingProblem(422, "Private Geoportal viewing requires the same-origin asset bridge for this destination and ArcGIS organization. Ask the operator to configure it, or use the original links instead.");
          const outside = new Set();
          const { privateAssets, ...payload } = preparePublication(input, config.target, session.username,
            linkUser && dependencies.imageryLinks ? items => dependencies.imageryLinks.rewrite(items, linkUser, config.id, assetPolicy,
              input.browserAssets === true ? item => outside.add(String(item?.id ?? "")) : undefined) : null);
          if (outside.size) {
            const total = payload.items.length;
            throw privateViewingProblem(422, `${outside.size} of ${total} ${total === 1 ? "item links" : "items link"} to files outside your connected private sources, so Geoportal can't show them privately. Connect that Blob container or S3 bucket in Sources, or use the original links.`,
              { unmatched: outside.size, total, examples: [...outside].slice(0, 3) });
          }
          if (input.browserAssets === true && privateAssets === 0)
            throw privateViewingProblem(422, "No assets matched a private Blob or S3 connection for this account and destination. Connect the source in Sources, or use the original links.");
          if (dependencies.thumbnails && !input.individual) await dependencies.thumbnails.check(payload.items, session.username, config.id, req.studioAccount?.key);
          const user = await identity(session.authorization, true);
          if (user.username !== session.username) throw new Problem(401, "Geoportal identity changed. Sign in again.");
          const { mode, definition, exceptions, collection } = await noConflicts(payload, session.authorization, {
            appendUser: input.collectionAction === "append" ? user : undefined,
            detect: input.collectionAction === "detect", individual: input.individual
          });
          if (input.individual) for (const item of payload.items) {
            // An extent exception is provisional: widen only for items nothing else would skip.
            const earlier = exceptions.findIndex(exception => exception.id === item.id);
            if (earlier >= 0 && !exceptions[earlier].widenable) continue;
            let skipped;
            try {
              if (dependencies.thumbnails) await dependencies.thumbnails.check([item], session.username, config.id, req.studioAccount?.key);
              const prior = await lookupItem(item.id, session.authorization);
              if (prior) {
                const eligible = mode === "append" && canOverwrite(prior, item, user.username);
                if (earlier < 0 || !eligible) skipped = { id: item.id, error: eligible ? "Already exists in this collection."
                  : "This ID exists but is not your item in this collection. Choose a new item ID.",
                  ...(eligible ? { beforeDigest: hash(prior) } : {}) };
                // An own item outside the extent keeps its extent exception and may also be replaced, together with the widening.
                else exceptions[earlier].beforeDigest = hash(prior);
              }
            } catch (error) {
              if (!await itemFailure(error, session.authorization, user.username)) throw error;
              skipped = { id: item.id, error: error.message };
            }
            if (skipped) { if (earlier < 0) exceptions.push(skipped); else exceptions[earlier] = skipped; }
          }
          const widenIds = mode === "append" && input.individual
            ? exceptions.filter(exception => exception.kind === "extent" && exception.widenable).map(exception => exception.id) : [];
          const widening = widenIds.length
            ? { itemIds: widenIds, ...widenedExtent(collection, payload.items.filter(item => widenIds.includes(item.id))) } : undefined;
          const plan = { id: randomUUID(), mode, expires: now() + 10 * 60000, payload,
            individual: input.individual === true, exceptions, ...(widening ? { widening } : {}),
            expectedCollection: definition, digest: hash(mode === "append" ? { mode, payload, definition } : payload), jobId: null,
            assignOwner: input.assignOwner === true };
          session.plan = plan;
          json(res, 200, { id: plan.id, mode, collectionId: payload.collection.id, itemCount: payload.items.length,
            ...(plan.individual ? { exceptions: exceptions.map(({ id, error, beforeDigest, kind, widenable }) =>
              ({ id, error, canOverwrite: !!beforeDigest, ...(kind ? { kind, widenable } : {}) })) } : {}),
            ...(widening ? { widening } : {}),
            workflow: "direct", assignOwner: plan.assignOwner, privateAssets, canonicalAssets: input.canonicalAssets === true,
            ...(input.browserAssets === true ? { browserAssets: true, assetGroups: assetPolicy.groups } : {}),
            username: session.username, target: config.target, expiresAt: new Date(plan.expires).toISOString() });
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/publish") {
          const input = await body(req), plan = session.plan;
          if (!isObject(input) || !plan || input.planId !== plan.id) throw new Problem(409, "Review this batch before importing.");
          if (plan.jobId) { json(res, 200, summary(running.get(plan.jobId) || await load(plan.jobId, session))); return; }
          if (plan.expires <= now() || input.confirm !== true) throw new Problem(409, "Explicit publication confirmation is required for a current plan.");
          const overwrite = input.overwriteIds ?? [], missingPreviews = input.failedThumbnailIds ?? [];
          for (const ids of [overwrite, missingPreviews]) if (!Array.isArray(ids) || ids.length > plan.payload.items.length || new Set(ids).size !== ids.length
            || ids.some(id => !plan.individual || !plan.payload.items.some(item => item.id === id)))
            throw new Problem(400, "Item choices must refer to distinct IDs in this review.");
          if (input.widenCollection !== undefined && typeof input.widenCollection !== "boolean")
            throw new Problem(400, "The collection widening choice must be a boolean.");
          if (overwrite.some(id => !plan.exceptions.some(item => item.id === id && item.beforeDigest)))
            throw new Problem(409, "Only existing items explicitly offered for overwrite in this review can be replaced.");
          // Widening is consent for the items this review offered it for; the extent is then widened only as far as the items still selected need.
          const offered = plan.widening?.itemIds ?? [];
          let widened = [];
          if (input.widenCollection === true) {
            if (!plan.widening) throw new Problem(409, "Only an append review that offered a wider extent can widen a collection. Review this batch again.");
            widened = offered.filter(id => !missingPreviews.includes(id)
              && (overwrite.includes(id) || !plan.exceptions.find(item => item.id === id)?.beforeDigest));
            if (!widened.length)
              throw new Problem(409, "No item selected for publication needs a wider extent. Clear the widening option or choose an item that does.");
          } else if (overwrite.some(id => offered.includes(id)))
            throw new Problem(409, "Replacing an item outside the collection's extent also needs the collection widened. Choose the widening or clear that replacement.");
          if ([...running.values()].some(job => job.owner === session.username))
            throw new Problem(409, "An import is already running for this account.");
          const ids = [plan.payload.collection.id, ...plan.payload.items.map(item => item.id)];
          if (ids.some(id => locks.has(id))) throw new Problem(409, "Another Studio import is using these IDs.");
          const job = { id: plan.id, owner: session.username, target: config.target, collectionId: plan.payload.collection.id,
            assignOwner: plan.assignOwner, studioAccount: req.studioAccount?.key,
            mode: plan.mode, digest: plan.digest, state: "running", startedAt: new Date(now()).toISOString(),
            collectionSubmitted: false, collectionCreated: false, collectionVerified: false,
            expectedCollection: plan.expectedCollection,
            individual: plan.individual,
            ...(widened.length ? { widening: { state: "pending", itemIds: widened } } : {}),
            items: plan.payload.items.map(item => {
              const conflict = plan.exceptions.find(entry => entry.id === item.id);
              return { id: item.id, expected: itemEvidence(item), submitted: false, created: false, verified: false, searchable: false,
                ...(missingPreviews.includes(item.id) ? { error: "Source thumbnail write was not confirmed. Item not submitted; check source storage before retrying." }
                  : overwrite.includes(item.id) ? { overwrite: true, beforeDigest: conflict.beforeDigest }
                  : widened.includes(item.id) ? {}
                  : conflict ? { error: conflict.error } : {}) };
            }),
            assetAccessVerified: false };
          if (job.items.every(item => item.error) && !missingPreviews.length)
            throw new Problem(409, "No items selected for publication. Correct the listed IDs or select an eligible overwrite.");
          plan.jobId = job.id;
          for (const id of ids) locks.add(id);
          running.set(job.id, job);
          try { await save(job); }
          catch (error) {
            running.delete(job.id);
            for (const id of ids) locks.delete(id);
            throw error;
          }
          void execute(job, plan.payload, {
            ...session.authorization, expires: Math.min(session.expires, now() + importBudget(job.items.length))
          }, track(job));
          json(res, 202, summary(job)); return;
        }
        if (req.method === "GET" && url.pathname === "/api/geoportal/jobs") {
          json(res, 200, await history(url, session)); return;
        }
        const id = url.searchParams.get("id") || "";
        if (req.method === "GET" && url.pathname === "/api/geoportal/job") {
          json(res, 200, summary(await load(id, session))); return;
        }
        if (req.method === "POST" && url.pathname === "/api/geoportal/reconcile") {
          const job = await load(id, session);
          if (running.has(job.id)) { json(res, 200, summary(job)); return; }
          if (!job.collectionSubmitted && !job.items.some(item => item.submitted)) { json(res, 200, summary(job)); return; }
          if (job.collectionSubmitted && !job.collectionCreated && !job.items.some(item => item.submitted)) {
            await checkUnconfirmedCollection(job, session.authorization);
          } else if (await verify(job, session.authorization)) { job.state = "completed"; delete job.error; }
          else if (job.individual && job.items.some(item => item.error)) {
            job.state = "partial"; job.error = "Some items still need attention. No writes were retried.";
          } else { job.state = "unverified"; job.error = verificationError(job); }
          // A widening may have recorded its lineage on this receipt while the check was running.
          await amend(job.id, latest => {
            if (latest.definitionChanges) job.definitionChanges = latest.definitionChanges; else delete job.definitionChanges;
            return job;
          });
          json(res, 200, summary(job)); return;
        }
        throw new Problem(404, "Unknown publishing operation.");
      } catch (error) {
        if (error instanceof StudioSessionRequired) res.setHeader("X-Studio-Sign-In", "required");
        if (!(error instanceof Problem) && !(error instanceof ThumbnailError) && !(error instanceof AutomationError) && !(error instanceof AuthenticationError)) console.error("Geoportal operation failed; request/credentials were not logged.");
        const expected = error instanceof Problem || error instanceof ThumbnailError || error instanceof AutomationError || error instanceof AuthenticationError;
        json(res, expected ? error.status : 500, expected
          ? { error: error.message, ...(error instanceof Problem && error.code ? { code: error.code, ...(error.details ? { details: error.details } : {}) } : {}) }
          : { error: "Studio could not complete this operation. No automatic write retry was made." });
      } finally { inFlight--; }
    }
  };
}

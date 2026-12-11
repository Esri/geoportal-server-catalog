import { Readable } from "node:stream";
import { exportBatch, exportStaticCatalog, importItems, isObject, issues } from "../src/domain.ts";
import { metadataGaps } from "../src/descriptive-metadata.ts";
import { isoMetadata } from "../src/iso-metadata.ts";
import { createMcpOAuth } from "./mcp-oauth.mjs";

const base = "/api/automation/v1/";
const legacyProtocolVersion = "2025-06-18";
const currentProtocolVersion = "2026-07-28";
const object = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string", minLength: 1, maxLength: 2000 };
const target = { type: "string", pattern: "^[a-z][a-z0-9-]{0,39}$" };
const batch = object({
  collectionId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,24}$" },
  items: { type: "array", minItems: 1, maxItems: 500, items: { type: "object" } }
}, ["collectionId", "items"]);
const source = object({
  kind: { type: "string", enum: ["server", "azure", "s3"] }, location: text,
  path: text, size: { type: "number" }, modified: { type: "number" }, etag: text,
  consent: { type: "boolean", const: true }, filenameTimezone: { type: "string", const: "UTC" },
  key: text, cursor: { type: "string", minLength: 1, maxLength: 16000 },
  folder: { type: "string", maxLength: 2000 }
}, ["kind", "location"]);
const sourceArguments = object({ targetId: target, input: source }, ["input"]);
const consent = { type: "boolean", const: true };
const cloudRoutes = { "source-list": "list", "source-products-list": "products-list",
  "extract-source": "extract", "extract-products": "products-extract" };
const operations = [
  { name: "connections", description: "List configured destinations and source capabilities. Does not sign in.", route: "config", method: "GET", schema: object() },
  { name: "publisher-session", description: "Check the selected Geoportal's verified publishing session. Does not sign in. MCP output excludes session CSRF values.", route: "session", method: "GET", target: true, schema: object({ targetId: target }, ["targetId"]) },
  { name: "source-roots", description: "List source roots approved for the selected publishing account.", route: "source-roots", target: true, schema: object({ targetId: target }, ["targetId"]) },
  { name: "source-list", description: "Read a bounded approved source inventory. NAS needs targetId; cloud uses the Studio account's registered source. Does not upload or publish.", route: "source-list", target: true, schema: sourceArguments },
  { name: "harvest-stac", description: "After explicit approval, read public STAC static documents or API item pages under the selected URL for review. Never fetches asset bytes, writes or publishes.", sourceRoute: "stac-crawl",
    schema: object({ input: object({ url: text, consent }, ["url", "consent"]) }, ["input"]) },
  { name: "harvest-sdma", description: "After explicit approval, list assets in an approved AWS SDMA project. Supply assetId to list that asset's file names, paths and safe S3 references instead. Does not read file bytes, issue presigned URLs or modify SDMA.", sourceRoute: "sdma-assets",
    schema: object({ input: object({ connectionId: target, assetId: { type: "string", pattern: "^asset-[a-fA-F0-9]{32}$" },
      consent }, ["connectionId", "consent"]) }, ["input"]) },
  { name: "source-products-list", description: "Discover native multi-asset product packages in an approved source. NAS needs targetId; cloud uses registered account scope. Does not extract or publish.", route: "source-products-list", target: true, schema: sourceArguments },
  { name: "extract-source", description: "Extract metadata using the existing bounded worker. NAS needs targetId. Requires explicit extraction consent; does not publish.", route: "extract-source", target: true, schema: sourceArguments, effect: true },
  { name: "extract-products", description: "Extract a native multi-asset product through the existing worker. NAS needs targetId. Requires explicit extraction consent; does not publish.", route: "extract-products", target: true, schema: sourceArguments, effect: true },
  { name: "review", description: "Validate supplied STAC items and report core errors and optional discovery gaps. No writes.", local: true, schema: batch },
  { name: "export-catalog", description: "Return a portable relative-link STAC catalog and ISO companions for reviewed items. No hosting or publication.", local: true, schema: batch },
  { name: "plan-publish", description: "Validate a reviewed batch, destination, publisher and collisions. Returns a short-lived plan; does not publish. Present the plan to a human before confirmation.", route: "plan", target: true,
    schema: object({ targetId: target, input: object({ ...batch.properties,
      sourceItems: { type: "array", maxItems: 500, items: text },
      collectionAction: { type: "string", const: "append", description: "Explicitly review appending to the named existing collection. Never falls back to creating it." },
      canonicalAssets: { type: "boolean" }, browserAssets: { type: "boolean" },
      assetGroups: { type: "array", maxItems: 50, items: text }, assignOwner: { type: "boolean" }
    }, batch.required) }, ["targetId", "input"]) },
  { name: "confirm-publish", description: "Start exactly the reviewed plan after explicit human approval of destination, account, collection, assets and item count. Never infer approval or retry with a new plan after uncertainty.", route: "publish", target: true, effect: true, destructive: true,
    schema: object({ targetId: target, input: object({ planId: text, confirm: { type: "boolean", const: true } }, ["planId", "confirm"]) }, ["targetId", "input"]) },
  { name: "jobs", description: "Read account/destination-scoped publication receipts, with bounded pagination.", route: "jobs", method: "GET", target: true, schema: object({ targetId: target, offset: { type: "integer", minimum: 0 } }, ["targetId"]) },
  { name: "job", description: "Read a saved publication receipt. A started job is not completed publication.", route: "job", method: "GET", target: true, schema: object({ targetId: target, id: text }, ["targetId", "id"]) },
  { name: "reconcile", description: "Read the existing remote outcome and persist receipt evidence; never resubmit writes.", route: "reconcile", target: true, effect: true, schema: object({ targetId: target, id: text }, ["targetId", "id"]) }
];
// Groups the explorer's operations so STAC creation/ingestion work appears before
// account and receipt browsing, matching the order most automation clients need.
const operationGroups = [
  { tag: "STAC creation & ingestion", description: "Discover sources, extract native metadata, review items and publish a reviewed batch.",
    names: ["source-roots", "source-list", "harvest-stac", "harvest-sdma", "source-products-list", "extract-source", "extract-products", "review", "export-catalog", "plan-publish", "confirm-publish"] },
  { tag: "Connections & account", description: "Configured destinations and the current publisher session.",
    names: ["connections", "publisher-session"] },
  { tag: "Jobs & receipts", description: "Read-only publication receipts and reconciliation; never resubmits writes.",
    names: ["jobs", "job", "reconcile"] }
];
const operationResponses = {
  "200": { description: "Operation result.", content: { "application/json": { schema: { type: "object" } } } },
  "400": { description: "Invalid arguments.", content: { "application/json": { schema: object({ error: text }) } } },
  "401": { description: "Sign in, or supply a valid ArcGIS Enterprise OAuth bearer token." },
  "403": { description: "Wrong Origin, missing/stale Studio CSRF header, or no destination permission." },
  "422": { description: "Resolve the reported review errors before export or publish." },
  "502": { description: "The destination backend did not respond as expected." }
};
function openApiDocument(publicOrigin) {
  const paths = {};
  for (const operation of operations) {
    const group = operationGroups.find(entry => entry.names.includes(operation.name));
    paths[base + operation.name] = { post: {
      operationId: operation.name, summary: operation.description,
      tags: [group ? group.tag : "Other"],
      requestBody: { required: true, content: { "application/json": { schema: operation.schema } } },
      responses: operationResponses
    } };
  }
  return {
    openapi: "3.1.0",
    info: { title: "STAC Ingestion Studio automation API", version: "1",
      description: "STAC source discovery, metadata extraction, review and publishing operations. Authenticate with an ArcGIS Enterprise OAuth bearer token (use Authorize below), or sign in to Studio in the browser so \"Try it out\" can reuse the current session. See /docs/automation-api.md for the full narrative reference." },
    servers: publicOrigin ? [{ url: publicOrigin }] : [],
    tags: operationGroups.map(group => ({ name: group.tag, description: group.description })),
    components: { securitySchemes: { studioBearer: { type: "http", scheme: "bearer", bearerFormat: "ArcGIS OAuth access token" } } },
    security: [{ studioBearer: [] }],
    paths
  };
}

class ApiError extends Error {
  constructor(status, message, rpcCode) { super(message); this.status = status; this.rpcCode = rpcCode; }
}
function validate(value, schema, path = "arguments") {
  if (schema.type === "object") {
    if (!isObject(value)) throw new ApiError(400, `${path} must be an object.`);
    for (const key of schema.required || []) if (!(key in value)) throw new ApiError(400, `${path}.${key} is required.`);
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties || {}, key)) validate(entry, schema.properties[key], `${path}.${key}`);
      else if (schema.additionalProperties === false) throw new ApiError(400, `Unsupported field: ${path}.${key}.`);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < (schema.minItems || 0) || value.length > (schema.maxItems ?? Infinity))
      throw new ApiError(400, `${path} has an invalid item count.`);
    value.forEach((entry, index) => validate(entry, schema.items, `${path}[${index}]`));
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (schema.minLength || 0) || value.length > (schema.maxLength ?? Infinity)
      || schema.pattern && !new RegExp(schema.pattern).test(value)) throw new ApiError(400, `${path} is invalid.`);
  } else if (schema.type === "boolean" && typeof value !== "boolean"
    || ["number", "integer"].includes(schema.type) && (typeof value !== "number" || !Number.isFinite(value)
      || schema.type === "integer" && !Number.isInteger(value) || value < (schema.minimum ?? -Infinity)))
    throw new ApiError(400, `${path} is invalid.`);
  if (schema.const !== undefined && value !== schema.const || schema.enum && !schema.enum.includes(value))
    throw new ApiError(400, `${path} is not an allowed value.`);
}
async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw new ApiError(415, "Use application/json.");
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += Buffer.byteLength(chunk);
    if (length > 5 * 1024 * 1024) throw new ApiError(413, "Automation request exceeds 5 MiB.");
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ApiError(400, "Invalid JSON request.", -32700); }
}
function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

export function automationTools() {
  return operations.map(operation => ({
    name: `studio_${operation.name.replaceAll("-", "_")}`, description: operation.description,
    inputSchema: operation.schema,
    annotations: { readOnlyHint: !operation.effect && operation.name !== "plan-publish",
      destructiveHint: !!operation.destructive, openWorldHint: !operation.local }
  }));
}

export function createAutomationApi({ identity, geoportal, cloudSources, publicOrigin, publicAppUrl, mcpClientFile, mcpStore }) {
  const mcpOAuth = createMcpOAuth({ identity, publicOrigin, publicAppUrl,
    ...(mcpClientFile ? { clientFile: mcpClientFile } : {}), ...(mcpStore ? { store: mcpStore } : {}) });
  const publisherSessions = new Map();
  async function publisherSession(req, targetId) {
    const key = `${targetId}:${req.studioAccount.key}`;
    const cached = publisherSessions.get(key);
    if (cached?.expires > Date.now()) return cached;
    const bootstrap = Readable.from([Buffer.from("{}")]);
    bootstrap.method = "POST";
    bootstrap.headers = { ...req.headers, origin: publicOrigin, "content-type": "application/json" };
    bootstrap.socket = req.socket;
    bootstrap.studioAccount = req.studioAccount;
    bootstrap.studioBearerPrincipal = req.studioBearerPrincipal;
    let status = 200, body, setCookie;
    const response = {
      destroyed: false,
      setHeader(name, value) { if (name.toLowerCase() === "set-cookie") setCookie = value; },
      writeHead(code) { status = code; },
      end(value) { body = value ? JSON.parse(String(value)) : null; }
    };
    await geoportal.handle(bootstrap, response, new URL(`/api/geoportal/${targetId}/studio-session`, publicOrigin));
    if (status >= 400 || body?.signedIn !== true || typeof body.csrf !== "string")
      throw new ApiError(status >= 400 ? status : 401, body?.error || "Sign in to the selected Geoportal using this ArcGIS account.");
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    const pair = typeof cookieHeader === "string" ? cookieHeader.split(";")[0] : "";
    if (!pair.includes("=")) throw new ApiError(502, "Geoportal did not create an authenticated API session.");
    const maxAge = Number(/(?:^|;\s*)Max-Age=(\d+)/i.exec(cookieHeader)?.[1] || 0);
    const session = { cookie: pair, csrf: body.csrf, expires: Date.now() + maxAge * 1000 };
    publisherSessions.set(key, session);
    return session;
  }
  async function execute(req, name, args) {
    const operation = operations.find(entry => entry.name === name);
    if (!operation) throw new ApiError(404, "Unknown automation operation.");
    validate(args, operation.schema);
    if (Object.hasOwn(cloudRoutes, name) && args.input.kind === "server" && !args.targetId)
      throw new ApiError(400, "NAS operations require an approved Geoportal targetId.");
    if (["extract-source", "extract-products"].includes(name) && args.input.consent !== true)
      throw new ApiError(400, "Explicit extraction consent is required.");
    if (operation.local) {
      let drafts;
      try { drafts = importItems({ type: "FeatureCollection", features: args.items }, "Automation request"); }
      catch (error) { throw new ApiError(400, error.message); }
      const review = drafts.map(draft => ({ id: draft.id, errors: issues(draft, args.collectionId, drafts),
        metadataGaps: metadataGaps(draft.original.properties) }));
      if (name === "review") return { status: 200, value: { collectionId: args.collectionId,
        ready: review.every(item => !item.errors.length), items: review } };
      if (review.some(item => item.errors.length)) throw new ApiError(422, "Resolve the review errors before export.");
      const files = exportStaticCatalog(drafts, args.collectionId);
      const iso = Object.fromEntries(exportBatch(drafts, args.collectionId).features.map((item, index) => {
        const stem = String(index + 1).padStart(6, "0");
        const file = files[`items/${stem}.json`];
        file.links.push({ rel: "describedby", href: `./${stem}.xml`, type: "application/xml", title: "ISO 19139 metadata" });
        return [`items/${stem}.xml`, isoMetadata(item)];
      }));
      return { status: 200, value: { files, iso, review } };
    }
    const cloud = operation.sourceRoute || (["azure", "s3"].includes(args.input?.kind) && cloudRoutes[name]);
    if (cloud && !cloudSources) throw new ApiError(503, "Cloud source operations are not configured.");
    const targetSession = req.studioBearerPrincipal && operation.target && !cloud && args.targetId
      ? await publisherSession(req, args.targetId) : null;
    const url = new URL(cloud ? `/api/sources/${cloud}`
      : `/api/geoportal/${operation.target ? `${args.targetId}/` : ""}${operation.route}`, publicOrigin);
    for (const key of ["id", "offset"]) if (args[key] !== undefined) url.searchParams.set(key, String(args[key]));
    const input = { ...args.input };
    if (!operation.sourceRoute) delete input.consent;
    const forwarded = Readable.from(operation.method === "GET" ? [] : [Buffer.from(JSON.stringify(input))]);
    forwarded.method = operation.method || "POST";
    forwarded.headers = { ...req.headers, "content-type": "application/json" };
    if (req.studioBearerPrincipal) forwarded.headers.origin = publicOrigin;
    if (cloud) forwarded.headers["x-studio-csrf"] = req.headers["x-studio-session-csrf"];
    if (targetSession) {
      forwarded.headers.cookie = targetSession.cookie;
      forwarded.headers["x-studio-csrf"] = targetSession.csrf;
    }
    forwarded.socket = req.socket;
    forwarded.studioAccount = req.studioAccount;
    forwarded.studioBearerPrincipal = req.studioBearerPrincipal;
    let status = 200, result;
    const response = {
      destroyed: false,
      setHeader() {},
      writeHead(code) { status = code; },
      end(data) { result = JSON.parse(String(data)); }
    };
    // Dispatch through the existing destination backend, preserving its session, CSRF,
    // scoped receipts, collision checks, write intent and reconciliation.
    if (cloud) await cloudSources(forwarded, response, url);
    else await geoportal.handle(forwarded, response, url);
    if (!result) throw new ApiError(502, "Publishing backend returned no response.");
    if (status >= 400) throw new ApiError(status, result.error || "Publishing operation failed.");
    if (name === "publisher-session" && result.csrf) {
      const { csrf, ...safe } = result;
      result = safe;
    }
    return { status, value: result };
  }

  const handle = async function handle(req, res, url) {
    const mcp = url.pathname === "/api/mcp";
    let request;
    try {
      const schemaRead = req.method === "GET" && !mcp && url.pathname === `${base}schema`;
      const openApiRead = req.method === "GET" && !mcp && url.pathname === `${base}openapi.json`;
      if (await mcpOAuth.handle(req, res, url)) return;
      if (schemaRead || openApiRead) {
        if (req.headers.origin !== undefined && req.headers.origin !== publicOrigin)
          throw new ApiError(403, "Automation schema requests must use the exact Studio origin.");
        if (openApiRead) { json(res, 200, openApiDocument(publicOrigin)); return; }
        json(res, 200, { version: 1, authentication: "ArcGIS Enterprise OAuth bearer token or MCP OAuth 2.1",
          operations: operations.map(entry => ({ name: entry.name, method: "POST", path: base + entry.name,
            description: entry.description, inputSchema: entry.schema })) });
        return;
      }
      if (mcp && req.headers.origin !== undefined && req.headers.origin !== publicOrigin)
        throw new ApiError(403, "MCP requests must use the exact Studio origin.");
      if (req.headers.authorization !== undefined) {
        const match = /^Bearer ([A-Za-z0-9._~+/-]{8,16384}=*)$/i.exec(req.headers.authorization);
        if (!match) throw new ApiError(401, "Use a valid ArcGIS OAuth bearer token.");
        const credential = await mcpOAuth.authenticate(match[1]) || await identity.authenticateArcGISBearer(match[1]);
        req.studioBearerPrincipal = { ...credential,
          expires: credential.expires || credential.authorization?.expires };
      }
      const session = await identity.authorize(req);
      if (!req.studioBearerPrincipal && req.headers.origin !== publicOrigin)
        throw new ApiError(403, "Automation requests must use the exact Studio origin.");
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        throw new ApiError(405, "This endpoint uses POST; standalone SSE streams are not supported.");
      }
      if (!req.studioBearerPrincipal && req.headers["x-studio-session-csrf"] !== session.csrf)
        throw new ApiError(403, "A current Studio session CSRF token is required.");
      request = await readJson(req);
      if (!mcp) {
        const outcome = await execute(req, url.pathname.slice(base.length), request);
        json(res, outcome.status, outcome.value);
        return;
      }
      const accept = req.headers.accept || "";
      if (!accept.includes("application/json") || !accept.includes("text/event-stream"))
        throw new ApiError(406, "MCP clients must accept application/json and text/event-stream.");
      if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
        || request.id !== undefined && typeof request.id !== "string" && (typeof request.id !== "number" || !Number.isFinite(request.id)))
        throw new ApiError(400, "Expected one JSON-RPC 2.0 request or notification.", -32600);
      const meta = request.params?._meta;
      const requestedVersion = meta?.["io.modelcontextprotocol/protocolVersion"];
      const headerVersion = req.headers["mcp-protocol-version"];
      const modern = requestedVersion === currentProtocolVersion;
      if (headerVersion === currentProtocolVersion && !modern)
        throw new ApiError(400, "MCP protocol-version header does not match request metadata.", -32020);
      if (headerVersion && ![currentProtocolVersion, legacyProtocolVersion].includes(headerVersion)) {
        const error = new ApiError(400, "Unsupported MCP protocol version.", -32022);
        error.data = { supported: [currentProtocolVersion, legacyProtocolVersion], requested: headerVersion };
        throw error;
      }
      if (modern) {
        if (req.headers["mcp-protocol-version"] !== requestedVersion
          || req.headers["mcp-method"] !== request.method
          || request.method === "tools/call" && req.headers["mcp-name"] !== request.params?.name)
          throw new ApiError(400, "MCP request metadata headers do not match the JSON-RPC request.", -32020);
        if (!isObject(meta["io.modelcontextprotocol/clientCapabilities"]))
          throw new ApiError(400, "MCP clientCapabilities metadata is required.", -32602);
      } else if (requestedVersion !== undefined && requestedVersion !== legacyProtocolVersion) {
        const error = new ApiError(400, "Unsupported MCP protocol version.", -32022);
        error.data = { supported: [currentProtocolVersion, legacyProtocolVersion], requested: requestedVersion };
        throw error;
      }
      if (request.id === undefined) {
        if (!modern && request.method !== "notifications/initialized") throw new ApiError(400, "Unsupported MCP notification.");
        res.writeHead(202); res.end(); return;
      }
      let result;
      if (modern && request.method === "server/discover") {
        result = { supportedVersions: [currentProtocolVersion], capabilities: { tools: {} },
          instructions: "ArcGIS Enterprise identity scopes each request. Present publication plans for human approval. No catalog deletion tools.",
          ttlMs: 3600000, cacheScope: "public" };
      } else if (modern && request.method === "initialize") {
        throw new ApiError(404, "Method not found.", -32601);
      } else if (!modern && request.method === "initialize") {
        if (!isObject(request.params) || typeof request.params.protocolVersion !== "string"
          || !isObject(request.params.capabilities) || !isObject(request.params.clientInfo))
          throw new ApiError(400, "MCP initialization parameters are required.");
        result = { protocolVersion: legacyProtocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "stac-ingestion-studio", version: "0.1.0" },
          instructions: "Uses ArcGIS Enterprise user identity. Present publishing plans for human approval. No catalog deletion tools." };
      } else {
        if (!modern && req.headers["mcp-protocol-version"] !== legacyProtocolVersion)
          throw new ApiError(400, `Use MCP-Protocol-Version: ${legacyProtocolVersion}.`);
        if (request.method === "ping") result = {};
        else if (request.method === "tools/list") result = { tools: automationTools() };
        else if (request.method === "tools/call") {
          if (!isObject(request.params) || typeof request.params.name !== "string") throw new ApiError(400, "A tool name is required.");
          const tool = automationTools().find(entry => entry.name === request.params.name);
          if (!tool) { json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Unknown tool." } }); return; }
          try {
            const outcome = await execute(req, tool.name.slice(7).replaceAll("_", "-"),
              request.params.arguments === undefined ? {} : request.params.arguments);
            if (tool.name === "studio_publisher_session") {
              const { csrf, ...status } = outcome.value;
              outcome.value = status;
            }
            result = { content: [{ type: "text", text: JSON.stringify(outcome.value) }], structuredContent: outcome.value };
          } catch (error) {
            if (!(error instanceof ApiError)) throw error;
            result = { isError: true, content: [{ type: "text", text: error.message }],
              structuredContent: { error: error.message, status: error.status } };
          }
        } else {
          json(res, 200, { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found." } }); return;
        }
      }
      json(res, 200, { jsonrpc: "2.0", id: request.id,
        result: modern ? { ...result, resultType: "complete",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "stac-ingestion-studio", version: "0.1.0" } } } : result });
    } catch (error) {
      if (!error.status) console.error("Studio automation failed; request and credentials were not logged.");
      const status = error.status || 500;
      const message = error.status ? error.message : "Automation could not complete. Inspect existing receipts before retrying writes.";
      if (status === 401 && (mcp || url.pathname.startsWith(base)))
        res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${mcpOAuth.resourceMetadataUrl}", scope="studio:automation"`);
      json(res, status, mcp ? { jsonrpc: "2.0", id: typeof request?.id === "string" || typeof request?.id === "number" ? request.id : null,
        error: { code: error.rpcCode || (status === 400 ? -32602 : -32000), message, ...(error.data ? { data: error.data } : {}) } } : { error: message });
    }
  };
  handle.close = () => publisherSessions.clear();
  return handle;
}

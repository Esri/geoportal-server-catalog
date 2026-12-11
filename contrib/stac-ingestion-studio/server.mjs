import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createBlobBackend, loadBlobConfig } from "./server/blob.mjs";
import { createGeoportalBackend, loadGeoportalConfig } from "./server/geoportal.mjs";
import { createSources, loadSourceConfig } from "./server/sources.mjs";
import { createStaticHandler } from "./server/static.mjs";
import { createWorkspaceDrafts } from "./server/workspace-drafts.mjs";
import { createThumbnails } from "./server/thumbnails.mjs";
import { AutomationError, createAutomation, loadAutomationConfig } from "./server/automation.mjs";
import { createSyncDiscovery } from "./server/sync-sources.mjs";
import { createStudioIdentity, identityFile, initializeIdentitySetup, migrateIdentityConfiguration } from "./server/studio-identity.mjs";
import { createSourceSetup } from "./server/source-setup.mjs";
import { createCloudSources } from "./server/cloud-sources.mjs";
import { crawlStaticStac, checkCrawlUrl } from "./server/static-stac-source.mjs";
import { createSdmaSource } from "./server/sdma-source.mjs";
import { createStorageKeys } from "./server/storage-keys.mjs";
import { createSourceRegistry, vaultRegistryStore } from "./server/source-registry.mjs";
import { createImageryLinks } from "./server/imagery-links.mjs";
import { createGeoportalAssets, loadAssetBridge } from "./server/geoportal-assets.mjs";
import { createAutomationApi } from "./server/automation-api.mjs";
import { openConfiguredVault } from "./server/vault.mjs";
import { migrateLegacyStorage } from "./server/vault-migrate.mjs";
import { vaultDocument, vaultSecret } from "./server/document-store.mjs";
import { vaultReceipts } from "./server/receipt-store.mjs";
import { createJobs } from "./server/jobs.mjs";
import { createJobsApi } from "./server/jobs-api.mjs";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.STUDIO_DIST || "dist");
// With STUDIO_H2_DIRECTORY set, every saved connection, key, receipt and draft lives in the encrypted H2 vault, and
// anything an earlier release left in plaintext files is moved in once. Without it Studio keeps its private-file mode.
const vault = await openConfiguredVault({ publicDirectory: root, log: message => console.log(message) });
if (vault) {
  await migrateLegacyStorage({ vault, log: message => console.log(message) });
  await migrateIdentityConfiguration(identityFile(), vault);
  const { keySource, keySeparated } = vault.status();
  console.log(`Encrypted storage: on (key from ${keySource}${keySeparated ? "" : "; stored beside the data, so move it before relying on it"}).`);
} else
  console.log("Encrypted storage: off. Set STUDIO_H2_DIRECTORY and STUDIO_H2_JAR to keep connections, keys and drafts in an encrypted H2 database.");
const blob = createBlobBackend(await loadBlobConfig());
const geoportalConfig = await loadGeoportalConfig(process.env, { vault });
const identitySetup = await initializeIdentitySetup(identityFile(), { publicDirectory: root, vault });
if (!identitySetup.configured)
  console.log(`Initial configuration: retrieve the setup code privately from ${identitySetup.codeFile}; it expires at ${identitySetup.expiresAt}.`);
const studioIdentity = createStudioIdentity({ file: identityFile(),
  publicOrigin: process.env.STUDIO_PUBLIC_ORIGIN || geoportalConfig?.publicOrigin,
  publicAppUrl: process.env.STUDIO_PUBLIC_APP_URL }, { vault });
const sourceConfig = await loadSourceConfig();
if (sourceConfig && (!geoportalConfig || sourceConfig.roots.some(root => !geoportalConfig.targets.some(target => target.id === root.targetId))))
  throw new Error("Source access requires matching configured Geoportal destinations.");
const thumbnails = geoportalConfig ? createThumbnails(geoportalConfig.publicOrigin) : null;
const sources = createSources(sourceConfig, { thumbnails,
  keys: sourceConfig ? await createStorageKeys(undefined, vault ? { vault, namespace: "storage_keys" } : {}) : null });
const sourceSetup = await createSourceSetup(sourceConfig, {
  sources, identity: studioIdentity, targets: () => geoportalConfig?.targets || [],
  file: resolve(process.env.STUDIO_SOURCE_CONNECTIONS || ".studio-source-connections.json"), publicDirectory: root,
  ...(vault ? { store: vaultDocument(vault, "source_connections") } : {})
});
const services = { sources, thumbnails, studioIdentity };
// Harvests and publishes report here so they keep running, and stay visible in the Log, when the page is closed.
const jobs = await createJobs({ vault, log: message => console.log(message) });
const cloudSources = createCloudSources({ identity: studioIdentity, sources, jobs,
  registry: createSourceRegistry(undefined, vault ? { store: vaultRegistryStore(vault) } : {}),
  staticStac: { crawl: (url, options) => crawlStaticStac(url, {}, options), check: checkCrawlUrl },
  sdma: createSdmaSource(process.env.STUDIO_SDMA_SOURCES),
  targets: () => geoportalConfig?.targets || [], defaultTarget: () => geoportalConfig?.defaultTarget || "" });
const jobsApi = createJobsApi({ identity: studioIdentity, jobs });
const geoportal = createGeoportalBackend(geoportalConfig, { ...services, jobs, ...(vault ? { receipts: vaultReceipts(vault) } : {}) });
const automationApi = createAutomationApi({ identity: studioIdentity, geoportal, cloudSources,
  publicOrigin: process.env.STUDIO_PUBLIC_ORIGIN || geoportalConfig?.publicOrigin,
  publicAppUrl: process.env.STUDIO_PUBLIC_APP_URL,
  mcpClientFile: resolve(process.env.STUDIO_MCP_CLIENTS || ".studio-mcp-clients.json"),
  ...(vault ? { mcpStore: vaultDocument(vault, "mcp_clients") } : {}) });
const assetBridge = createGeoportalAssets(await loadAssetBridge(geoportalConfig?.targets || []));
const imageryLinks = geoportalConfig ? await createImageryLinks({ origin: geoportalConfig.publicOrigin, sources,
  identity: studioIdentity, bridge: assetBridge, targetOrigin: id => geoportal.targetOrigin(id),
  ...(vault ? { secret: await vaultSecret(vault, "imagery_links", "signing_key") } : {}) }) : null;
services.imageryLinks = imageryLinks;
const automation = await createAutomation(await loadAutomationConfig(geoportalConfig?.targets || []), {
  discover: createSyncDiscovery(sources),
  identity: (workflow, auth) => geoportal.automaticIdentity(workflow, auth),
  publish: (workflow, item, id, auth) => geoportal.automaticPublish(workflow, item, id, auth),
  reconcile: (workflow, id, auth) => geoportal.automaticReconcile(workflow, id, auth),
  ...(geoportalConfig && sourceConfig ? {
    secrets: await createStorageKeys(resolve(process.env.STUDIO_AUTOMATION_CREDENTIALS || ".studio-automation-credentials.json"),
      vault ? { vault, namespace: "automation_credentials" } : {}),
    credential: (workflow, stored) => geoportal.automaticCredential(workflow, stored),
    validateSource: async workflow => {
      try {
        const listed = await sources.list({ kind: workflow.source.kind, location: workflow.source.location },
          workflow.sourceUser, workflow.targetId, { runtimeIdentity: true });
        if (!listed.files.length) throw new AutomationError("No supported imagery was found at that location yet. Add files first so Studio can verify access.", 422);
      } catch (error) {
        if (error instanceof AutomationError) throw error;
        throw new AutomationError(error.status ? error.message : "Studio could not read that storage location with your saved key.", error.status || 502);
      }
    } } : {})
});
services.automation = automation;
automation?.start();
const workspaceDrafts = createWorkspaceDrafts({ identity: studioIdentity, vault });
const serveStatic = createStaticHandler(root, geoportal.assetOrigins);
const server = createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' https://login.microsoftonline.com https://*.blob.core.windows.net; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
  res.setHeader("Cache-Control", "no-cache");
  let path;
  let url;
  try { url = new URL(req.url, "http://localhost"); path = decodeURIComponent(url.pathname); }
  catch { res.writeHead(400); res.end("Invalid path"); return; }
  if (thumbnails && await thumbnails.handle(req, res, path)) return;
  if (assetBridge && await assetBridge.handle(req, res, path)) return;
  if (imageryLinks && await imageryLinks.handle(req, res, path)) return;
  if (path.startsWith("/api/studio/")) { await studioIdentity.handle(req, res, url); return; }
  if (path === "/docs/automation-api.md" && req.method === "GET") {
    try {
      const text = await readFile(resolve(moduleDir, "docs/AUTOMATION-API.md"), "utf8");
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      res.end(text);
    } catch { res.writeHead(404); res.end(); }
    return;
  }
  if (path === "/api/mcp" || path.startsWith("/api/mcp/") || path.startsWith("/api/automation/v1/")
    || path === "/.well-known/oauth-protected-resource"
    || path === "/.well-known/oauth-protected-resource/api/mcp"
    || path === "/.well-known/oauth-authorization-server") {
    await automationApi(req, res, url); return;
  }
  if (path === "/api/workspace/draft") { await workspaceDrafts(req, res, url); return; }
  const providerReturn = /^\/api\/geoportal\/(?:oauth-callback|[a-z][a-z0-9-]{0,39}\/(?:oauth-callback|oauth-return))$/.test(path);
  if (path.startsWith("/api/") && !providerReturn) {
    try { await studioIdentity.authorize(req); }
    catch (error) {
      if (error.status === 401) res.setHeader("X-Studio-Sign-In", "required");
      res.writeHead(error.status || 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: error.status ? error.message : "Studio identity configuration is unavailable." })); return;
    }
  }
  if (path.startsWith("/api/geoportal/")) { await geoportal.handle(req, res, url); return; }
  if (path.startsWith("/api/source-setup/")) { await sourceSetup.handle(req, res, url); return; }
  if (path.startsWith("/api/sources/")) { await cloudSources(req, res, url); return; }
  if (path.startsWith("/api/jobs/")) { await jobsApi(req, res, url); return; }
  if (path.startsWith("/api/blob/")) {
    if (!["GET", "HEAD"].includes(req.method)) { res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return; }
    await blob.handle(req, res, url); return;
  }
  await serveStatic(req, res, path);
});
const host = process.env.STUDIO_HOST || "127.0.0.1";
server.listen(Number(process.env.PORT || 5182), host, () => console.log(`STAC Ingestion Studio: http://${host}:${server.address().port}`));
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(async error => {
    if (error) {
      console.error("HTTP server shutdown failed:", error.name);
      process.exitCode = 1;
    }
    try { await automation?.close(); }
    catch (closeError) {
      console.error("Automatic worker shutdown failed:", closeError.name);
      process.exitCode = 1;
    }
    automationApi.close();
    try { await jobs.close(); }
    catch (closeError) {
      console.error("Background job shutdown failed:", closeError.name);
      process.exitCode = 1;
    }
    try { await vault?.close(); }
    catch (closeError) {
      console.error("Encrypted storage shutdown failed:", closeError.name);
      process.exitCode = 1;
    }
  });
}
// Windows never delivers SIGTERM: Ctrl+Break arrives as SIGBREAK and closing the console as SIGHUP (killed ~10 s later).
for (const signal of process.platform === "win32" ? ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"] : ["SIGTERM", "SIGINT"])
  process.once(signal, () => { void shutdown(); });

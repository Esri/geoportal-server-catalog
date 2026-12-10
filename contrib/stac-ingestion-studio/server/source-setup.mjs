import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isObject } from "../src/domain.ts";
import { folderRelative } from "./source-paths.mjs";
import { createSourceWorker } from "./source-worker.mjs";
import { SourceError } from "./sources.mjs";

const fail = message => { throw new SourceError(400, message); };
function users(value) {
  if (!Array.isArray(value) || !value.length || value.length > 100
    || value.some(user => typeof user !== "string" || !/^[^\s:<>]{1,200}$/.test(user))
    || new Set(value).size !== value.length) fail("Enter 1-100 distinct, exact Geoportal usernames, separated by commas.");
  return value;
}
async function privateFile(file, publicDirectory) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(file));
  if (folderRelative(await realpath(publicDirectory), parent) !== null)
    throw new Error("Source access settings must be stored outside the public directory.");
  try { if (!(await lstat(file)).isFile()) throw new Error("Source access settings must be a regular file, not a symlink."); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
async function body(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new SourceError(415, "Send application/json.");
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 32768) throw new SourceError(413, "Storage setup requests are limited to 32 KiB.");
    chunks.push(chunk);
  }
  try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (isObject(value)) return value; }
  catch { /* Return a bounded validation error instead of parser details. */ }
  fail("Invalid storage setup JSON.");
}
export async function createSourceSetup(config, { sources, identity, targets, file = resolve(".studio-source-connections.json"),
  publicDirectory = resolve("dist"), checkWorker = config ? () => createSourceWorker(config.image).check() : null }) {
  let grants = [], saving = false, checking = false;
  const folders = config?.folders || [];
  function folderFor(id) {
    const folder = folders.find(folder => folder.id === id);
    if (!folder) fail("Choose a deployment-approved folder. Browser input cannot grant host filesystem access.");
    return folder;
  }
  function targetFor(id) {
    const target = targets().find(target => target.id === id);
    if (!target) fail("Choose a configured Geoportal destination.");
    return target;
  }
  function rootFor(grant) {
    const folder = folderFor(grant.folderId), target = targetFor(grant.targetId);
    if (grant.folder?.id !== folder.id || grant.folder.location !== folder.location
      || grant.folder.assetBase !== folder.assetBase || grant.target !== target.target)
      fail("Saved storage approval no longer matches the deployment folder or destination. Review the private source settings before restarting.");
    users(grant.users);
    return { kind: "server", label: folder.label, location: folder.location, assetBase: folder.assetBase, targetId: target.id, users: grant.users };
  }
  function rootsFor(next) {
    const roots = [...(config?.roots || []), ...next.map(rootFor)];
    if (roots.length > 20) fail("This deployment supports up to 20 source access rules.");
    return roots;
  }
  await privateFile(file, publicDirectory);
  try {
    const stored = JSON.parse(await readFile(file, "utf8"));
    if (!isObject(stored) || stored.version !== 1 || !Array.isArray(stored.grants)
      || stored.grants.length > 20 || stored.grants.some(grant => !isObject(grant))
      || new Set(stored.grants.map(grant => `${grant.folderId}:${grant.targetId}`)).size !== stored.grants.length)
      throw new Error("Invalid saved source access settings.");
    grants = stored.grants;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  await sources.configureRoots(rootsFor(grants));
  async function check(folderId) {
    if (checking || sources.busy) throw new SourceError(409, "Wait for the active worker check or extraction to finish.");
    if (!config) throw new SourceError(503, "Deployment setup required: configure STUDIO_SOURCES_CONFIG and install the Linux extraction worker image.");
    const folder = folderFor(folderId);
    checking = true;
    try {
      try {
        if (await realpath(folder.location) !== folder.location || !(await lstat(folder.location)).isDirectory())
          throw new Error("Not a canonical directory.");
        const handle = await opendir(folder.location);
        await handle.close();
      } catch {
        throw new SourceError(503, "Studio cannot open this approved folder. Check its runtime path, read permissions and Docker/NAS mount; a phone path or an unmounted host path is not accessible.");
      }
      try { await checkWorker(); }
      catch { throw new SourceError(503, "The Linux extraction worker is unavailable or its cleanup could not be confirmed. Install the configured image on the runtime's Docker engine and check Docker access. Studio does not install or start Docker automatically."); }
      return { ready: true, message: "Folder opened and worker probe completed. No imagery was scanned or published; image bytes, all formats and hosted asset access still need verification." };
    } finally { checking = false; }
  }
  async function change(input, remove) {
    if (!config) throw new SourceError(503, "The deployment has not enabled storage setup.");
    if (input.confirm !== true) fail("Confirm this source access change.");
    if (saving) throw new SourceError(409, "Another source access change is in progress.");
    const folder = folderFor(input.folderId), target = targetFor(input.targetId);
    if ((config.roots || []).some(root => root.kind === "server" && root.location === folder.location && root.targetId === target.id))
      fail("This folder/destination rule is deployment-managed. Change it in the deployment configuration, not in Studio.");
    const existing = grants.find(grant => grant.folderId === folder.id && grant.targetId === target.id);
    if (remove && !existing) fail("There is no saved access rule for this folder and destination.");
    const next = grants.filter(grant => grant !== existing);
    if (!remove) next.push({ folderId: folder.id, targetId: target.id, folder, target: target.target, users: users(input.users) });
    const roots = rootsFor(next);
    saving = true;
    try {
      if (!remove) await check(folder.id);
      await sources.configureRoots(roots, async () => {
        await privateFile(file, publicDirectory);
        const temp = `${file}.${randomUUID()}.tmp`;
        try {
          const handle = await open(temp, "wx", 0o600);
          try { await handle.writeFile(JSON.stringify({ version: 1, grants: next }, null, 2) + "\n"); await handle.sync(); }
          finally { await handle.close(); }
          await rename(temp, file);
        } finally { await rm(temp, { force: true }); }
      });
      grants = next;
      return { saved: true, message: remove ? "Access rule removed. Original imagery and catalog records were not changed."
        : "Source access saved. Sign in to the selected Geoportal, then load or refresh the source. No imagery was published." };
    } finally { saving = false; }
  }
  return {
    async handle(req, res, url) {
      try {
        await identity.authorize(req, true);
        if (req.method !== "POST") throw new SourceError(405, "Use POST for administrator storage setup.");
        const input = await body(req), action = url.pathname.slice("/api/source-setup/".length);
        let result;
        if (action === "status") result = {
          enabled: !!config, platform: process.platform, folders,
          grants: grants.map(({ folderId, targetId, users }) => ({ folderId, targetId, users })),
          message: config ? folders.length ? "Select an approved folder and destination, then authorize exact Geoportal usernames."
            : "No folders approved by this deployment. Add folders to STUDIO_SOURCES_CONFIG; Docker paths must exist inside the Studio container."
            : "Deployment setup required: install the Linux worker image and set STUDIO_SOURCES_CONFIG. Approve folders and their existing HTTPS asset mappings there, then restart Studio."
        };
        else if (action === "check") result = await check(input.folderId);
        else if (action === "save" || action === "remove") result = await change(input, action === "remove");
        else throw new SourceError(404, "Unknown storage setup operation.");
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(result));
      } catch (error) {
        if (!error.status) console.error("Source setup failed:", error.code || error.name);
        res.writeHead(error.status || 500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: error.status ? error.message : "Storage settings could not be read or saved. No automatic retry was made." }));
      }
    }
  };
}

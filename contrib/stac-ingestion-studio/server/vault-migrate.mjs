import { execFile } from "node:child_process";
import { open, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseWorkspace } from "../src/workspace.ts";
import { fileDocument } from "./document-store.mjs";
import { fileReceipts } from "./receipt-store.mjs";
import { fileStore } from "./source-registry.mjs";
import { legacyKeyFile, readLegacyStorageKeys } from "./storage-keys.mjs";

const helper = fileURLToPath(new URL("../scripts/WorkspaceDraft.java", import.meta.url));
const scopePattern = /^[a-f0-9]{64}$/;
const markerSpace = "migration", markerKey = "legacy_import";
const batchRows = 200, batchBytes = 8 * 1024 * 1024;

// Where earlier releases kept their data. Relative names resolve against `base`, as they did against the working directory.
function locations(env, base) {
  const at = (name, fallback) => resolve(base, env[name] || fallback);
  const destinations = at("STUDIO_GEOPORTAL_DESTINATIONS", ".studio-geoportal-destinations.json");
  return {
    destinations, authentication: destinations + ".authentication.json", requests: destinations + ".requests.json",
    storageKeys: at("STUDIO_STORAGE_KEYS", ".studio-storage-keys.json"),
    automation: at("STUDIO_AUTOMATION_CREDENTIALS", ".studio-automation-credentials.json"),
    imageryKey: at("STUDIO_IMAGERY_LINKS_KEY", ".studio-imagery-links.key"),
    mcpClients: at("STUDIO_MCP_CLIENTS", ".studio-mcp-clients.json"),
    sourceConnections: at("STUDIO_SOURCE_CONNECTIONS", ".studio-source-connections.json"),
    receipts: resolve(base, ".studio-publish"), registry: resolve(base, ".studio-registered-sources"),
    h2: env.STUDIO_H2_DIRECTORY ? resolve(base, env.STUDIO_H2_DIRECTORY) : undefined
  };
}

async function names(directory) {
  try { return await readdir(directory); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// Overwrites a file with zeros, then unlinks it. Journaling, copy-on-write and overlay filesystems can keep earlier
// blocks, so this narrows the exposure of the old plaintext rather than guaranteeing erasure.
export async function shred(file) {
  try {
    const handle = await open(file, "r+");
    try {
      const { size } = await handle.stat();
      const zeros = Buffer.alloc(Math.min(size, 1024 * 1024));
      for (let at = 0; at < size; at += zeros.length) await handle.write(zeros, 0, Math.min(zeros.length, size - at), at);
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) {
    if (error.code === "ENOENT") return false;
  }
  await rm(file, { force: true });
  return true;
}

/**
 * Reads the account drafts that earlier releases kept in a plain H2 file. Only the helper's DUMP mode touches that
 * file, and each draft must still pass the workspace parser before it is carried over.
 */
export async function readLegacyDrafts({ directory, java, jar, run = execFile }) {
  try { await stat(join(directory, "workspace.mv.db")); }
  catch (error) {
    if (error.code === "ENOENT") return { entries: [], unreadable: [] };
    throw error;
  }
  if (!jar) throw new Error("Saved account drafts exist in the old H2 file, but STUDIO_H2_JAR is not set, so they cannot be moved into encrypted storage.");
  const output = await new Promise((done, fail) => run(java, ["-Xmx128m", "-XX:-UsePerfData", `-Djava.io.tmpdir=${directory}`,
    "--class-path", jar, helper, join(directory, "workspace"), "-", "DUMP"],
  { timeout: 60000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    env: { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } },
  (error, stdout) => error
    ? fail(new Error("The old H2 draft file could not be read. Check the JDK (JAVA_HOME), the H2 jar, and that no other process has the file open.", { cause: error }))
    : done(stdout)));
  const entries = [], unreadable = [];
  for (const [index, line] of output.split("\n").filter(Boolean).entries()) {
    const [scope, encoded] = line.split("\t");
    try {
      if (!scopePattern.test(scope)) throw new Error("Invalid draft scope.");
      entries.push({ scope, workspace: parseWorkspace(JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))) });
    } catch { unreadable.push(`row ${index + 1}`); }
  }
  return { entries, unreadable };
}

// Reads everything before anything is written. A store is complete when none of its entries had to be left behind.
async function gather(where, readDrafts) {
  const rows = [], stores = [];
  const add = (ns, key, value) => rows.push({ op: "put", ns, key, value: JSON.parse(JSON.stringify(value)) });
  const store = (files, complete = true) => stores.push({ files, complete });

  for (const [file, ns] of [[where.storageKeys, "storage_keys"], [where.automation, "automation_credentials"]]) {
    const legacy = await readLegacyStorageKeys(file);
    for (const { id, credential, saved } of legacy?.entries ?? []) add(ns, id, { credential, saved });
    store([file, legacyKeyFile(file)], !legacy?.unreadable.length);
  }

  let signing;
  try { signing = await readFile(where.imageryKey); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (signing) {
    if (signing.length !== 32) throw new Error("The legacy imagery link signing key is not 32 bytes, so it cannot be moved.");
    add("imagery_links", "signing_key", signing.toString("base64"));
    store([where.imageryKey]);
  }

  for (const [file, ns, key] of [[where.mcpClients, "mcp_clients", "document"], [where.sourceConnections, "source_connections", "document"],
    [where.destinations, "geoportal", "destinations"], [where.authentication, "geoportal", "authentication"],
    [where.requests, "geoportal", "requests"]]) {
    const value = await fileDocument(file).read();
    if (value === undefined) continue;
    add(ns, key, value);
    store([file]);
  }

  const receipts = [];
  for await (const entry of fileReceipts(where.receipts).scan()) {
    const receipt = entry.id === null ? undefined : await entry.read();
    if (receipt === undefined) continue;
    add("receipts", entry.id, receipt);
    receipts.push(join(where.receipts, `${entry.id}.json`));
  }
  if (receipts.length) store(receipts);

  const registry = fileStore(where.registry), registered = [];
  for (const key of await registry.keys()) {
    add("registered_sources", key, await registry.read(key));
    registered.push(join(where.registry, `${key}.json`));
  }
  if (registered.length) store(registered);

  const drafts = await readDrafts();
  for (const { scope, workspace } of drafts.entries) add("workspace_drafts", scope, workspace);
  if (where.h2) {
    const legacy = (await names(where.h2)).filter(name => name.startsWith("workspace.")).map(name => join(where.h2, name));
    if (legacy.length) store(legacy, !drafts.unreadable.length);
  }
  return { rows, stores };
}

function* batches(rows) {
  let chunk = [], bytes = 0;
  for (const row of rows) {
    const size = JSON.stringify(row.value).length;
    if (chunk.length && (chunk.length >= batchRows || bytes + size > batchBytes)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(row);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

// Only files that exist are listed, so a path that appears later is never mistaken for part of the import.
async function present(files) {
  const found = [];
  for (const file of files) {
    try { await stat(file); found.push(file); }
    catch (error) { if (error.code !== "ENOENT") found.push(file); }
  }
  return found;
}

// Removing the old files can be cut short by a crash or a file that will not go, so the marker lists the ones still to
// remove and every start finishes that list. Nothing else is scanned, and nothing is read.
async function removeLegacyFiles(vault, marker, log) {
  const { pending = [], ...record } = marker, left = [];
  for (const file of pending) {
    try { await shred(file); }
    catch (error) {
      left.push(file);
      log(`Encrypted storage: ${file} could not be removed (${error.code ?? error.message}). Delete it manually.`);
    }
  }
  if (left.length !== pending.length) await vault.put(markerSpace, markerKey, left.length ? { ...record, pending: left } : record);
}

/**
 * One-time move of an earlier release's plaintext stores into the encrypted vault. Everything is read first, written in
 * batches, and read back and compared; only then is the marker written and the old files overwritten and removed. A failure
 * before the marker changes no legacy file, and running the import again simply replaces what was written. After the
 * marker the legacy files are never read again, so a stale copy cannot overwrite newer data; the marker lists the files
 * still to remove, so a stop partway through the removal is finished at the next start.
 */
export async function migrateLegacyStorage({ vault, env = process.env, base = process.cwd(), drafts, log = () => {}, now = Date.now }) {
  const marker = await vault.get(markerSpace, markerKey);
  if (marker) {
    const kept = marker.kept ?? [], pending = marker.pending ?? [];
    if (kept.length) log(`Encrypted storage: ${kept.length} legacy file(s) were kept because some saved entries could not be read. Review them, then delete them: ${kept.join(", ")}`);
    if (pending.length) {
      log(`Encrypted storage: removing ${pending.length} legacy file(s) left over from an earlier start.`);
      await removeLegacyFiles(vault, marker, log);
    }
    return { status: "skipped", imported: marker.imported ?? {}, kept };
  }
  const where = locations(env, base);
  const readDrafts = drafts ?? (() => readLegacyDrafts({ directory: where.h2, java: env.JAVA_HOME ? join(env.JAVA_HOME, "bin", "java") : "java", jar: env.STUDIO_H2_JAR }));
  let plan;
  try {
    plan = await gather(where, readDrafts);
    for (const chunk of batches(plan.rows)) await vault.batch(chunk);
    for (const { ns, key, value } of plan.rows)
      if (!isDeepStrictEqual(await vault.get(ns, key), value)) throw new Error(`Encrypted storage did not read back ${ns} exactly as it was written.`);
  } catch (error) {
    throw new Error(`Studio could not move its saved data into encrypted storage, and no legacy file was changed. ${error.message}`, { cause: error });
  }
  const imported = {};
  for (const { ns } of plan.rows) imported[ns] = (imported[ns] ?? 0) + 1;
  const kept = plan.stores.filter(store => !store.complete).flatMap(store => store.files);
  const pending = await present(plan.stores.filter(store => store.complete).flatMap(store => store.files));
  const record = { at: new Date(now()).toISOString(), imported, kept, ...(pending.length ? { pending } : {}) };
  await vault.put(markerSpace, markerKey, record);
  const count = plan.rows.length;
  log(`Encrypted storage: moved ${count} saved item(s) from the earlier plaintext files${count ? ` (${Object.entries(imported).map(([ns, n]) => `${ns} ${n}`).join(", ")})` : ""}.`);
  if (kept.length) log(`Encrypted storage: kept ${kept.join(", ")} because some saved entries could not be read. Review them, then delete them.`);
  await removeLegacyFiles(vault, record, log);
  return { status: "migrated", imported, kept };
}

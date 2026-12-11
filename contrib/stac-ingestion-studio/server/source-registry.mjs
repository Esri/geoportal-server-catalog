import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { isObject } from "../src/domain.ts";
import { validateSource } from "../src/workspace.ts";
import { SourceError } from "./sources.mjs";

// The same shape Studio accepts for a verified ArcGIS username.
const usernamePattern = /^[^\s:<>]{1,200}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const unreadableError = () => new SourceError(500, "Saved source registrations could not be read. Existing data was not changed.");

function registration(value) {
  if (!isObject(value) || Object.keys(value).some(key => !["id", "name", "kind", "location", "assetBase"].includes(key))
    || !["azure", "s3", "server", "stac"].includes(value.kind) || typeof value.id !== "string" || !value.id || value.id.length > 100
    || typeof value.name !== "string" || typeof value.location !== "string" || typeof value.assetBase !== "string")
    throw new SourceError(400, "Register remote source metadata only, without credentials or inventory.");
  try { validateSource({ ...value, inventory: [] }); }
  catch { throw new SourceError(400, "Invalid remote source registration."); }
  return { id: value.id, name: value.name, kind: value.kind, location: value.location, assetBase: value.assetBase };
}

// Saved entries also carry who registered them and when; clients can send none of it.
function stored(value) {
  if (!isObject(value)) throw new Error("Invalid registry entry.");
  const { owner, addedAt, updatedAt, ...own } = value;
  const entry = registration(own);
  if (owner !== undefined && (typeof owner !== "string" || !usernamePattern.test(owner))
    || [addedAt, updatedAt].some(time => time !== undefined && (typeof time !== "string" || !instantPattern.test(time) || Number.isNaN(Date.parse(time)))))
    throw new Error("Invalid registry entry.");
  return { ...entry, ...(owner === undefined ? {} : { owner }), ...(addedAt === undefined ? {} : { addedAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }) };
}
const publicEntry = ({ id, name, kind, location, assetBase }) => ({ id, name, kind, location, assetBase });

// One saved list per account, keyed by the SHA-256 of the verified account.
export function fileStore(directory) {
  const path = key => resolve(directory, key + ".json");
  return {
    async read(key) {
      try { return JSON.parse(await readFile(path(key), "utf8")); }
      catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
    },
    async write(key, entries) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = path(key) + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
        await rename(temporary, path(key));
      } finally { await rm(temporary, { force: true }); }
    },
    async keys() {
      try { return (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0, -5)); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
    }
  };
}

// The same lists as encrypted vault rows. Only SHA-256 account keys are lists; any other row is ignored.
export function vaultRegistryStore(vault, namespace = "registered_sources") {
  return {
    read: key => vault.get(namespace, key),
    write: (key, entries) => vault.put(namespace, key, entries),
    async keys() { return (await vault.list(namespace)).filter(key => /^[a-f0-9]{64}$/.test(key)); }
  };
}

export function createSourceRegistry(directory = resolve(".studio-registered-sources"), { now = Date.now, store = fileStore(directory) } = {}) {
  let queue = Promise.resolve();
  const accountKey = account => createHash("sha256").update(account).digest("hex");
  async function load(key) {
    let saved;
    try { saved = await store.read(key); } catch { throw unreadableError(); }
    if (saved === undefined) return [];
    if (!Array.isArray(saved) || saved.length > 20) throw unreadableError();
    try { return saved.map(stored); } catch { throw unreadableError(); }
  }
  return {
    // context.username is the verified Studio username; it becomes the owner of what this call registers.
    async operate(account, input, context = {}) {
      if (!account || !isObject(input) || !["list", "upsert", "delete"].includes(input.operation)
        || Object.keys(input).some(key => !["operation", "source", "id"].includes(key)))
        throw new SourceError(400, "Invalid source registration request.");
      const source = input.operation === "upsert" ? registration(input.source) : undefined;
      if (input.operation === "list" && (input.source !== undefined || input.id !== undefined)
        || input.operation === "upsert" && input.id !== undefined
        || input.operation === "delete" && (input.source !== undefined || typeof input.id !== "string" || input.id.length > 100))
        throw new SourceError(400, "Invalid source registration operation.");
      const key = accountKey(account);
      const username = typeof context?.username === "string" && usernamePattern.test(context.username) ? context.username : undefined;
      const run = async () => {
        let entries = await load(key);
        const stamp = new Date(now()).toISOString();
        // Registrations saved before owners were recorded belong to the account that lists them.
        let claimed = false;
        if (username) for (const entry of entries) if (entry.owner === undefined) { entry.owner = username; claimed = true; }
        if (input.operation === "list") {
          if (claimed) await store.write(key, entries).catch(() => {});
          return { sources: entries.map(publicEntry) };
        }
        if (source) {
          const existing = entries.find(entry => entry.kind === source.kind && entry.location === source.location);
          if (existing) {
            if (entries.some(entry => entry !== existing && entry.id === source.id))
              throw new SourceError(409, "This registration ID belongs to another source.");
            existing.name = source.name; existing.assetBase = source.assetBase; existing.updatedAt = stamp;
          } else {
            if (entries.some(entry => entry.id === source.id)) throw new SourceError(409, "This registration ID belongs to another source.");
            if (entries.length >= 20) throw new SourceError(409, "Your account supports up to 20 registered sources.");
            entries.push({ ...source, ...(username ? { owner: username } : {}), addedAt: stamp, updatedAt: stamp });
          }
        } else entries = entries.filter(entry => entry.id !== input.id);
        await store.write(key, entries);
        return { sources: entries.map(publicEntry) };
      };
      const pending = queue.then(run);
      queue = pending.catch(() => {});
      return pending;
    },
    // Administrators' overview: what every account registered and who owns it. Metadata only; account keys never leave here.
    async all(account) {
      if (!account) throw new SourceError(400, "Invalid source registration request.");
      const own = accountKey(account);
      let keys;
      try { keys = await store.keys(); } catch { throw unreadableError(); }
      const sources = [];
      let unreadable = 0;
      for (const key of keys) {
        let entries;
        try { entries = await load(key); } catch { unreadable++; continue; }
        for (const { name, kind, location, owner, addedAt, updatedAt } of entries)
          sources.push({ name, kind, location, owner: owner ?? null, ...(addedAt ? { addedAt } : {}),
            ...(updatedAt ? { updatedAt } : {}), mine: key === own });
      }
      const order = entry => [entry.owner ?? "\uffff", entry.name, entry.location];
      sources.sort((a, b) => order(a).reduce((result, part, index) => result || collator.compare(part, order(b)[index]), 0));
      return { sources, unreadable };
    }
  };
}

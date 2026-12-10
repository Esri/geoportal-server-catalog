import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { isObject } from "../src/domain.ts";
import { validateSource } from "../src/workspace.ts";
import { SourceError } from "./sources.mjs";

function registration(value) {
  if (!isObject(value) || Object.keys(value).some(key => !["id", "name", "kind", "location", "assetBase"].includes(key))
    || !["azure", "s3", "server", "stac"].includes(value.kind) || typeof value.id !== "string" || !value.id || value.id.length > 100
    || typeof value.name !== "string" || typeof value.location !== "string" || typeof value.assetBase !== "string")
    throw new SourceError(400, "Register remote source metadata only, without credentials or inventory.");
  try { validateSource({ ...value, inventory: [] }); }
  catch { throw new SourceError(400, "Invalid remote source registration."); }
  return { id: value.id, name: value.name, kind: value.kind, location: value.location, assetBase: value.assetBase };
}

export function createSourceRegistry(directory = resolve(".studio-registered-sources")) {
  let queue = Promise.resolve();
  return {
    async operate(account, input) {
      if (!account || !isObject(input) || !["list", "upsert", "delete"].includes(input.operation)
        || Object.keys(input).some(key => !["operation", "source", "id"].includes(key)))
        throw new SourceError(400, "Invalid source registration request.");
      const source = input.operation === "upsert" ? registration(input.source) : undefined;
      if (input.operation === "list" && (input.source !== undefined || input.id !== undefined)
        || input.operation === "upsert" && input.id !== undefined
        || input.operation === "delete" && (input.source !== undefined || typeof input.id !== "string" || input.id.length > 100))
        throw new SourceError(400, "Invalid source registration operation.");
      const file = resolve(directory, createHash("sha256").update(account).digest("hex") + ".json");
      const run = async () => {
        let entries = [];
        try {
          const saved = JSON.parse(await readFile(file, "utf8"));
          if (!Array.isArray(saved) || saved.length > 20) throw new Error("Invalid registry.");
          entries = saved.map(registration);
        } catch (error) {
          if (error.code !== "ENOENT") throw new SourceError(500, "Saved source registrations could not be read. Existing data was not changed.");
        }
        if (input.operation === "list") return { sources: entries };
        if (source) {
          const existing = entries.find(entry => entry.kind === source.kind && entry.location === source.location);
          if (existing) {
            if (entries.some(entry => entry !== existing && entry.id === source.id))
              throw new SourceError(409, "This registration ID belongs to another source.");
            existing.name = source.name; existing.assetBase = source.assetBase;
          } else {
            if (entries.some(entry => entry.id === source.id)) throw new SourceError(409, "This registration ID belongs to another source.");
            if (entries.length >= 20) throw new SourceError(409, "Your account supports up to 20 registered sources.");
            entries.push(source);
          }
        } else entries = entries.filter(entry => entry.id !== input.id);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = file + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temporary, JSON.stringify(entries), { flag: "wx", mode: 0o600 });
          await rename(temporary, file);
        } finally { await rm(temporary, { force: true }); }
        return { sources: entries };
      };
      const pending = queue.then(run);
      queue = pending.catch(() => {});
      return pending;
    }
  };
}

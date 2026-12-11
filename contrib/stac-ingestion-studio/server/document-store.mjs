import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { VaultError } from "./vault.mjs";

/**
 * A document is one JSON value that a module reads and replaces whole. Modules receive a document, so the same logic
 * persists to a private file in legacy deployments or to the encrypted vault, and tests can supply either.
 * `read` yields undefined until the first `write`.
 */
export function fileDocument(file, { space = 0, newline = false, sync = false } = {}) {
  return {
    kind: "file",
    async read() {
      let text;
      try { text = await readFile(file, "utf8"); }
      catch (error) { if (error?.code === "ENOENT") return undefined; throw error; }
      return JSON.parse(text);
    },
    async write(value) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(value, null, space || undefined) + (newline ? "\n" : ""));
          if (sync) await handle.sync();
        } finally { await handle.close(); }
        await rename(temporary, file);
      } finally { await rm(temporary, { force: true }); }
    }
  };
}

export function vaultDocument(vault, namespace, key = "document") {
  return {
    kind: "vault",
    read: () => vault.get(namespace, key),
    write: value => vault.put(namespace, key, value)
  };
}

/**
 * Reads every row under a prefix. A row that fails authentication is reported instead of aborting the read, so one
 * damaged record cannot take every account offline; any other failure still propagates.
 */
export async function readRows(vault, namespace, prefix = "") {
  const rows = new Map(), unreadable = [];
  for (const key of await vault.list(namespace, prefix)) {
    try {
      const value = await vault.get(namespace, key);
      if (value !== undefined) rows.set(key, value);
    } catch (error) {
      if (error instanceof VaultError && error.code === "tampered") unreadable.push(key);
      else throw error;
    }
  }
  return { rows, unreadable };
}

// A 32-byte signing secret that is created on first use and then never changes.
export async function vaultSecret(vault, namespace, key) {
  const read = async () => {
    const stored = await vault.get(namespace, key);
    if (stored === undefined) return undefined;
    const secret = typeof stored === "string" ? Buffer.from(stored, "base64") : Buffer.alloc(0);
    if (secret.length !== 32) throw new Error(`The stored ${namespace} secret is invalid.`);
    return secret;
  };
  const existing = await read();
  if (existing) return existing;
  const created = randomBytes(32);
  if (await vault.insert(namespace, key, created.toString("base64"))) return created;
  return read();
}

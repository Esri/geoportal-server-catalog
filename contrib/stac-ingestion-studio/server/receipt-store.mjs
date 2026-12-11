import { readFile, mkdir, opendir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileDocument } from "./document-store.mjs";
import { VaultError } from "./vault.mjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Import receipts are the write-ahead record of what Studio sent to a Geoportal. A store keeps one receipt per import
 * ID: `read` yields undefined when absent, `write` replaces the whole receipt, `writeItem` makes one item's change
 * durable, `create` fails with EEXIST when the ID was used, and `scan` yields every stored entry so the caller can
 * bound its work (`id` is null for a non-receipt). An entry's `head` is the receipt without reading its items, which is
 * all that browsing history needs.
 */
export function fileReceipts(directory, { readReceipt = readFile } = {}) {
  const location = resolve(directory);
  const fileFor = id => resolve(location, `${id}.json`);
  async function read(id) {
    try { return JSON.parse(await readReceipt(fileFor(id), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  }
  return {
    kind: "file",
    read,
    write: job => fileDocument(fileFor(job.id)).write(job),
    // A file receipt is one document, so an item's change rewrites it. The encrypted store keeps items on their own rows.
    writeItem: job => fileDocument(fileFor(job.id)).write(job),
    async create(job) {
      await mkdir(location, { recursive: true, mode: 0o700 });
      await writeFile(fileFor(job.id), JSON.stringify(job), { flag: "wx", mode: 0o600 });
    },
    async *scan() {
      let entries;
      try { entries = await opendir(location); }
      catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      for await (const entry of entries) {
        const id = entry.isFile() && entry.name.endsWith(".json") && uuid.test(entry.name.slice(0, -5)) ? entry.name.slice(0, -5) : null;
        yield { id, read: () => read(id), head: () => read(id) };
      }
    }
  };
}

/**
 * Encrypted receipts keep the receipt's own fields in one row and each item in a row of its own, so recording one
 * item's progress seals a few kilobytes instead of the whole receipt, and a large batch never reaches the size limit
 * of a single sealed value. A receipt that an earlier build saved whole (its `items` inline) still reads, and moves to
 * this layout the next time it is saved in full.
 */
export function vaultReceipts(vault, namespace = "receipts") {
  const itemSpace = `${namespace}_items`;
  const itemKey = (id, index) => `${id}.${String(index).padStart(6, "0")}`;
  const damaged = reason => new VaultError("tampered", `A saved import receipt is incomplete (${reason}).`);
  const rows = job => {
    const { items, ...header } = job;
    if (!Array.isArray(items)) return [{ op: "put", ns: namespace, key: job.id, value: job }];
    return [...items.map((item, index) => ({ op: "put", ns: itemSpace, key: itemKey(job.id, index), value: item })),
      { op: "put", ns: namespace, key: job.id, value: { ...header, itemCount: items.length } }];
  };
  async function read(id) {
    const header = await vault.get(namespace, id);
    // Only a split header carries `itemCount`; anything else was saved whole, either by an earlier build or with no item list.
    if (header === undefined || Array.isArray(header.items) || !("itemCount" in header)) return header;
    if (!Number.isSafeInteger(header.itemCount) || header.itemCount < 0) throw damaged("item count");
    const items = [];
    for await (const [key, value] of vault.entries(itemSpace, `${id}.`)) {
      if (key !== itemKey(id, items.length)) throw damaged("item order");
      items.push(value);
    }
    if (items.length !== header.itemCount) throw damaged("item count");
    const { itemCount, ...job } = header;
    return { ...job, items };
  }
  return {
    kind: "vault",
    read,
    // A whole save is one atomic batch, so a reader never sees a header whose items are half replaced.
    write: job => vault.batch(rows(job)),
    writeItem: (job, index) => vault.put(itemSpace, itemKey(job.id, index), job.items[index]),
    async create(job) {
      const steps = rows(job);
      steps.at(-1).op = "insert";
      // One batch, so a refused ID leaves no item rows behind; the header is the only row that can conflict.
      const outcome = await vault.batch(steps);
      if (outcome?.ok === false) throw Object.assign(new Error("An import receipt with this ID already exists."), { code: "EEXIST" });
    },
    async *scan() {
      for (const id of await vault.list(namespace))
        yield { id: uuid.test(id) ? id : null, read: () => read(id), head: () => vault.get(namespace, id) };
    }
  };
}

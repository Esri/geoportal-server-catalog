import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMemoryEngine, createVault, openConfiguredVault, VaultError } from "../server/vault.mjs";
import { generateVaultKey } from "../server/vault-key.mjs";
import { fileReceipts, vaultReceipts } from "../server/receipt-store.mjs";

// An engine that records every write and read, so a test can see how much one receipt save really stores.
function recorded() {
  const engine = createMemoryEngine(), writes = [], reads = [];
  const note = (ns, key, value) => writes.push({ ns, key, bytes: String(value).length });
  const watching = {
    ...engine,
    async get(ns, key) { reads.push(ns); return engine.get(ns, key); },
    async list(ns, prefix, after, limit) { reads.push(ns); return engine.list(ns, prefix, after, limit); },
    async scan(ns, prefix, after, limit) { reads.push(ns); return engine.scan(ns, prefix, after, limit); },
    async put(ns, key, value) { note(ns, key, value); return engine.put(ns, key, value); },
    async insert(ns, key, value) { note(ns, key, value); return engine.insert(ns, key, value); },
    async batch(steps) {
      for (const step of steps) if (step.op !== "delete") note(step.ns, step.key, step.value);
      return engine.batch(steps);
    }
  };
  return { engine, writes, reads, vault: createVault({ master: randomBytes(32), engine: watching }) };
}
const receipt = (count, extra = {}) => ({ id: randomUUID(), owner: "alice", target: "https://geoportal.example.test", collectionId: "survey",
  state: "running", startedAt: "2026-12-10T10:00:00.000Z", collectionSubmitted: false,
  items: Array.from({ length: count }, (_, index) => ({ id: `scene-${index}`, expected: { note: "x".repeat(2000) }, submitted: false, created: false })),
  ...extra });

test("a vault receipt keeps its own fields and each item on separate sealed rows, and reads back whole and in order", async () => {
  const { vault } = recorded();
  const store = vaultReceipts(vault);
  const job = receipt(12);
  await store.create(job);
  assert.deepEqual(await store.read(job.id), job);
  const header = await vault.get("receipts", job.id);
  assert.equal(header.items, undefined, "the header row holds no item evidence");
  assert.equal(header.itemCount, 12);
  assert.equal((await vault.list("receipts_items")).length, 12);
  assert.deepEqual(await vault.list("receipts"), [job.id], "item rows never appear as receipts");
  assert.equal(await store.read(randomUUID()), undefined);
});

test("saving one item writes only that item's row, and a full save replaces the header and every item together", async () => {
  const { writes, vault } = recorded();
  const store = vaultReceipts(vault);
  const job = receipt(40);
  await store.create(job);
  writes.length = 0;
  job.items[7].submitted = true;
  await store.writeItem(job, 7);
  assert.equal(writes.length, 1);
  assert.notEqual(writes[0].ns, "receipts");
  assert.ok(writes[0].bytes < 4000, "one item is a few kilobytes, not the whole receipt");
  const read = await store.read(job.id);
  assert.equal(read.items[7].submitted, true);
  assert.equal(read.items[8].submitted, false);
  job.state = "completed";
  for (const item of job.items) item.created = true;
  await store.write(job);
  assert.deepEqual(await store.read(job.id), job);
});

test("creating a receipt refuses a used ID and changes nothing for the refused attempt", async () => {
  const { vault } = recorded();
  const store = vaultReceipts(vault);
  const first = receipt(3);
  await store.create(first);
  const before = JSON.stringify(await store.read(first.id));
  await assert.rejects(store.create({ ...receipt(5), id: first.id, owner: "mallory" }), error => error.code === "EEXIST");
  assert.equal(JSON.stringify(await store.read(first.id)), before);
  assert.equal((await vault.list("receipts_items")).length, 3, "the refused attempt left no item rows behind");
});

test("a receipt saved whole by an earlier build still reads, and converts on its next full save", async () => {
  const { vault } = recorded();
  const store = vaultReceipts(vault);
  const earlier = receipt(3);
  await vault.put("receipts", earlier.id, earlier);
  assert.deepEqual(await store.read(earlier.id), earlier);
  earlier.state = "completed";
  await store.write(earlier);
  assert.equal((await vault.get("receipts", earlier.id)).items, undefined);
  assert.deepEqual(await store.read(earlier.id), earlier);
  const bare = { id: randomUUID(), state: "completed", index: 0 };
  await store.write(bare);
  assert.deepEqual(await store.read(bare.id), bare, "a receipt with no item list reads back exactly as saved");
});

test("browsing receipts reads headers only, never item rows", async () => {
  const { reads, vault } = recorded();
  const store = vaultReceipts(vault);
  const job = receipt(25);
  await store.create(job);
  reads.length = 0;
  const heads = [];
  for await (const entry of store.scan()) heads.push([entry.id, await entry.head()]);
  assert.equal(heads.length, 1);
  assert.equal(heads[0][0], job.id);
  assert.equal(heads[0][1].collectionId, "survey");
  assert.equal(heads[0][1].itemCount, 25);
  assert.deepEqual([...new Set(reads)], ["receipts"]);
});

test("a missing item row is reported as a damaged receipt instead of a shorter one", async () => {
  for (const which of ["middle", "last"]) {
    const { engine, vault } = recorded();
    const store = vaultReceipts(vault);
    const job = receipt(4);
    await store.create(job);
    const keys = await vault.list("receipts_items");
    await engine.delete("receipts_items", which === "middle" ? keys[2] : keys[3]);
    await assert.rejects(store.read(job.id), error => error instanceof VaultError && error.code === "tampered", which);
  }
});

test("file receipts stay one JSON file per receipt and give browsing the same head", async t => {
  const dir = await mkdtemp(join(tmpdir(), "studio-receipts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = fileReceipts(dir);
  const job = receipt(3);
  await store.create(job);
  job.items[1].submitted = true;
  await store.writeItem(job, 1);
  assert.deepEqual(JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8")), job);
  const seen = [];
  for await (const entry of store.scan()) seen.push(await entry.head());
  assert.deepEqual(seen, [job]);
});

const jar = process.env.STUDIO_TEST_H2_JAR && resolve(process.env.STUDIO_TEST_H2_JAR);
test("on the real encrypted H2 database a 250-item receipt saves in one batch, pages back in order and refuses a duplicate", { skip: !jar && "set STUDIO_TEST_H2_JAR to run against H2" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "studio-receipts-h2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "public"));
  const vault = await openConfiguredVault({ publicDirectory: join(dir, "public"),
    env: { STUDIO_H2_DIRECTORY: join(dir, "h2"), STUDIO_H2_JAR: jar, STUDIO_VAULT_KEY: generateVaultKey(),
      ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}) } });
  t.after(() => vault.close());
  const store = vaultReceipts(vault), job = receipt(250, { note: "Ångström 測定" });
  await store.create(job);
  assert.deepEqual(await store.read(job.id), job, "more than two scan pages come back whole and in order");
  job.items[7].created = true;
  await store.writeItem(job, 7);
  assert.equal((await store.read(job.id)).items[7].created, true);
  await assert.rejects(store.create({ ...job, items: receipt(3).items }), { code: "EEXIST" });
  assert.equal((await vault.list("receipts_items")).length, 250, "the refused duplicate left no item rows");
  const heads = [];
  for await (const next of store.scan()) heads.push(await next.head());
  assert.deepEqual(heads.map(head => head.itemCount), [250], "browsing reads the header only");
  await vault.delete("receipts_items", `${job.id}.000123`);
  await assert.rejects(store.read(job.id), error => error instanceof VaultError && error.code === "tampered");
});

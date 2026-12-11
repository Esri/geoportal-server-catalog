import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { fileDocument, readRows, vaultDocument, vaultSecret } from "../server/document-store.mjs";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "studio-document-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const memoryVault = () => {
  const engine = createMemoryEngine();
  return { engine, vault: createVault({ master: randomBytes(32), engine }) };
};

test("file documents read nothing before the first write, then replace the whole value privately", async t => {
  const dir = await directory(t), file = join(dir, "nested", "state.json");
  const document = fileDocument(file);
  assert.equal(await document.read(), undefined);
  await document.write({ version: 1, rows: [1, 2] });
  assert.deepEqual(await document.read(), { version: 1, rows: [1, 2] });
  await document.write({ version: 1, rows: [] });
  assert.deepEqual(await document.read(), { version: 1, rows: [] });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "nested"))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(join(dir, "nested")), ["state.json"], "no temporary file is left behind");
});

test("file documents keep each module's established formatting and surface damage instead of hiding it", async t => {
  const dir = await directory(t);
  const pretty = fileDocument(join(dir, "pretty.json"), { space: 2, newline: true, sync: true });
  await pretty.write({ a: 1 });
  assert.equal(await readFile(join(dir, "pretty.json"), "utf8"), '{\n  "a": 1\n}\n');
  const compact = fileDocument(join(dir, "compact.json"));
  await compact.write({ a: 1 });
  assert.equal(await readFile(join(dir, "compact.json"), "utf8"), '{"a":1}');
  await mkdir(join(dir, "damaged"));
  await assert.rejects(fileDocument(join(dir, "damaged")).write({ a: 1 }), error => error.code !== "ENOENT");
  assert.deepEqual((await readdir(dir)).sort(), ["compact.json", "damaged", "pretty.json"]);
  const broken = join(dir, "broken.json");
  await fileDocument(broken).write({});
  await writeFile(broken, "{not json");
  await assert.rejects(fileDocument(broken).read(), SyntaxError);
});

test("vault documents persist sealed values that never expose the document", async () => {
  const { engine, vault } = memoryVault();
  const document = vaultDocument(vault, "demo", "settings");
  assert.equal(await document.read(), undefined);
  await document.write({ secret: "visible-only-through-the-vault" });
  assert.deepEqual(await document.read(), { secret: "visible-only-through-the-vault" });
  const stored = await engine.get("demo", "settings");
  assert.match(stored, /^v1\./);
  assert.ok(!stored.includes("visible-only"));
  assert.deepEqual(await vaultDocument(vault, "demo", "other").read(), undefined);
});

test("reading every row reports a damaged row without failing the rest", async () => {
  const { engine, vault } = memoryVault();
  await vault.put("rows", "a", { n: 1 });
  await vault.put("rows", "b", { n: 2 });
  await vault.put("rows", "c/d", { n: 3 });
  const stolen = await engine.get("rows", "a");
  await engine.put("rows", "b", stolen);
  const all = await readRows(vault, "rows");
  assert.deepEqual([...all.rows], [["a", { n: 1 }], ["c/d", { n: 3 }]]);
  assert.deepEqual(all.unreadable, ["b"]);
  assert.deepEqual([...(await readRows(vault, "rows", "c/")).rows], [["c/d", { n: 3 }]]);
  await assert.rejects(readRows({ list: async () => ["x"], get: async () => { throw new Error("engine down"); } }, "rows"), /engine down/);
});

test("a vault secret is created once, stays stable, and must be exactly 32 bytes", async () => {
  const { vault } = memoryVault();
  const first = await vaultSecret(vault, "signing", "key");
  assert.equal(first.length, 32);
  assert.deepEqual(await vaultSecret(vault, "signing", "key"), first);
  await vault.put("signing", "short", Buffer.alloc(5).toString("base64"));
  await assert.rejects(vaultSecret(vault, "signing", "short"), /invalid/i);
  const racing = await Promise.all([vaultSecret(vault, "signing", "race"), vaultSecret(vault, "signing", "race")]);
  assert.deepEqual(racing[0], racing[1]);
});

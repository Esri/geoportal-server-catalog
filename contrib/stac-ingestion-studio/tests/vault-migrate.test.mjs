import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fileDocument, vaultDocument, vaultSecret } from "../server/document-store.mjs";
import { fileReceipts, vaultReceipts } from "../server/receipt-store.mjs";
import { fileStore } from "../server/source-registry.mjs";
import { createStorageKeys } from "../server/storage-keys.mjs";
import { migrateLegacyStorage, readLegacyDrafts, shred } from "../server/vault-migrate.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { importItems, manualDraft } from "../src/domain.ts";

const sas = "sv=2024-11-04&ss=b&srt=co&sp=rl&se=2030-01-01T00:00:00Z&sig=c3ludGhldGlj";
const accountKey = "A".repeat(86) + "==";
const alice = createHash("sha256").update("alice").digest("hex");
const exists = path => stat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
const memoryVault = () => {
  const engine = createMemoryEngine();
  return { engine, vault: createVault({ master: randomBytes(32), engine }) };
};
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "studio-migrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const [scene] = importItems({ type: "Feature", stac_version: "1.1.0", id: "scene",
  geometry: { type: "Point", coordinates: [12, 45] }, bbox: [12, 45, 12, 45],
  properties: { datetime: "2026-03-01T10:00:00Z" }, assets: { red: { href: "https://data.example/red.tif", roles: ["data"] } },
  links: [] }, "scene.json");
// Draft keys are random, so every comparison must use this one value.
const sample = { version: 1, sources: [], drafts: [scene, { ...manualDraft(), id: "incomplete", title: "Ångström 測定" }],
  collection: "coastal", catalog: "" };
const plain = value => JSON.parse(JSON.stringify(value));

// An installation as an earlier release left it: every store written by that release's own code, in its default place.
async function installation(t, { receipts = 1 } = {}) {
  const base = await directory(t), at = name => join(base, name), logs = [];
  const storage = await createStorageKeys(at(".studio-storage-keys.json"));
  await storage.set("alice", "scope-a", { kind: "azure", sasToken: sas });
  await storage.set("bob", "scope-b", { kind: "azure", accountKey });
  const automation = await createStorageKeys(at(".studio-automation-credentials.json"));
  await automation.set("alice", "scope-a", { kind: "azure", sasToken: sas });
  const imagery = randomBytes(32);
  await writeFile(at(".studio-imagery-links.key"), imagery, { mode: 0o600 });
  const documents = {
    mcp: { clients: [{ id: "client-1", redirectUris: ["https://app.example/callback"] }] },
    connections: { version: 1, connections: [{ id: "c1", name: "Imagery" }] },
    destinations: { version: 1, destinations: [{ id: "d1", label: "Main", addedBy: "alice" }] },
    authentication: { version: 1, overrides: { d1: { mode: "oauth" } } },
    requests: { version: 1, requests: [] }
  };
  await fileDocument(at(".studio-mcp-clients.json"), { newline: true }).write(documents.mcp);
  await fileDocument(at(".studio-source-connections.json"), { space: 2, newline: true }).write(documents.connections);
  await fileDocument(at(".studio-geoportal-destinations.json")).write(documents.destinations);
  await fileDocument(at(".studio-geoportal-destinations.json.authentication.json")).write(documents.authentication);
  await fileDocument(at(".studio-geoportal-destinations.json.requests.json")).write(documents.requests);
  const receiptStore = fileReceipts(at(".studio-publish")), receiptIds = [];
  for (let index = 0; index < receipts; index++) {
    receiptIds.push(randomUUID());
    await receiptStore.create({ id: receiptIds[index], state: "completed", index });
  }
  const registered = [{ id: "r1", name: "Public", kind: "stac", location: "https://stac.example/catalog.json",
    assetBase: "https://stac.example/", owner: "alice" }];
  await fileStore(at(".studio-registered-sources")).write(alice, registered);
  await mkdir(at("h2"));
  for (const name of ["workspace.mv.db", "workspace.trace.db", "vault.mv.db"]) await writeFile(at(`h2/${name}`), "legacy bytes");
  const legacyFiles = [".studio-storage-keys.json", ".studio-storage-keys.key", ".studio-automation-credentials.json",
    ".studio-automation-credentials.key", ".studio-imagery-links.key", ".studio-mcp-clients.json", ".studio-source-connections.json",
    ".studio-geoportal-destinations.json", ".studio-geoportal-destinations.json.authentication.json",
    ".studio-geoportal-destinations.json.requests.json", `.studio-registered-sources/${alice}.json`, "h2/workspace.mv.db",
    "h2/workspace.trace.db", ...receiptIds.map(id => `.studio-publish/${id}.json`)].map(at);
  return { base, at, logs, imagery, documents, receiptIds, registered, legacyFiles };
}
const drafts = async () => ({ entries: [{ scope: "a".repeat(64), workspace: sample }], unreadable: [] });
const migrate = (fx, vault, extra = {}) => migrateLegacyStorage({ vault, env: { STUDIO_H2_DIRECTORY: fx.at("h2") }, base: fx.base,
  drafts, log: line => fx.logs.push(line), ...extra });
async function assertPresent(files, present) {
  for (const file of files) assert.equal(await exists(file), present, `${file} should ${present ? "still exist" : "be gone"}`);
}

test("the first start moves every legacy store into the vault, proves it reads back, then removes the plaintext", async t => {
  const fx = await installation(t), { vault } = memoryVault();
  const result = await migrate(fx, vault);
  assert.equal(result.status, "migrated");
  assert.deepEqual(result.imported, { storage_keys: 2, automation_credentials: 1, imagery_links: 1, mcp_clients: 1,
    source_connections: 1, geoportal: 3, receipts: 1, registered_sources: 1, workspace_drafts: 1 });
  assert.deepEqual(result.kept, []);

  const storage = await createStorageKeys(undefined, { vault });
  assert.deepEqual(storage.get("alice", "scope-a"), { kind: "azure", sasToken: sas });
  assert.deepEqual(storage.get("bob", "scope-b"), { kind: "azure", accountKey });
  const automation = await createStorageKeys(undefined, { vault, namespace: "automation_credentials" });
  assert.deepEqual(automation.get("alice", "scope-a"), { kind: "azure", sasToken: sas });
  assert.ok((await vaultSecret(vault, "imagery_links", "signing_key")).equals(fx.imagery), "links signed before the upgrade stay valid");
  assert.deepEqual(await vaultDocument(vault, "mcp_clients").read(), fx.documents.mcp);
  assert.deepEqual(await vaultDocument(vault, "source_connections").read(), fx.documents.connections);
  assert.deepEqual(await vaultDocument(vault, "geoportal", "destinations").read(), fx.documents.destinations);
  assert.deepEqual(await vaultDocument(vault, "geoportal", "authentication").read(), fx.documents.authentication);
  assert.deepEqual(await vaultDocument(vault, "geoportal", "requests").read(), fx.documents.requests);
  assert.deepEqual(await vaultReceipts(vault).read(fx.receiptIds[0]), { id: fx.receiptIds[0], state: "completed", index: 0 });
  assert.deepEqual(await vault.get("registered_sources", alice), fx.registered);
  assert.deepEqual(await vault.get("workspace_drafts", "a".repeat(64)), plain(sample));

  await assertPresent(fx.legacyFiles, false);
  assert.equal(await exists(fx.at("h2/vault.mv.db")), true, "the vault's own database files are never touched");
  const marker = await vault.get("migration", "legacy_import");
  assert.deepEqual(marker.imported, result.imported);
  assert.deepEqual(marker.kept, []);
  assert.ok(fx.logs.length > 0 && !fx.logs.join("\n").includes("sig="), "progress is logged without credential values");
});

test("after the import a reappearing legacy file is neither read nor changed", async t => {
  const fx = await installation(t), { vault } = memoryVault();
  await migrate(fx, vault);
  await vaultDocument(vault, "mcp_clients").write({ clients: [] });
  const stale = fx.at(".studio-mcp-clients.json"), text = JSON.stringify(fx.documents.mcp);
  await writeFile(stale, text);
  const result = await migrate(fx, vault, { drafts: async () => { throw new Error("must not be read again"); } });
  assert.equal(result.status, "skipped");
  assert.deepEqual(await vaultDocument(vault, "mcp_clients").read(), { clients: [] });
  assert.equal(await readFile(stale, "utf8"), text);
});

// The process dies right after the marker is saved, so the plaintext is still on disk and nothing would revisit it.
const stoppedAfterMarker = vault => ({ ...vault, put: async (ns, key, value) => {
  await vault.put(ns, key, value);
  if (ns === "migration") throw new Error("power lost");
} });

test("a stop after the marker is saved is finished on the next start without reading or importing anything", async t => {
  const fx = await installation(t, { receipts: 3 }), { vault } = memoryVault();
  await assert.rejects(migrate(fx, stoppedAfterMarker(vault)), /power lost/);
  await assertPresent(fx.legacyFiles, true);
  assert.deepEqual([...(await vault.get("migration", "legacy_import")).pending].sort(), [...fx.legacyFiles].sort(), "the marker lists the files to remove");
  await rm(fx.at(".studio-mcp-clients.json"));
  const stranger = fx.at(`.studio-publish/${randomUUID()}.json`);
  await writeFile(stranger, "{}");
  const before = fx.logs.length;
  const result = await migrate(fx, vault, { drafts: async () => { throw new Error("must not be read again"); } });
  assert.equal(result.status, "skipped");
  await assertPresent(fx.legacyFiles, false);
  assert.equal(await readFile(stranger, "utf8"), "{}", "a file that was not part of the import is not touched");
  assert.equal(await exists(fx.at("h2/vault.mv.db")), true, "the vault's own database files are never touched");
  assert.ok(fx.logs.slice(before).some(line => /removing \d+ legacy file\(s\) left over from an earlier start/.test(line)));
  assert.deepEqual(Object.keys(await vault.get("migration", "legacy_import")).sort(), ["at", "imported", "kept"], "nothing is left to remove");
  const quiet = fx.logs.length;
  assert.equal((await migrate(fx, vault)).status, "skipped");
  assert.equal(fx.logs.length, quiet, "a finished removal is not reported again");
});

test("a legacy file that cannot be removed is reported at every start until it is gone", async t => {
  const fx = await installation(t), { vault } = memoryVault();
  await assert.rejects(migrate(fx, stoppedAfterMarker(vault)), /power lost/);
  const stuck = fx.at(".studio-mcp-clients.json");
  await rm(stuck);
  await mkdir(stuck);
  const first = fx.logs.length;
  await migrate(fx, vault);
  assert.ok(fx.logs.slice(first).some(line => line.includes(stuck) && /could not be removed/.test(line)));
  assert.deepEqual((await vault.get("migration", "legacy_import")).pending, [stuck]);
  const second = fx.logs.length;
  await migrate(fx, vault);
  assert.ok(fx.logs.slice(second).some(line => line.includes(stuck) && /could not be removed/.test(line)), "every start reminds the operator");
  await rm(stuck, { recursive: true });
  await migrate(fx, vault);
  assert.equal((await vault.get("migration", "legacy_import")).pending, undefined);
});

test("files that were never there are not listed for removal", async t => {
  const base = await directory(t), { vault } = memoryVault();
  await assert.rejects(migrateLegacyStorage({ vault: stoppedAfterMarker(vault), env: {}, base, drafts: async () => ({ entries: [], unreadable: [] }) }), /power lost/);
  assert.equal((await vault.get("migration", "legacy_import")).pending, undefined);
});

test("an interrupted import keeps every legacy file, writes no marker and can simply be run again", async t => {
  const fx = await installation(t, { receipts: 230 });
  const engine = createMemoryEngine(), master = randomBytes(32);
  let batches = 0;
  const flaky = createVault({ master, engine: { ...engine, async batch(steps) {
    if (++batches === 2) throw new Error("disk full");
    return engine.batch(steps);
  } } });
  await assert.rejects(migrate(fx, flaky), error => /no legacy file was changed/i.test(error.message) && /disk full/.test(error.message));
  await assertPresent(fx.legacyFiles, true);
  const vault = createVault({ master, engine });
  assert.equal(await vault.get("migration", "legacy_import"), undefined);
  const result = await migrate(fx, vault);
  assert.equal(result.status, "migrated");
  assert.equal(result.imported.receipts, 230);
  assert.equal((await vault.list("receipts")).length, 230);
  await assertPresent(fx.legacyFiles, false);
});

test("a store that does not return what it was given stops the import before anything is removed", async t => {
  const fx = await installation(t), { vault } = memoryVault();
  const forgetful = { ...vault, get: async (ns, key) => ns === "mcp_clients" ? { clients: [] } : vault.get(ns, key) };
  await assert.rejects(migrate(fx, forgetful), /read back/i);
  await assertPresent(fx.legacyFiles, true);
  assert.equal(await vault.get("migration", "legacy_import"), undefined);
});

test("credentials that cannot be decrypted are reported and their legacy files are kept for the operator", async t => {
  const fx = await installation(t), { vault } = memoryVault();
  const file = fx.at(".studio-storage-keys.json"), key = fx.at(".studio-storage-keys.key");
  const stored = JSON.parse(await readFile(file, "utf8")), [first, second] = Object.keys(stored);
  stored[first].data = stored[second].data;
  await writeFile(file, JSON.stringify(stored));
  const result = await migrate(fx, vault);
  assert.equal(result.imported.storage_keys, 1);
  assert.deepEqual([...result.kept].sort(), [file, key].sort());
  await assertPresent([file, key], true);
  await assertPresent(fx.legacyFiles.filter(path => path !== file && path !== key), false);
  assert.ok(fx.logs.some(line => line.includes(file) && /kept/i.test(line)));
  assert.deepEqual([...(await vault.get("migration", "legacy_import")).kept].sort(), [file, key].sort());
  const before = fx.logs.length;
  assert.equal((await migrate(fx, vault)).status, "skipped");
  assert.ok(fx.logs.slice(before).some(line => line.includes(file)), "every start reminds the operator of files that were kept");
});

test("a fresh install imports nothing and still records that the import is over", async t => {
  const base = await directory(t), { vault } = memoryVault();
  const result = await migrateLegacyStorage({ vault, env: {}, base, now: () => Date.parse("2026-12-11T10:00:00Z"),
    drafts: async () => ({ entries: [], unreadable: [] }) });
  assert.deepEqual(result, { status: "migrated", imported: {}, kept: [] });
  assert.deepEqual(await vault.get("migration", "legacy_import"), { at: "2026-12-11T10:00:00.000Z", imported: {}, kept: [] });
});

test("removal overwrites a file's contents before unlinking it", async t => {
  const dir = await directory(t), file = join(dir, "secret.json"), alias = join(dir, "alias");
  await writeFile(file, "top-secret-content");
  await link(file, alias);
  assert.equal(await shred(file), true);
  assert.equal(await exists(file), false);
  assert.deepEqual(await readFile(alias), Buffer.alloc("top-secret-content".length), "the shared bytes were zeroed");
  assert.equal(await shred(file), false, "a missing file is not an error");
});

test("legacy drafts are exported by the helper and checked; malformed rows are reported, not imported", async t => {
  const dir = await directory(t), good = "b".repeat(64);
  const never = () => { throw new Error("Java must not start without a legacy database."); };
  assert.deepEqual(await readLegacyDrafts({ directory: dir, java: "java", jar: "/h2.jar", run: never }), { entries: [], unreadable: [] });
  await writeFile(join(dir, "workspace.mv.db"), "legacy");
  await assert.rejects(readLegacyDrafts({ directory: dir, java: "java", run: never }), /STUDIO_H2_JAR/);
  const line = (scope, text) => `${scope}\t${Buffer.from(text).toString("base64")}`;
  const output = [line(good, JSON.stringify(sample)), line("c".repeat(64), "{not json"), line("short", JSON.stringify(sample)),
    line("d".repeat(64), JSON.stringify({ version: 2 }))].join("\n") + "\n";
  const calls = [];
  const result = await readLegacyDrafts({ directory: dir, java: "/jdk/bin/java", jar: "/h2.jar", run: (command, args, options, done) => {
    calls.push({ command, args, options });
    done(null, output);
  } });
  assert.deepEqual(result.entries.map(entry => entry.scope), [good]);
  assert.deepEqual(plain(result.entries[0].workspace), plain(sample));
  assert.equal(result.unreadable.length, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/jdk/bin/java");
  assert.ok(calls[0].args.includes("/h2.jar"));
  assert.deepEqual(calls[0].args.slice(-2), ["-", "DUMP"]);
  assert.equal(calls[0].options.env.STUDIO_VAULT_KEY, undefined, "the helper never receives Studio's environment");
  await assert.rejects(readLegacyDrafts({ directory: dir, java: "java", jar: "/h2.jar", run: (command, args, options, done) => done(new Error("boom secret-detail")) }),
    error => /could not be read/.test(error.message) && !error.message.includes("secret-detail"));
});

const jar = process.env.STUDIO_TEST_H2_JAR;
test("the real helper exports drafts saved by earlier releases, including non-ASCII text", { skip: !jar && "set STUDIO_TEST_H2_JAR to run against H2" }, async t => {
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
  const helper = fileURLToPath(new URL("../scripts/WorkspaceDraft.java", import.meta.url));
  const dir = await directory(t), first = "e".repeat(64), second = "f".repeat(64);
  const save = (scope, draft) => new Promise((resolve, reject) => {
    const child = execFile(java, ["--class-path", jar, helper, join(dir, "workspace"), scope, "PUT"], error => error ? reject(error) : resolve());
    child.stdin.end(JSON.stringify(draft));
  });
  await save(first, sample);
  await save(second, { ...sample, collection: "second" });
  const result = await readLegacyDrafts({ directory: dir, java, jar });
  assert.deepEqual(result.unreadable, []);
  assert.deepEqual(new Map(result.entries.map(entry => [entry.scope, entry.workspace.collection])), new Map([[first, "coastal"], [second, "second"]]));
  assert.equal(result.entries.find(entry => entry.scope === first).workspace.drafts[1].title, "Ångström 測定");

  const empty = await directory(t);
  await writeFile(join(empty, "select.sql"), "SELECT 1;");
  await promisify(execFile)(java, ["--class-path", jar, "org.h2.tools.RunScript", "-url", `jdbc:h2:file:${join(empty, "workspace")}`, "-script", join(empty, "select.sql")]);
  assert.equal(await exists(join(empty, "workspace.mv.db")), true);
  assert.deepEqual(await readLegacyDrafts({ directory: empty, java, jar }), { entries: [], unreadable: [] }, "a database that never got its table has no drafts");
});

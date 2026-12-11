import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createH2Engine, createMemoryEngine, createVault, maxValueBytes, openConfiguredVault, prepareVaultDirectory, VaultError } from "../server/vault.mjs";
import { generateVaultKey } from "../server/vault-key.mjs";

const fake = fileURLToPath(new URL("./fixtures/vault-helper-fake.mjs", import.meta.url));
const jar = process.env.STUDIO_TEST_H2_JAR && resolve(process.env.STUDIO_TEST_H2_JAR);
const needsJar = !jar && "Set STUDIO_TEST_H2_JAR to an installed H2 jar for the real encrypted-database tests.";
const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
const posix = process.platform !== "win32";
const master = randomBytes(32);

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "studio-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "public"));
  return dir;
}

async function until(condition, ms = 5000) {
  for (const stop = Date.now() + ms; Date.now() < stop;) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for the condition.");
}

const fakeEngine = (mode = "normal", options = {}) => createH2Engine({
  directory: "/unused", jar: "/unused", fileKey: "file-key", userKey: "user-key", command: process.execPath, args: [fake, mode], ...options,
});
const withStartLog = dir => ({ environment: { PATH: process.env.PATH, VAULT_FAKE_STARTS: join(dir, "starts") } });
const starts = async dir => (await readFile(join(dir, "starts"), "utf8")).trim().split("\n").length;

function h2Environment(dir, key) {
  return { STUDIO_H2_DIRECTORY: join(dir, "h2"), STUDIO_H2_JAR: jar, STUDIO_VAULT_KEY: key, ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}) };
}
const openH2 = (dir, key) => openConfiguredVault({ env: h2Environment(dir, key), publicDirectory: join(dir, "public") });

function apiSuite(label, open, options = {}) {
  const run = (name, body) => test(`${label}: ${name}`, options, async t => body(await open(t), t));

  run("values round-trip as JSON, namespaces stay separate and a missing key reads as undefined", async vault => {
    const values = [{ a: [1, { b: null }], text: "ключ 測定 ✓" }, ["x"], "plain", 0, false, null];
    for (const [index, value] of values.entries()) {
      await vault.put("alpha", `k${index}`, value);
      assert.deepEqual(await vault.get("alpha", `k${index}`), value);
    }
    assert.equal(await vault.get("alpha", "absent"), undefined);
    await vault.put("beta", "k2", "other namespace");
    assert.equal(await vault.get("alpha", "k2"), "plain");
    assert.equal(await vault.get("beta", "k2"), "other namespace");
    await vault.put("alpha", "k2", "replaced");
    assert.equal(await vault.get("alpha", "k2"), "replaced");
    await vault.put("alpha", "ключ/測定 ✓ %_\\", { unicode: true });
    assert.deepEqual(await vault.get("alpha", "ключ/測定 ✓ %_\\"), { unicode: true });
  });

  run("insert refuses an existing key even under concurrency, and delete reports whether it removed anything", async vault => {
    assert.equal(await vault.insert("alpha", "once", 1), true);
    assert.equal(await vault.insert("alpha", "once", 2), false);
    assert.equal(await vault.get("alpha", "once"), 1);
    assert.equal(await vault.delete("alpha", "once"), true);
    assert.equal(await vault.delete("alpha", "once"), false);
    const racers = await Promise.all(Array.from({ length: 20 }, (_, index) => vault.insert("alpha", "race", index)));
    assert.equal(racers.filter(Boolean).length, 1);
    assert.equal(await vault.get("alpha", "race"), racers.indexOf(true));
  });

  run("every key is listed in order across pages, and prefixes match literally", async vault => {
    for (let start = 0; start < 1105; start += 200)
      await Promise.all(Array.from({ length: Math.min(200, 1105 - start) }, (_, offset) => vault.put("many", `row-${String(start + offset).padStart(4, "0")}`, start + offset)));
    const keys = await vault.list("many");
    assert.equal(keys.length, 1105);
    assert.deepEqual(keys, [...keys].sort());
    assert.deepEqual([keys[0], keys.at(-1)], ["row-0000", "row-1104"]);
    assert.equal((await vault.list("many", "row-000")).length, 10);
    assert.deepEqual(await vault.list("many", "absent-"), []);
    for (const [index, key] of ["a_b", "axb", "a%b", "a\\b", "a'b"].entries()) await vault.put("wild", key, index);
    assert.deepEqual(await vault.list("wild", "a_"), ["a_b"]);
    assert.deepEqual(await vault.list("wild", "a%"), ["a%b"]);
    assert.deepEqual(await vault.list("wild", "a\\"), ["a\\b"]);
    assert.deepEqual(await vault.list("wild", "a'"), ["a'b"]);
  });

  run("entries streams unsealed values page by page, and deletePrefix removes only that prefix", async vault => {
    await Promise.all(Array.from({ length: 250 }, (_, index) => vault.put("rows", `e-${String(index).padStart(3, "0")}`, { index })));
    await vault.put("rows", "other", { index: -1 });
    const seen = [];
    for await (const [key, value] of vault.entries("rows", "e-")) seen.push([key, value.index]);
    assert.equal(seen.length, 250);
    assert.deepEqual(seen[0], ["e-000", 0]);
    assert.deepEqual(seen.at(-1), ["e-249", 249]);
    assert.equal(await vault.deletePrefix("rows", "e-1"), 100);
    assert.equal((await vault.list("rows")).length, 151);
    assert.equal(await vault.deletePrefix("rows", "nothing"), 0);
    await assert.rejects(vault.deletePrefix("rows", ""), TypeError);
  });

  run("a batch commits every step together or none of them", async vault => {
    await vault.put("alpha", "gone", 1);
    assert.deepEqual(await vault.batch([{ op: "put", ns: "b", key: "1", value: { n: 1 } }, { op: "insert", ns: "b", key: "2", value: 2 },
      { op: "delete", ns: "alpha", key: "gone" }]), { ok: true });
    assert.deepEqual(await vault.get("b", "1"), { n: 1 });
    assert.equal(await vault.get("alpha", "gone"), undefined);
    assert.deepEqual(await vault.batch([{ op: "put", ns: "b", key: "3", value: 3 }, { op: "put", ns: "b", key: "1", value: "overwritten" },
      { op: "insert", ns: "b", key: "2", value: 9 }]), { ok: false, conflict: 2 });
    assert.equal(await vault.get("b", "3"), undefined);
    assert.deepEqual(await vault.get("b", "1"), { n: 1 });
    assert.equal(await vault.get("b", "2"), 2);
    await assert.rejects(vault.batch([]), TypeError);
    await assert.rejects(vault.batch(Array.from({ length: 2001 }, (_, index) => ({ op: "put", ns: "b", key: String(index + 10), value: 1 }))), TypeError);
    await assert.rejects(vault.batch([{ op: "merge", ns: "b", key: "1", value: 1 }]), TypeError);
  });

  run("malformed names and values are rejected before anything is stored", async vault => {
    for (const ns of ["Upper", "1abc", "has-dash", "", "a".repeat(65)]) await assert.rejects(vault.get(ns, "k"), TypeError, ns);
    for (const key of ["", "a\0b", "k".repeat(513), 5, undefined]) await assert.rejects(vault.put("alpha", key, 1), TypeError);
    for (const value of [undefined, () => {}]) await assert.rejects(vault.put("alpha", "k", value), TypeError);
    await assert.rejects(vault.list("alpha", "a\0"), TypeError);
    assert.deepEqual(await vault.list("alpha"), []);
  });

  run("a large value is stored whole and an oversized one is refused", async vault => {
    const big = "é".repeat(2_000_000);
    await vault.put("big", "blob", { big });
    assert.equal((await vault.get("big", "blob")).big.length, big.length);
    await assert.rejects(vault.put("big", "huge", "x".repeat(maxValueBytes)), error => error instanceof VaultError && error.code === "too_large" && error.status === 413);
    assert.equal(await vault.get("big", "huge"), undefined);
  });
}

apiSuite("memory engine", async () => createVault({ master, engine: createMemoryEngine() }));
apiSuite("helper protocol", async t => {
  const engine = fakeEngine();
  t.after(() => engine.close());
  return createVault({ master, engine });
});
apiSuite("encrypted H2", async t => {
  const dir = await scratch(t), vault = await openH2(dir, generateVaultKey());
  t.after(() => vault.close());
  return vault;
}, { skip: needsJar });

test("values are sealed before they reach the engine and bound to their namespace and key", async () => {
  const engine = createMemoryEngine(), vault = createVault({ master, engine, status: { enabled: true } });
  const secret = "hunter2-ключ-SECRET";
  await vault.put("alpha", "one", { secret });
  const raw = await engine.get("alpha", "one");
  assert.match(raw, /^v1\.[A-Za-z0-9_-]+$/);
  assert.ok(!Buffer.from(raw.slice(3), "base64url").includes(Buffer.from("hunter2")));
  await vault.put("alpha", "two", { secret });
  assert.notEqual(await engine.get("alpha", "two"), raw, "equal values must not seal to equal text");

  await engine.put("alpha", "moved", raw);
  await engine.put("beta", "one", raw);
  await assert.rejects(vault.get("alpha", "moved"), { code: "tampered" });
  await assert.rejects(vault.get("beta", "one"), { code: "tampered" });
  await assert.rejects(async () => { for await (const _ of vault.entries("alpha", "moved")); }, { code: "tampered" });

  const bytes = Buffer.from(raw.slice(3), "base64url");
  for (const index of [0, 12, bytes.length - 1]) {
    const damaged = Buffer.from(bytes);
    damaged[index] ^= 1;
    await engine.put("alpha", "damaged", "v1." + damaged.toString("base64url"));
    await assert.rejects(vault.get("alpha", "damaged"), { code: "tampered" });
  }
  for (const bad of ["", "v1.", "v1.AAAA", "v2." + raw.slice(3), "plain text", 12, null]) {
    await engine.put("alpha", "bad", bad);
    await assert.rejects(vault.get("alpha", "bad"), { code: "tampered" });
  }
  await assert.rejects(createVault({ master: randomBytes(32), engine }).get("alpha", "one"), error => error.code === "tampered" && !error.message.includes("hunter2"));
  assert.deepEqual(vault.status(), { enabled: true, engine: "memory", version: "memory" });
});

test("a stored row must be exactly the text the vault wrote, even when added text decodes to the same bytes", async () => {
  const engine = createMemoryEngine(), vault = createVault({ master, engine });
  await vault.put("alpha", "one", { value: 1 });
  const raw = await engine.get("alpha", "one");
  assert.deepEqual(await vault.get("alpha", "one"), { value: 1 });
  for (const altered of [raw + "=", raw + "\n", raw + " ", raw + "x", "v1.\n" + raw.slice(3), raw.slice(0, 8) + "\r\n" + raw.slice(8)]) {
    await engine.put("alpha", "one", altered);
    await assert.rejects(vault.get("alpha", "one"), { code: "tampered" }, JSON.stringify(altered.slice(-12)));
  }
  await engine.put("alpha", "one", raw);
  assert.deepEqual(await vault.get("alpha", "one"), { value: 1 }, "the text the vault wrote is still accepted");
});

test("the helper client serves pipelined requests, reassembles large replies and reports the helper version", async t => {
  const engine = fakeEngine();
  t.after(() => engine.close());
  const vault = createVault({ master, engine });
  await Promise.all(Array.from({ length: 300 }, (_, index) => vault.put("alpha", `k${index}`, { index })));
  const rows = await Promise.all(Array.from({ length: 300 }, (_, index) => vault.get("alpha", `k${index}`)));
  assert.deepEqual(rows.map(row => row.index), [...Array(300).keys()]);
  const big = "x".repeat(3 * 1024 * 1024);
  await vault.put("alpha", "big", big);
  assert.equal(await vault.get("alpha", "big"), big);
  assert.equal(vault.status().version, "fake-1");
});

for (const [mode, code, message] of [["wrongkey", "wrongkey", /does not open the vault database/], ["locked", "locked", /Another process is using/],
  ["failed", "failed", /H2 error 50000/], ["silent", "start_timeout", /did not start in time/]]) {
  test(`a helper that reports "${mode}" at start becomes a ${code} error and is not started again for every request`, async t => {
    const dir = await scratch(t), engine = fakeEngine(mode, { startTimeoutMs: 300, ...withStartLog(dir) });
    t.after(() => engine.close());
    await assert.rejects(engine.ping(), error => error instanceof VaultError && error.code === code && message.test(error.message));
    await assert.rejects(engine.ping(), { code });
    assert.equal(await starts(dir), 1);
  });
}

test("a missing or instantly exiting helper is a start failure with an actionable message", async t => {
  const dir = await scratch(t);
  const missing = fakeEngine("normal", { command: join(dir, "no-such-java") });
  t.after(() => missing.close());
  await assert.rejects(missing.ping(), error => error.code === "start_failed" && /JAVA_HOME/.test(error.message) && error.cause?.code === "ENOENT");
  const exits = fakeEngine("normal", { args: ["-e", "process.exit(7)"] });
  t.after(() => exits.close());
  await assert.rejects(exits.ping(), error => error.code === "start_failed" && /exited \(7\) before it was ready/.test(error.message));
});

test("error replies from the helper become vault errors", async t => {
  for (const [mode, code] of [["err", "failed"], ["bad", "bad_request"]]) {
    const engine = fakeEngine(mode);
    t.after(() => engine.close());
    await assert.rejects(engine.get("alpha", "k"), error => error instanceof VaultError && error.code === code);
  }
});

test("a crashed helper fails the request in flight, is logged, and the next request starts a fresh one", async t => {
  const dir = await scratch(t), logs = [];
  const engine = fakeEngine("crash-after:1", { ...withStartLog(dir), log: line => logs.push(line) });
  t.after(() => engine.close());
  await engine.ping();
  await assert.rejects(engine.ping(), { code: "unavailable" });
  assert.match(logs.join("\n"), /process exited \(1\)/);
  await engine.ping();
  assert.equal(await starts(dir), 2);
});

test("a helper that stops answering is killed at the request timeout, every stuck request fails, and the next request restarts it", async t => {
  const dir = await scratch(t), engine = fakeEngine("hang-after:1", { requestTimeoutMs: 150, ...withStartLog(dir) });
  t.after(() => engine.close());
  await engine.ping();
  const outcomes = await Promise.allSettled([engine.ping(), engine.ping()]);
  assert.deepEqual(outcomes.map(outcome => outcome.reason?.code), ["timeout", "timeout"]);
  await engine.ping();
  assert.equal(await starts(dir), 2);
});

test("a helper that keeps dying is held off instead of being restarted forever", async t => {
  const dir = await scratch(t), engine = fakeEngine("crash-after:0", withStartLog(dir));
  t.after(() => engine.close());
  for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(engine.ping(), { code: "unavailable" });
  await assert.rejects(engine.ping(), error => error.code === "unavailable" && /keeps stopping/.test(error.message));
  assert.equal(await starts(dir), 5);
});

test("closing fails requests in flight at once and refuses later ones", async t => {
  const engine = fakeEngine("hang-after:1", { requestTimeoutMs: 30000 });
  await engine.ping();
  const stuck = assert.rejects(engine.ping(), { code: "closed" });
  await new Promise(resolve => setImmediate(resolve));
  const began = Date.now();
  await engine.close();
  await stuck;
  assert.ok(Date.now() - began < 3000, "pending requests must not wait for their timeout");
  await assert.rejects(engine.ping(), { code: "closed" });
  await engine.close();
});

test("the vault directory must be absolute, private, outside the served files and free of strangers", async t => {
  const dir = await scratch(t), publicDirectory = join(dir, "public"), h2 = join(dir, "h2");
  const refuse = (directory, pattern) => assert.rejects(prepareVaultDirectory(directory, publicDirectory),
    error => error instanceof VaultError && error.code === "directory" && pattern.test(error.message), directory);
  await refuse("relative/h2", /absolute/);
  await refuse(join(dir, "a;b"), /absolute/);
  await refuse(join(dir, 'a"b'), /absolute/);
  await refuse(join(dir, "missing", "h2"), /parent directory must exist/);
  await refuse(join(publicDirectory, "h2"), /overlap/);
  await refuse(dir, /overlap/);

  assert.equal(await prepareVaultDirectory(h2, publicDirectory), join(await realpath(dir), "h2"));
  if (posix) {
    assert.equal((await stat(h2)).mode & 0o777, 0o700);
    await chmod(h2, 0o755);
    await refuse(h2, /0700/);
    await chmod(h2, 0o700);
  }
  for (const name of ["vault.mv.db", "vault.lock.db", "vault.trace.db", "workspace.mv.db", "workspace.temp.db"]) await writeFile(join(h2, name), "x");
  await prepareVaultDirectory(h2, publicDirectory);
  await writeFile(join(h2, "notes.txt"), "x");
  await refuse(h2, /unexpected entry \(notes\.txt\)/);
  await rm(join(h2, "notes.txt"));
  await mkdir(join(h2, "vault.tempFile"));
  await refuse(h2, /unexpected entry/);
  await rm(join(h2, "vault.tempFile"), { recursive: true });
  if (posix) {
    await symlink(join(dir, "elsewhere"), join(h2, "vault.newFile"));
    await refuse(h2, /unexpected entry/);
    await rm(join(h2, "vault.newFile"));
    await symlink(h2, join(dir, "link"));
    await refuse(join(dir, "link"), /not a directory/);
  }
});

test("without STUDIO_H2_DIRECTORY the vault is off unless required, and once configured every problem is fatal", async t => {
  const dir = await scratch(t), publicDirectory = join(dir, "public"), h2 = join(dir, "h2");
  assert.equal(await openConfiguredVault({ env: {}, publicDirectory }), null);
  for (const flag of ["1", "true", "YES"]) await assert.rejects(openConfiguredVault({ env: { STUDIO_VAULT_REQUIRED: flag }, publicDirectory }), { code: "not_configured" });
  const open = env => openConfiguredVault({ env: { STUDIO_H2_DIRECTORY: h2, ...env }, publicDirectory, engineOptions: { command: process.execPath, args: [fake] } });
  await assert.rejects(open({}), /STUDIO_H2_JAR/);
  await assert.rejects(open({ STUDIO_H2_JAR: "h2.jar" }), /absolute/);
  await assert.rejects(open({ STUDIO_H2_JAR: join(dir, "absent.jar") }), /cannot be read/);
  await assert.rejects(open({ STUDIO_H2_JAR: fake, STUDIO_VAULT_REQUIRED: "1" }), /no vault key was provided/);
  await assert.rejects(open({ STUDIO_H2_JAR: fake, STUDIO_VAULT_KEY: "passphrase" }), /32 random bytes/);
  assert.deepEqual((await readdir(dir)).sort(), ["h2", "public"], "failed attempts must not leave keys behind");
});

test("a configured vault opens, reports how it is protected, and refuses to hide a wrong key", async t => {
  const dir = await scratch(t), publicDirectory = join(dir, "public"), logs = [];
  const open = (env, mode = "normal") => openConfiguredVault({ env: { STUDIO_H2_DIRECTORY: join(dir, "h2"), STUDIO_H2_JAR: fake, ...env }, publicDirectory,
    log: line => logs.push(line), engineOptions: { command: process.execPath, args: [fake, mode] } });

  const separated = await open({ STUDIO_VAULT_KEY: generateVaultKey() });
  t.after(() => separated.close());
  assert.deepEqual(separated.status(), { enabled: true, encrypted: true, keySource: "environment", keySeparated: true, required: false, engine: "h2", version: "fake-1" });
  await separated.put("alpha", "k", { a: 1 });
  assert.deepEqual(await separated.get("alpha", "k"), { a: 1 });
  assert.deepEqual(logs, []);

  const local = await open({});
  t.after(() => local.close());
  assert.equal(local.status().keySource, "generated-file");
  assert.equal(local.status().keySeparated, false);
  assert.match(logs.join("\n"), /beside the data/);
  assert.ok((await stat(join(dir, ".studio-vault.key"))).isFile());

  await assert.rejects(open({ STUDIO_VAULT_KEY: generateVaultKey() }, "wrongkey"), { code: "wrongkey" });
  await assert.rejects(open({ STUDIO_VAULT_KEY: generateVaultKey() }, "locked"), { code: "locked" });
});

test("encrypted H2: nothing readable reaches the disk, and the data survives a restart", { skip: needsJar }, async t => {
  const dir = await scratch(t), key = generateVaultKey(), marker = "Marker-Ångström-測定-hunter2";
  const first = await openH2(dir, key);
  await first.put("secrets", "alpha-name", { marker });
  await first.close();
  const names = await readdir(join(dir, "h2"));
  assert.ok(names.includes("vault.mv.db"));
  for (const name of names) {
    const bytes = await readFile(join(dir, "h2", name));
    for (const needle of [marker, "hunter2", "Ångström", "vault_entries", "secrets", "alpha-name", "studio"])
      assert.ok(!bytes.includes(Buffer.from(needle)), `${needle} is readable in ${name}`);
  }
  const second = await openH2(dir, key);
  assert.deepEqual(await second.get("secrets", "alpha-name"), { marker });
  await second.close();
});

test("encrypted H2: a second opener and a wrong key are refused without harming the data", { skip: needsJar }, async t => {
  const dir = await scratch(t), key = generateVaultKey();
  const vault = await openH2(dir, key);
  await vault.put("secrets", "a", 1);
  await assert.rejects(openH2(dir, key), { code: "locked" });
  await vault.close();
  await assert.rejects(openH2(dir, generateVaultKey()), { code: "wrongkey" });
  const again = await openH2(dir, key);
  assert.equal(await again.get("secrets", "a"), 1);
  await again.close();
});

test("encrypted H2: a killed database process is restarted on the next request without losing committed data", { skip: needsJar }, async t => {
  const dir = await scratch(t), directory = await prepareVaultDirectory(join(dir, "h2"), join(dir, "public"));
  const engine = createH2Engine({ directory, jar, java, fileKey: randomBytes(32).toString("base64url"), userKey: randomBytes(32).toString("base64url") });
  const vault = createVault({ master, engine });
  t.after(() => vault.close());
  await vault.put("secrets", "kept", { n: 1 });
  const began = Date.now();
  process.kill(engine.pid(), "SIGKILL");
  await until(() => engine.pid() === undefined);
  assert.deepEqual(await vault.get("secrets", "kept"), { n: 1 });
  assert.ok(Date.now() - began < 20000);
  await vault.close();
  assert.ok(Date.now() - began < 25000);
});

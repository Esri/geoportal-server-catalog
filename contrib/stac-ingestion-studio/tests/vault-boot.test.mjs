import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileDocument } from "../server/document-store.mjs";
import { fileReceipts } from "../server/receipt-store.mjs";
import { fileStore } from "../server/source-registry.mjs";
import { createStorageKeys } from "../server/storage-keys.mjs";
import { openConfiguredVault } from "../server/vault.mjs";

const jar = process.env.STUDIO_TEST_H2_JAR;
const skip = !jar && "set STUDIO_TEST_H2_JAR to boot Studio against H2";
const server = fileURLToPath(new URL("../server.mjs", import.meta.url));
const sig = "Ym9vdC10ZXN0LXNlY3JldA";
const credential = { kind: "azure", sasToken: `sv=2024-11-04&ss=b&srt=co&sp=rl&se=2030-01-01T00:00:00Z&sig=${sig}` };
const exists = path => stat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });

// An installation as an earlier release left it, written by that release's own code.
async function installation(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "studio-boot-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const at = name => join(base, name);
  await mkdir(at("dist"));
  await writeFile(at("dist/index.html"), "<!doctype html><title>Studio</title>");
  await mkdir(at("h2"), { mode: 0o700 });
  await chmod(at("h2"), 0o700);
  const storage = await createStorageKeys(at(".studio-storage-keys.json"));
  await storage.set("alice", "scope-a", credential);
  await writeFile(at(".studio-imagery-links.key"), randomBytes(32), { mode: 0o600 });
  await fileDocument(at(".studio-geoportal-destinations.json")).write([{ id: "saved", label: "Saved destination",
    target: "https://geo.example.test/geoportal", addedBy: "alice", addedAt: "2026-01-02T03:04:05.000Z" }]);
  await fileReceipts(at(".studio-publish")).create({ id: randomUUID(), state: "completed" });
  await fileStore(at(".studio-registered-sources")).write(createHash("sha256").update("alice").digest("hex"),
    [{ id: "r1", name: "Public", kind: "stac", location: "https://stac.example.test/catalog.json", assetBase: "https://stac.example.test/", owner: "alice" }]);
  const legacy = [".studio-storage-keys.json", ".studio-storage-keys.key", ".studio-imagery-links.key", ".studio-geoportal-destinations.json"].map(at);
  const key = randomBytes(32).toString("base64url");
  const env = key => ({ ...process.env, STUDIO_HOST: "127.0.0.1", PORT: "0", STUDIO_PUBLIC_ORIGIN: "https://studio.example.test",
    STUDIO_DIST: at("dist"), STUDIO_H2_DIRECTORY: at("h2"), STUDIO_H2_JAR: jar, STUDIO_VAULT_KEY: key });
  return { base, at, key, env, legacy };
}

function start(fx, key = fx.key, t) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", server], { cwd: fx.base, env: fx.env(key), stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, output: "", closed: once(child, "close") };
  const collect = chunk => { run.output += String(chunk); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  t.after(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await run.closed; });
  run.ready = new Promise((resolve, reject) => {
    const check = () => {
      const match = /STAC Ingestion Studio: http:\/\/127\.0\.0\.1:(\d+)/.exec(run.output);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    };
    child.stdout.on("data", check);
    child.once("close", code => reject(new Error(`Studio exited (${code}) before it was ready:\n${run.output}`)));
  });
  run.ready.catch(() => {});
  return run;
}
async function stop(run) {
  run.child.kill("SIGTERM");
  const [code] = await run.closed;
  return code;
}
async function plaintextIn(directory, needles) {
  const found = [];
  for (const name of await readdir(directory)) {
    const bytes = await readFile(join(directory, name));
    for (const needle of needles) if (bytes.includes(needle)) found.push(`${name} contains ${needle}`);
  }
  return found;
}

test("the first encrypted start moves the old plaintext into H2, serves, and shuts down cleanly", { skip, timeout: 120000 }, async t => {
  const fx = await installation(t);
  const run = start(fx, fx.key, t);
  const origin = await run.ready;
  assert.match(run.output, /Encrypted storage: moved \d+ saved item/);
  assert.match(run.output, /Encrypted storage: on \(key from environment\)/);
  assert.equal((await fetch(origin)).status, 200);
  assert.equal((await fetch(origin + "/api/geoportal/targets")).status, 401, "the API still requires a Studio sign-in");
  assert.equal(await stop(run), 0, "SIGTERM closes the HTTP server and the vault, then exits cleanly");

  for (const file of fx.legacy) assert.equal(await exists(file), false, `${file} was removed after the import`);
  assert.equal(await exists(fx.at("h2/vault.mv.db")), true);
  assert.deepEqual(await plaintextIn(fx.at("h2"), [sig, "geo.example.test", "Saved destination", "stac.example.test"]), [],
    "nothing readable reaches the H2 files");

  const vault = await openConfiguredVault({ env: fx.env(fx.key), publicDirectory: fx.at("dist") });
  try {
    assert.deepEqual((await createStorageKeys(undefined, { vault })).get("alice", "scope-a"), credential);
    const destinations = await vault.get("geoportal", "destinations");
    assert.equal(destinations[0].target, "https://geo.example.test/geoportal");
    assert.equal((await vault.list("receipts")).length, 1);
    assert.equal((await vault.list("registered_sources")).length, 1);
    assert.equal((await vault.get("migration", "legacy_import")).kept.length, 0);
  } finally { await vault.close(); }
});

test("a later start skips the import and ignores a stale plaintext file that reappears", { skip, timeout: 120000 }, async t => {
  const fx = await installation(t);
  const first = start(fx, fx.key, t);
  await first.ready;
  assert.equal(await stop(first), 0);

  const stale = fx.at(".studio-geoportal-destinations.json"), text = JSON.stringify([{ id: "stale", label: "Stale", target: "https://stale.example.test/geoportal" }]);
  await writeFile(stale, text);
  const second = start(fx, fx.key, t);
  await second.ready;
  assert.doesNotMatch(second.output, /Encrypted storage: moved/);
  assert.match(second.output, /Encrypted storage: on/);
  assert.equal(await stop(second), 0);
  assert.equal(await readFile(stale, "utf8"), text, "the stale file is neither read nor changed");

  const vault = await openConfiguredVault({ env: fx.env(fx.key), publicDirectory: fx.at("dist") });
  try { assert.equal((await vault.get("geoportal", "destinations"))[0].id, "saved"); }
  finally { await vault.close(); }
});

test("a wrong key refuses to start without revealing either key, and the right key still opens the data", { skip, timeout: 120000 }, async t => {
  const fx = await installation(t);
  const first = start(fx, fx.key, t);
  await first.ready;
  assert.equal(await stop(first), 0);

  const wrong = randomBytes(32).toString("base64url");
  const refused = start(fx, wrong, t);
  await assert.rejects(refused.ready, /exited \(1\)/);
  assert.ok(!refused.output.includes(wrong) && !refused.output.includes(fx.key), "no key appears in the failure output");
  assert.doesNotMatch(refused.output, /STAC Ingestion Studio: http/);

  const again = start(fx, fx.key, t);
  await again.ready;
  assert.equal(await stop(again), 0);
});

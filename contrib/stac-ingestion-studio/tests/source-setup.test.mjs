import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { mkdtemp, mkdir, realpath, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32, posix, sep } from "node:path";
import { canonicalFolder, folderRelative, sameFolder } from "../server/source-paths.mjs";
import { createSourceWorker } from "../server/source-worker.mjs";
import { createSourceSetup } from "../server/source-setup.mjs";
import { createSources, validateSourceConfig, SourceError } from "../server/sources.mjs";
import { vaultDocument } from "../server/document-store.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { randomBytes } from "node:crypto";

test("folder boundaries support macOS/Linux, Windows drives and UNC without cross-root or traversal access", () => {
  for (const [paths, root, child] of [
    [posix, "/srv/imagery", "/srv/imagery/area one/tile"],
    [posix, "/", "/area one/tile"],
    [win32, "C:\\Imagery", "C:\\Imagery\\area one\\tile"],
    [win32, "\\\\nas\\share\\imagery", "\\\\nas\\share\\imagery\\area one\\tile"]
  ]) {
    assert.equal(canonicalFolder(root, paths), true);
    assert.equal(folderRelative(root, child, paths), "area one/tile");
    assert.equal(folderRelative(root, root, paths), "");
    if (root !== "/") assert.equal(folderRelative(root, root + "-outside", paths), null);
    assert.equal(folderRelative(root, child + paths.sep + "..", paths), null);
  }
  for (const invalid of ["C:relative", "\\\\?\\C:\\imagery", "\\\\.\\C:\\imagery", "relative", "C:\\imagery\\.."])
    assert.equal(canonicalFolder(invalid, win32), false);
  assert.equal(folderRelative("C:\\Imagery", "D:\\Imagery", win32), null);
  assert.equal(folderRelative("\\\\nas\\one\\imagery", "\\\\nas\\two\\imagery", win32), null);
  assert.equal(canonicalFolder("C:\\Imagery", posix), false, "Host paths are not silently reinterpreted in Linux containers");
});

test("a folder passes the symlink check when Windows reports its letter case differently, and fails when the real path moved", () => {
  for (const [paths, configured, reported] of [
    [win32, "c:\\imagery", "C:\\Imagery"],
    [win32, "\\\\nas\\share\\Area", "\\\\NAS\\Share\\area"],
    [posix, "/srv/imagery", "/srv/imagery"],
  ]) assert.equal(sameFolder(configured, reported, paths), true, `${configured} is ${reported}`);
  for (const [paths, configured, reported] of [
    [win32, "C:\\Imagery", "C:\\Imagery\\sub"],
    [win32, "C:\\Imagery\\sub", "C:\\Imagery"],
    [win32, "C:\\Imagery", "C:\\Imagery-other"],
    [win32, "C:\\Imagery", "D:\\Imagery"],
    [win32, "Z:\\imagery", "\\\\nas\\share\\imagery"],
    [win32, "C:/Imagery", "C:\\Imagery"],
    [posix, "/srv/Imagery", "/srv/imagery"],
    [posix, "/srv/imagery", "/mnt/real/imagery"],
  ]) assert.equal(sameFolder(configured, reported, paths), false, `${configured} is not ${reported}`);
});

test("worker preserves the original filename through Docker without binding a daemon-host path", async () => {
  const calls = [];
  const run = async (command, args, options) => {
    assert.equal(command, "docker"); assert.equal(options.windowsHide, true);
    calls.push(args);
    return { stdout: args[0] === "start" ? '{"version":1}' : args[0] === "inspect" ? "0\n" : "fixture" };
  };
  const worker = createSourceWorker("fixture:1", run);
  assert.deepEqual(await worker.extract("/runtime/private folder/source.jpg", false,
    "2026-03-05T04:33:31.830475_filename.jpg", "UTC"), { version: 1 });
  const create = calls[0];
  assert.ok(create.includes("--read-only")); assert.ok(create.includes("never")); assert.ok(create.includes("/input"));
  assert.ok(!create.includes("--mount"));
  assert.deepEqual(calls[1].slice(0, 2), ["cp", "/runtime/private folder/source.jpg"]);
  assert.match(calls[1][2], /^stac-extract-[a-f0-9-]+:\/input\/source.jpg$/);
  assert.deepEqual(create.slice(create.indexOf("/app/extract.py") + 1,
    create.indexOf("/app/extract.py") + 3),
  ["/input/source.jpg", "2026-03-05T04:33:31.830475_filename.jpg"]);
  assert.equal(create[create.indexOf("/app/extract.py") + 3], "UTC");
  await assert.rejects(worker.extract("/runtime/source.jpg", false, "source.jpg", "local"),
    /Filename timezone must be UTC/);
  assert.deepEqual(calls.at(-1).slice(0, 3), ["rm", "--force", "--volumes"]);
  calls.length = 0;
  await worker.extract("/runtime/package", true);
  assert.equal(calls[1][1], "/runtime/package" + sep + ".");
});

test("worker cleanup runs after copy, extraction, parse and timeout failures; cleanup failure is not success", async () => {
  for (const failure of ["create", "cp", "start", "json", "inspect", "rm"]) {
    const calls = [];
    const worker = createSourceWorker("fixture:1", async (_, args) => {
      calls.push(args[0]);
      if (args[0] === failure) throw new Error("fixture timeout");
      return { stdout: args[0] === "start" ? failure === "json" ? "not json" : '{"version":1}' : "0" };
    });
    await assert.rejects(worker.extract("/runtime/photo.jpg"));
    assert.equal(calls.at(-1), "rm");
  }
});

async function fixture(t, { configured = true, checkWorker = async () => {}, store } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "studio-source-setup-")));
  const root = join(directory, "imagery"), publicDirectory = join(directory, "public"), file = join(directory, "grants.json");
  await mkdir(root); await mkdir(publicDirectory);
  await writeFile(join(root, "photo.jpg"), "test");
  const config = configured ? validateSourceConfig({ image: "fixture:1", roots: [], folders: [
    { id: "imagery", label: "Approved imagery", location: root, assetBase: "https://imagery.example.test/aerial/" }
  ] }) : null;
  const sources = createSources(config);
  const options = { sources, file, publicDirectory, checkWorker, store,
    targets: () => [{ id: "local", target: "https://geoportal.example.test/geoportal" }, { id: "other", target: "https://other.example.test/geoportal" }],
    identity: { async authorize(req, owner) {
      assert.equal(owner, true);
      if (req.headers.origin !== "https://studio.example.test" || req.headers["x-studio-csrf"] !== "fixture-csrf")
        throw new SourceError(403, "Invalid Studio request token or origin.");
      if (req.headers["x-fixture-owner"] !== "yes") throw new SourceError(403, "Only the Studio operator can change shared connections.");
    } }
  };
  const setup = await createSourceSetup(config, options);
  const server = createServer((req, res) => setup.handle(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true }); });
  const request = async (action, data = {}, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/source-setup/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json", "Origin": "https://studio.example.test",
        "X-Studio-CSRF": "fixture-csrf", "X-Fixture-Owner": "yes", ...headers }, body: JSON.stringify(data)
    });
    return { status: response.status, body: await response.json() };
  };
  return { request, config, sources, options, directory, file, root, publicDirectory };
}
const grant = { folderId: "imagery", targetId: "local", users: ["tester"], confirm: true };

test("administrator saves approved access persistently, lists actual imagery and revokes without changing source files", async t => {
  let probes = 0;
  const f = await fixture(t, { checkWorker: async () => { probes++; } });
  assert.deepEqual(f.sources.roots("tester", "local"), { roots: [] });
  assert.equal((await f.request("status")).body.folders.length, 1);
  assert.equal((await f.request("save", grant)).status, 200);
  assert.equal(probes, 1);
  assert.equal(f.sources.roots("tester", "local").roots.length, 1);
  assert.equal(f.sources.roots("tester", "local").roots[0].label, "Approved imagery");
  assert.equal(f.sources.roots("tester", "other").roots.length, 0);
  assert.equal(f.sources.roots("outsider", "local").roots.length, 0);
  const listing = await f.sources.list({ kind: "server", location: f.root }, "tester", "local");
  assert.equal(listing.files[0].path, "photo.jpg");
  const restarted = createSources(f.config);
  await createSourceSetup(f.config, { ...f.options, sources: restarted });
  assert.deepEqual(restarted.roots("tester", "local"), f.sources.roots("tester", "local"));
  assert.equal((await f.request("save", { ...grant, users: ["replacement"] })).status, 200);
  assert.equal(f.sources.roots("tester", "local").roots.length, 0);
  assert.equal(f.sources.roots("replacement", "local").roots.length, 1);
  assert.equal((await f.request("remove", grant)).status, 200);
  assert.equal(f.sources.roots("replacement", "local").roots.length, 0);
  assert.deepEqual(await readdir(f.root), ["photo.jpg"]);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).grants, []);
});

test("storage setup rejects non-owners, missing confirmation, arbitrary folders, unknown targets and malformed users", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("status", {}, { "X-Fixture-Owner": "no" })).status, 403);
  assert.equal((await f.request("save", grant, { "X-Studio-CSRF": "" })).status, 403);
  assert.equal((await f.request("save", grant, { Origin: "https://other.example.test" })).status, 403);
  for (const input of [{ ...grant, confirm: false }, { ...grant, folderId: f.directory },
    { ...grant, targetId: "unconfigured" }, { ...grant, users: [] }, { ...grant, users: ["a", "a"] },
    { ...grant, users: [" bad"] }])
    assert.equal((await f.request("save", input)).status, 400);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
});

test("missing deployment or worker produces setup errors, never persisted connected-looking settings", async t => {
  const disabled = await fixture(t, { configured: false });
  assert.equal((await disabled.request("status")).body.enabled, false);
  assert.equal((await disabled.request("save", grant)).status, 503);
  const f = await fixture(t, { checkWorker: async () => { throw new Error("fixture worker unavailable"); } });
  assert.equal((await f.request("check", { folderId: "imagery" })).status, 503);
  assert.equal((await f.request("save", grant)).status, 503);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  await rm(f.root, { recursive: true });
  assert.match((await f.request("save", grant)).body.error, /cannot open/);
});

test("source setup serializes probes and concurrent saves", async t => {
  let finish;
  const held = new Promise(resolve => { finish = resolve; });
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { checkWorker: async () => { entered(); await held; } });
  const pending = f.request("save", grant);
  await ready;
  assert.equal((await f.request("check", { folderId: "imagery" })).status, 409);
  assert.equal((await f.request("save", grant)).status, 409);
  finish();
  assert.equal((await pending).status, 200);
});

test("active extraction blocks grant persistence and saving blocks new extraction", async t => {
  const f = await fixture(t);
  let finish, entered;
  const held = new Promise(resolve => { finish = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  const sources = createSources(f.config, { directory: join(f.directory, "staging"),
    worker: async () => { entered(); await held; throw new Error("fixture reader stopped"); } });
  const extracting = assert.rejects(sources.extract({ path: "test.jpg", size: 4, consent: true },
    "tester", "local", Readable.from([Buffer.from("test")])), /fixture reader stopped/);
  await ready;
  let persisted = false;
  await assert.rejects(sources.configureRoots([], async () => { persisted = true; }), /active extraction/);
  assert.equal(persisted, false);
  finish(); await extracting;
  let saved;
  const saving = sources.configureRoots([], () => new Promise(resolve => { saved = resolve; }));
  await assert.rejects(sources.extract({ path: "test.jpg", size: 4, consent: true },
    "tester", "local", Readable.from([Buffer.from("test")])), /settings are being saved/);
  saved(); await saving;
});

test("failed persistence never activates grants and releases the setup lock for recovery", async t => {
  const f = await fixture(t);
  await mkdir(f.file);
  assert.equal((await f.request("save", grant)).status, 500);
  assert.deepEqual(f.sources.roots("tester", "local"), { roots: [] });
  await rm(f.file, { recursive: true });
  assert.equal((await f.request("save", grant)).status, 200);
  assert.equal(f.sources.roots("tester", "local").roots.length, 1);
});

test("saved access cannot silently migrate to a new folder, hosting mapping, destination, or public settings file", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("save", grant)).status, 200);
  const changed = { ...f.config, folders: [{ ...f.config.folders[0], location: f.directory }] };
  await assert.rejects(createSourceSetup(changed, f.options), /no longer matches/);
  await assert.doesNotReject(createSourceSetup({ ...f.config, folders: [{ ...f.config.folders[0], label: "Renamed" }] }, f.options));
  await assert.rejects(createSourceSetup(f.config, { ...f.options, targets: () => [{ id: "local", target: "https://changed.example.test" }] }), /no longer matches/);
  await assert.rejects(createSourceSetup(f.config, { ...f.options, file: join(f.publicDirectory, "settings.json") }), /outside the public/);
});

test("vault-backed access rules are sealed, survive a restart and never touch a settings file", async t => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const store = vaultDocument(vault, "source_connections");
  const f = await fixture(t, { store });
  assert.equal((await f.request("save", grant)).status, 200);
  const sealed = await engine.get("source_connections", "document");
  assert.match(sealed, /^v1\./);
  assert.ok(!sealed.includes("tester") && !sealed.includes("imagery"));
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  const restarted = createSources(f.config);
  await createSourceSetup(f.config, { ...f.options, sources: restarted });
  assert.deepEqual(restarted.roots("tester", "local"), f.sources.roots("tester", "local"));
  assert.equal((await f.request("remove", grant)).status, 200);
  assert.deepEqual(await vault.get("source_connections", "document"), { version: 1, grants: [] });
});

test("a failed vault write never activates access rules and the next save recovers", async t => {
  let failing = true;
  const inner = vaultDocument(createVault({ master: randomBytes(32), engine: createMemoryEngine() }), "source_connections");
  const store = { read: () => inner.read(), write: async value => {
    if (failing) throw new Error("vault unavailable");
    return inner.write(value);
  } };
  const f = await fixture(t, { store });
  assert.equal((await f.request("save", grant)).status, 500);
  assert.deepEqual(f.sources.roots("tester", "local"), { roots: [] });
  failing = false;
  assert.equal((await f.request("save", grant)).status, 200);
  assert.equal(f.sources.roots("tester", "local").roots.length, 1);
});

test("the vault replaces the public-directory file check, and a stored document is still validated", async t => {
  const store = vaultDocument(createVault({ master: randomBytes(32), engine: createMemoryEngine() }), "source_connections");
  const f = await fixture(t, { store });
  await assert.doesNotReject(createSourceSetup(f.config, { ...f.options, file: join(f.publicDirectory, "settings.json") }));
  assert.deepEqual(await readdir(f.publicDirectory), []);
  await store.write({ version: 2, grants: [] });
  await assert.rejects(createSourceSetup(f.config, f.options), /Invalid saved source access settings/);
});

test("actual Docker worker probe and extraction use copied input and clean their temporary resources", {
  skip: process.env.STUDIO_TEST_EXTRACTOR !== "1", timeout: 180000
}, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "studio-portable-worker-")));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, "pixel.png");
  await writeFile(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQiJoGAAGWAQl3aPEZAAAAAElFTkSuQmCC", "base64"));
  const worker = createSourceWorker(process.env.STUDIO_TEST_EXTRACTOR_IMAGE || "stac-studio-extractor:1");
  await worker.check();
  const result = await worker.extract(file);
  assert.equal(result.version, 1);
  assert.equal(result.category, "photo");
  assert.equal(result.geometry, null);
});

test("containerized Studio starts with persistent private state, serves storage setup and protects its API", {
  skip: process.env.STUDIO_TEST_CONTAINER !== "1", timeout: 30000
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-container-start-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    cwd: directory, env: { ...process.env, STUDIO_HOST: "127.0.0.1", PORT: "0",
      STUDIO_PUBLIC_ORIGIN: "https://studio.example.test" }, stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = once(child, "close");
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed; await rm(directory, { recursive: true }); });
  const port = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Containerized Studio exited before readiness (${code}).`)));
    child.stdout.on("data", chunk => {
      const match = /http:\/\/127.0.0.1:(\d+)/.exec(String(chunk));
      if (match) resolve(match[1]);
    });
    child.stderr.resume();
  });
  const origin = `http://127.0.0.1:${port}`;
  const html = await fetch(origin);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /source-setup-dialog/);
  const protectedApi = await fetch(origin + "/api/source-setup/status", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://studio.example.test" }, body: "{}"
  });
  assert.equal(protectedApi.status, 401);
  assert.equal((await readdir(directory)).some(file => file.endsWith(".setup-code.json")), true);
});

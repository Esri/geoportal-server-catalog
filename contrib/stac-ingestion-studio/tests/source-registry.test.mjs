import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createSourceRegistry, vaultRegistryStore } from "../server/source-registry.mjs";
import { createCloudSources } from "../server/cloud-sources.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { Readable } from "node:stream";

const accountFile = account => createHash("sha256").update(account).digest("hex") + ".json";
const accountKey = account => createHash("sha256").update(account).digest("hex");

const source = { id: "source-1", name: "Imagery", kind: "s3", location: "s3://imagery-test/root/", assetBase: "https://example.test/root/" };
test("registry API requires Studio authorization and CSRF and uses only the server-verified organization/account", async () => {
  let calls = 0, denied = false;
  const handler = createCloudSources({
    identity: { async authorize(req) {
      if (denied) throw Object.assign(new Error("Sign in required."), { status: 401 });
      req.studioAccount = { key: "verified-org:verified-user" };
      return { username: "verified-user", csrf: "csrf" };
    } },
    registry: { async operate(account, input) { calls++; assert.equal(account, "verified-org:verified-user"); assert.equal(input.operation, "list"); return { sources: [] }; } }
  });
  async function request(csrf) {
    const req = Readable.from([Buffer.from(JSON.stringify({ operation: "list" }))]);
    req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": csrf };
    let status, body;
    await handler(req, { writeHead(value) { status = value; }, end(value) { body = JSON.parse(value); } }, new URL("https://example.test/api/sources/registry"));
    return { status, body };
  }
  assert.equal((await request("wrong")).status, 403);
  assert.equal(calls, 0);
  assert.deepEqual(await request("csrf"), { status: 200, body: { sources: [] } });
  denied = true;
  assert.equal((await request("csrf")).status, 401);
  assert.equal(calls, 1);
});
test("source registrations persist across devices and restarts, isolate organizations and users, and delete without touching storage", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = createSourceRegistry(directory);
  await registry.operate("org:user", { operation: "upsert", source });
  assert.deepEqual(await createSourceRegistry(directory).operate("org:user", { operation: "list" }), { sources: [source] });
  for (const account of ["other-org:user", "org:other-user"]) {
    assert.deepEqual(await registry.operate(account, { operation: "list" }), { sources: [] });
  }
  await registry.operate("org:user", { operation: "upsert", source: { ...source, id: "another-browser", name: "Updated" } });
  const saved = await registry.operate("org:user", { operation: "list" });
  assert.equal(saved.sources.length, 1);
  assert.equal(saved.sources[0].id, source.id);
  assert.equal(saved.sources[0].name, "Updated");
  await registry.operate("org:user", { operation: "delete", id: source.id });
  assert.deepEqual(await registry.operate("org:user", { operation: "list" }), { sources: [] });
});

test("registry rejects secret-bearing registrations, invalid operations and corrupt saved state; concurrent writes retain both registrations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = createSourceRegistry(directory);
  for (const change of [{ credential: "secret" }, { inventory: [] }, { kind: "device" }, { location: "s3://test/root?secret=1" }]) {
    await assert.rejects(registry.operate("org:user", { operation: "upsert", source: { ...source, ...change } }));
  }
  await assert.rejects(registry.operate("org:user", { operation: "list", id: "unexpected" }));
  await Promise.all([registry.operate("org:user", { operation: "upsert", source }),
    registry.operate("org:user", { operation: "upsert", source: { ...source, id: "source-2", location: "s3://imagery-test/second/" } })]);
  assert.equal((await registry.operate("org:user", { operation: "list" })).sources.length, 2);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.ok(!(await readFile(join(directory, files[0]), "utf8")).includes("inventory"));
  await writeFile(join(directory, files[0]), "corrupt");
  await assert.rejects(registry.operate("org:user", { operation: "list" }), /could not be read/);
});

test("static STAC catalogs register once per URL and reject non-HTTPS, credentialed or token-bearing locations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = createSourceRegistry(directory);
  const catalog = { id: "catalog-1", name: "Survey catalog", kind: "stac", location: "https://catalog.example.test/stac/", assetBase: "" };
  await registry.operate("org:user", { operation: "upsert", source: catalog });
  assert.deepEqual(await createSourceRegistry(directory).operate("org:user", { operation: "list" }), { sources: [catalog] });
  const renamed = await registry.operate("org:user", { operation: "upsert", source: { ...catalog, id: "another-browser", name: "Renamed" } });
  assert.deepEqual(renamed.sources.map(({ id, name }) => [id, name]), [["catalog-1", "Renamed"]]);
  for (const location of ["http://catalog.example.test/stac", "https://reader:secret@catalog.example.test/stac",
    "https://catalog.example.test/stac?token=1", "catalog.example.test/stac"])
    await assert.rejects(registry.operate("org:user", { operation: "upsert", source: { ...catalog, id: "unsafe", location } }));
  assert.equal((await registry.operate("org:user", { operation: "list" })).sources.length, 1);
});

const second = { ...source, id: "source-2", name: "Second imagery", location: "s3://second-imagery/root/" };
test("registrations record who saved them and when, while personal lists keep their metadata-only shape", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-10T08:00:00.000Z");
  const registry = createSourceRegistry(directory, { now: () => clock });
  assert.deepEqual(await registry.operate("org:jane", { operation: "upsert", source }, { username: "jane" }), { sources: [source] });
  clock += 60000;
  await registry.operate("org:jane", { operation: "upsert", source: { ...source, name: "Renamed" } }, { username: "jane" });
  const [stored] = JSON.parse(await readFile(join(directory, accountFile("org:jane")), "utf8"));
  assert.deepEqual([stored.owner, stored.addedAt, stored.updatedAt], ["jane", "2026-12-10T08:00:00.000Z", "2026-12-10T08:01:00.000Z"]);
  assert.deepEqual(await registry.operate("org:jane", { operation: "list" }, { username: "jane" }), { sources: [{ ...source, name: "Renamed" }] });
  assert.deepEqual(await registry.operate("org:jane", { operation: "upsert", source: { ...source, owner: "omar" } }, { username: "jane" }).catch(error => error.status), 400,
    "a client cannot choose the owner");
});

test("administrators list every account's registrations with their owners and nothing private", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = createSourceRegistry(directory, { now: () => Date.parse("2026-12-10T08:00:00.000Z") });
  await registry.operate("org:omar", { operation: "upsert", source: second }, { username: "omar" });
  await registry.operate("org:jane", { operation: "upsert", source }, { username: "jane" });
  const everything = await registry.all("org:jane");
  assert.deepEqual(everything.sources.map(({ owner, name, mine }) => [owner, name, mine]),
    [["jane", "Imagery", true], ["omar", "Second imagery", false]]);
  assert.equal(everything.unreadable, 0);
  for (const entry of everything.sources)
    assert.deepEqual(Object.keys(entry).sort(), ["addedAt", "kind", "location", "mine", "name", "owner", "updatedAt"]);
  const text = JSON.stringify(everything);
  for (const private_ of ["org:", accountFile("org:jane"), accountFile("org:omar"), source.assetBase])
    assert.ok(!text.includes(private_), `${private_} stays private`);
  assert.deepEqual((await registry.operate("org:omar", { operation: "list" }, { username: "omar" })).sources, [second],
    "other accounts still only list their own");
});

test("registrations saved before owners were recorded show as unowned until their account lists them", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, accountFile("org:old")), JSON.stringify([source]));
  const registry = createSourceRegistry(directory);
  assert.deepEqual((await registry.all("org:admin")).sources.map(({ owner, mine }) => [owner, mine]), [[null, false]]);
  assert.deepEqual(await registry.operate("org:old", { operation: "list" }, { username: "old" }), { sources: [source] });
  assert.deepEqual((await registry.all("org:admin")).sources.map(({ owner }) => owner), ["old"]);
  assert.deepEqual(await registry.operate("org:old", { operation: "list" }, { username: "someone-else" }), { sources: [source] });
  assert.deepEqual((await registry.all("org:admin")).sources.map(({ owner }) => owner), ["old"], "an owner, once recorded, does not change");
});

test("one unreadable account list does not hide the others from administrators", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = createSourceRegistry(directory);
  await registry.operate("org:jane", { operation: "upsert", source }, { username: "jane" });
  await writeFile(join(directory, accountFile("org:broken")), "corrupt");
  await writeFile(join(directory, accountFile("org:jane") + ".leftover.tmp"), "[]");
  const result = await registry.all("org:jane");
  assert.deepEqual([result.sources.length, result.unreadable], [1, 1]);
});

test("registrations in the encrypted vault are sealed, survive a restart and keep accounts apart for administrators", async () => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const registry = createSourceRegistry(undefined, { store: vaultRegistryStore(vault) });
  const omar = { ...source, id: "source-2", name: "Omar imagery", location: "s3://omar-bucket/root/" };
  await registry.operate("org:jane", { operation: "upsert", source }, { username: "jane" });
  await registry.operate("org:omar", { operation: "upsert", source: omar }, { username: "omar" });
  assert.deepEqual((await vault.list("registered_sources")).sort(), [accountKey("org:jane"), accountKey("org:omar")].sort());
  for (const key of await vault.list("registered_sources")) {
    const sealed = await engine.get("registered_sources", key);
    assert.match(sealed, /^v1\./);
    assert.ok(!/imagery-test|omar-bucket|jane|omar/i.test(sealed), "no source detail or username is readable at rest");
  }
  const restarted = createSourceRegistry(undefined, { store: vaultRegistryStore(vault) });
  assert.deepEqual((await restarted.operate("org:jane", { operation: "list" }, { username: "jane" })).sources, [source]);
  assert.deepEqual((await restarted.all("org:jane")).sources.map(({ owner, mine }) => [owner, mine]), [["jane", true], ["omar", false]]);
  await restarted.operate("org:jane", { operation: "delete", id: source.id });
  assert.deepEqual((await restarted.operate("org:jane", { operation: "list" })).sources, []);
});

test("a damaged vault row is counted as unreadable and never hides the other accounts", async () => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const registry = createSourceRegistry(undefined, { store: vaultRegistryStore(vault) });
  await registry.operate("org:jane", { operation: "upsert", source }, { username: "jane" });
  await registry.operate("org:omar", { operation: "upsert", source: { ...source, id: "source-2", location: "s3://omar-bucket/root/" } }, { username: "omar" });
  await engine.put("registered_sources", accountKey("org:omar"), await engine.get("registered_sources", accountKey("org:omar")) + "x");
  await vault.put("registered_sources", "not-an-account-key", [source]);
  const result = await registry.all("org:jane");
  assert.deepEqual([result.sources.map(({ owner }) => owner), result.unreadable], [["jane"], 1],
    "only account-key rows are lists; the damaged one is counted");
  await assert.rejects(registry.operate("org:omar", { operation: "list" }), /could not be read/i);
});

function cloudRequest(handler, body, csrf = "csrf") {
  return new Promise(async resolve => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": csrf };
    let status;
    await handler(req, { writeHead(value) { status = value; }, end(value) { resolve({ status, body: JSON.parse(value) }); } },
      new URL("https://example.test/api/sources/registry"));
  });
}
test("only administrators, checked live, can list every account's registrations; owners come from the verified session", async () => {
  let admin = false;
  const calls = [], requirements = [];
  const denial = "Only Studio administrators can see every account's registered sources.";
  const handler = createCloudSources({
    identity: { async authorize(req, requirement, message) {
      requirements.push(requirement);
      req.studioAccount = { key: "org:jane", username: "jane" };
      if (requirement === "admin" && !admin) throw Object.assign(new Error(message), { status: 403 });
      return { username: "jane", csrf: "csrf" };
    } },
    registry: {
      async operate(account, input, context) { calls.push(["operate", account, input.operation, context.username]); return { sources: [] }; },
      async all(account) { calls.push(["all", account]); return { sources: [], unreadable: 0 }; }
    }
  });
  assert.equal((await cloudRequest(handler, { operation: "list" })).status, 200);
  assert.deepEqual(calls, [["operate", "org:jane", "list", "jane"]]);
  assert.deepEqual(await cloudRequest(handler, { operation: "list-all" }), { status: 403, body: { error: denial } });
  assert.equal(calls.length, 1, "a refused account never reaches the registry");
  assert.equal((await cloudRequest(handler, { operation: "list-all", id: "x" }, "csrf")).status, 400);
  admin = true;
  assert.deepEqual(await cloudRequest(handler, { operation: "list-all" }), { status: 200, body: { sources: [], unreadable: 0 } });
  assert.deepEqual(calls.at(-1), ["all", "org:jane"]);
  assert.ok(requirements.filter(value => value === "admin").length >= 2, "every list-all request is checked against live administrator status");
  assert.equal((await cloudRequest(handler, { operation: "list-all" }, "wrong")).status, 403, "the CSRF check still applies");
});

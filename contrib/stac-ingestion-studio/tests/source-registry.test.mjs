import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSourceRegistry } from "../server/source-registry.mjs";
import { createCloudSources } from "../server/cloud-sources.mjs";
import { Readable } from "node:stream";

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

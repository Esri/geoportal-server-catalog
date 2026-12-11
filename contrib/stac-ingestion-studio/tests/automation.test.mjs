import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAutomation, validateAutomationConfig, assertCoverage, digest } from "../server/automation.mjs";
import { discoverStac } from "../server/sync-sources.mjs";
import { buildItem, manualDraft, importItems } from "../src/domain.ts";
import { isoMetadata } from "../src/iso-metadata.ts";

function item(id = "scene") {
  return buildItem({ ...manualDraft(), id, title: id, href: `https://imagery.example.test/${id}.tif`,
    bbox: [4, 52, 5, 53], datetime: "2024-06-08T10:46:31Z" }, "original");
}
function configuration() {
  return validateAutomationConfig({ workflows: [{
    id: "automatic-pilot", label: "Pilot", targetId: "local", owner: "publisher",
    usernameEnv: "SYNC_USER", passwordEnv: "SYNC_PASSWORD", intervalMinutes: 5, settleSeconds: 60, maxItemsPerRun: 2,
    source: { kind: "stac", url: "https://stac.example.test/v1/search", allowedRoots: ["https://stac.example.test/v1/"] },
    collection: { type: "Collection", stac_version: "1.1.0", id: "automatic-pilot", title: "Pilot", description: "Reviewed pilot",
      license: "other", providers: [], extent: { spatial: { bbox: [[3, 51, 6, 54]] }, temporal: { interval: [[null, null]] } }, }
  }] }, [{ id: "local" }]);
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "studio-automation-test-"));
  let time = Date.now(), records = [], writes = [], reads = 0;
  const config = configuration();
  const dependencies = { directory, env: { SYNC_USER: "publisher", SYNC_PASSWORD: "synthetic-password" },
    now: () => time, identity: async () => "publisher",
    discover: async () => ({ records, diagnostics: [] }),
    publish: async (w, value, id) => { writes.push({ value, id }); return { state: "completed" }; },
    reconcile: async () => { reads++; return { state: "completed" }; }, ...options };
  let engine = await createAutomation(config, dependencies);
  t.after(async () => { await engine.close(); await rm(directory, { recursive: true }); });
  return { config, dependencies, directory, get engine() { return engine; },
    set records(value) { records = value; }, writes, get reads() { return reads; },
    advance: () => { time += 300000; }, restart: async () => { await engine.close(); engine = await createAutomation(config, dependencies); },
    status: () => engine.status("publisher", "local")[0],
    enable: () => engine.setEnabled("automatic-pilot", true, "publisher", "local", true) };
}
const record = (key = "scene", version = "v1") => ({ key, version, prepare: async () => item(key) });
test("automatic sources need approval, independent runtime credentials and matching owner", async t => {
  const f = await fixture(t);
  f.records = [record()];
  await f.engine.tick();
  assert.equal(f.writes.length, 0);
  await assert.rejects(f.engine.setEnabled("automatic-pilot", true, "publisher", "local", false), /approval/);
  await assert.rejects(f.engine.setEnabled("automatic-pilot", true, "outsider", "local", true), /not available/);
  assert.deepEqual(f.engine.status("outsider", "local"), []);
  await f.enable();
  await f.engine.tick();
  assert.equal(f.writes.length, 0, "first observation settles; never publish partial copies");
  f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 1);
});
test("an automatic source's collection is reported as covered whoever owns the source, and only for its own destination", async t => {
  const f = await fixture(t);
  assert.deepEqual(f.engine.status("outsider", "local"), [], "status lists only the account's own sources");
  assert.equal(f.engine.covers("local", "automatic-pilot"), true);
  assert.equal(f.engine.covers("local", "another-collection"), false);
  assert.equal(f.engine.covers("elsewhere", "automatic-pilot"), false);
});
test("new folders/late records appear, restart deduplicates, changed products require review and removals never delete", async t => {
  const f = await fixture(t);
  f.records = [record()];
  await f.enable(); await f.engine.tick(); f.advance(); await f.engine.tick();
  await f.restart(); f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 1);
  f.records = [record("scene", "v2"), record("late-scene")];
  f.advance(); await f.engine.tick(); f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 2);
  assert.ok(f.status().counts.some(c => c.state === "review" && c.count === 1));
  f.records = []; f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 2);
  assert.ok(f.status().counts.some(c => c.state === "published"));
});
test("uncertain writes reconcile without repetition; changed pending copies restart settling", async t => {
  let attempts = 0;
  const f = await fixture(t, { publish: async () => { attempts++; throw new Error("transport loss"); } });
  f.records = [record()]; await f.enable(); await f.engine.tick();
  f.records = [record("scene", "v2")]; f.advance(); await f.engine.tick();
  assert.equal(attempts, 0);
  f.advance(); await f.engine.tick();
  assert.equal(attempts, 1);
  await f.restart(); f.advance(); await f.engine.tick();
  assert.equal(attempts, 1); assert.equal(f.reads, 1);
  assert.equal(f.status().counts[0].state, "published");
});
test("duplicate/incomplete scans fail closed and missing credentials cannot enable", async t => {
  const f = await fixture(t);
  await f.enable(); f.records = [record(), record()]; await f.engine.tick();
  assert.match(f.status().error, /duplicate/);
  assert.equal(f.status().counts.length, 0);
  delete f.dependencies.env.SYNC_PASSWORD;
  await assert.rejects(f.enable(), /credentials/);
  assert.equal(f.status().credentialReady, false);
  await assert.rejects(createAutomation(f.config, f.dependencies), /Another automatic ingestion worker/);
});
test("a same-PID legacy lock is stale across worker instances while a live worker remains exclusive", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-automation-lock-test-"));
  await writeFile(join(directory, "worker.lock"), JSON.stringify({ pid: process.pid, token: "prior-container-instance" }));
  const dependencies = { directory, env: { SYNC_USER: "publisher", SYNC_PASSWORD: "synthetic-password" },
    identity: async () => "publisher", discover: async () => ({ records: [], diagnostics: [] }),
    publish: async () => ({ state: "completed" }), reconcile: async () => ({ state: "completed" }) };
  const engine = await createAutomation(configuration(), dependencies);
  t.after(async () => { await engine.close(); await rm(directory, { recursive: true }); });
  await assert.rejects(createAutomation(configuration(), dependencies), /Another automatic ingestion worker/);
});
test("worker lock is recoverable after its owning process exits", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-automation-crash-test-"));
  const abandoned = new DatabaseSync(join(directory, "worker-lock.sqlite"));
  abandoned.exec("BEGIN IMMEDIATE;");
  abandoned.close();
  const engine = await createAutomation(configuration(), {
    directory, env: { SYNC_USER: "publisher", SYNC_PASSWORD: "synthetic-password" },
    identity: async () => "publisher", discover: async () => ({ records: [], diagnostics: [] }),
    publish: async () => ({ state: "completed" }), reconcile: async () => ({ state: "completed" })
  });
  t.after(async () => { await engine.close(); await rm(directory, { recursive: true }); });
  assert.deepEqual(engine.status("publisher", "local")[0].counts, []);
});
test("pause blocks subsequent scans and metadata failures do not block healthy records", async t => {
  const f = await fixture(t);
  f.records = [{ ...record("bad"), prepare: async () => { throw new Error("missing product metadata"); } }, record("good")];
  await f.enable(); await f.engine.tick(); f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 1); assert.equal(f.writes[0].value.id, "good");
  await f.engine.setEnabled("automatic-pilot", false, "publisher", "local");
  f.records = [record("new")]; f.advance(); await f.engine.tick();
  assert.equal(f.writes.length, 1);
});
test("unreadable uncertain receipts do not block unrelated newly discovered scenes", async t => {
  let attempts = 0;
  const f = await fixture(t, { publish: async () => { attempts++; throw new Error("transport loss"); },
    reconcile: async () => { throw new Error("receipt unavailable"); } });
  f.records = [record()]; await f.enable(); await f.engine.tick(); f.advance(); await f.engine.tick();
  f.records = [record(), record("second")]; f.advance(); await f.engine.tick(); f.advance(); await f.engine.tick();
  assert.equal(attempts, 2, "one attempt per source record, never repeat the uncertain first record");
  assert.ok(f.status().attention.some(record => record.message.includes("Read-back")));
});
test("receipt read-back is bounded, rotates durably and continues after source removal", async t => {
  const attempts = new Map(), checked = [];
  const f = await fixture(t, {
    publish: async (workflow, item, id) => { attempts.set(id, item.id); return { state: "unverified" }; },
    reconcile: async (workflow, id) => { checked.push(attempts.get(id)); return { state: "unverified" }; }
  });
  f.records = ["a", "b", "c", "d", "e"].map(key => record(key));
  await f.enable(); await f.engine.tick();
  for (let scan = 0; scan < 4; scan++) {
    const before = checked.length;
    f.advance(); await f.engine.tick();
    assert.ok(checked.length - before <= 2);
  }
  assert.equal(attempts.size, 5);
  assert.deepEqual(new Set(checked), new Set(["a", "b", "c", "d", "e"]));
  f.records = [];
  f.dependencies.reconcile = async (workflow, id) => { checked.push(attempts.get(id)); return { state: "completed" }; };
  await f.restart(); f.advance(); await f.engine.tick();
  assert.deepEqual(checked.slice(-2), ["b", "c"]);
  assert.ok(f.status().counts.some(c => c.state === "published" && c.count === 2));
  assert.equal(attempts.size, 5, "receipt checks never resubmit missing sources");
});
test("coverage and config validate precise boundaries, IDs and stable credential references", () => {
  const c = configuration(), w = c.workflows[0];
  assert.doesNotThrow(() => assertCoverage(item(), w.collection));
  assert.throws(() => assertCoverage({ ...item(), bbox: [0, 0, 1, 1] }, w.collection), /coverage/);
  w.intervalMinutes = 0;
  assert.throws(() => validateAutomationConfig(c, [{ id: "local" }]), /limits/);
  assert.equal(digest({ b: 2, a: 1 }), digest({ a: 1, b: 2 }));
});
test("STAC APIs preserve product metadata, all band assets and POST pagination without image downloads", async () => {
  const w = configuration().workflows[0], calls = [];
  const first = item("a"); first.properties["processing:level"] = "L2A";
  first.properties.platform = "sentinel-2b";
  first.assets.b02 = { href: "./B02.jp2", type: "image/jp2", roles: ["data"], "eo:bands": [{ name: "B02" }] };
  const result = await discoverStac(w, { fetch: async (url, init) => {
    calls.push({ url, init });
    return Response.json(init.method === "GET" ? { type: "FeatureCollection", features: [first], numberMatched: 2,
      links: [{ rel: "next", href: "./search", method: "POST", body: { token: "page2" } }] }
      : { type: "FeatureCollection", features: [item("b")], numberMatched: 2, links: [] });
  } });
  assert.equal(calls.length, 2); assert.equal(calls[1].init.method, "POST");
  assert.equal(result.records.length, 2, "numberMatched is satisfied across this query's pages");
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.redirect, "error");
  const prepared = await result.records[0].prepare();
  assert.equal(prepared.properties["processing:level"], "L2A");
  assert.equal(prepared.properties["studio:source_id"], "a");
  assert.equal(prepared.assets.b02.href, "https://stac.example.test/v1/B02.jp2");
});
test("STAC numberMatched is checked within each branch, not against cumulative records", async () => {
  const w = configuration().workflows[0];
  await assert.rejects(discoverStac(w, { fetch: async url => {
    const path = new URL(url).pathname;
    if (path.endsWith("/search")) return Response.json({ type: "Catalog", links: [
      { rel: "child", href: "./branch-a" }, { rel: "child", href: "./branch-b" }
    ] });
    const branch = path.endsWith("/branch-a") ? "a" : "b";
    return Response.json({ type: "FeatureCollection", features: [item(`scene-${branch}`)],
      numberMatched: branch === "a" ? 1 : 2, links: [] });
  } }), /returned 1 of 2 matched results; pagination is incomplete/);
});
test("STAC cycles, unapproved next links, truncated results and signed assets are not published", async () => {
  const w = configuration().workflows[0];
  for (const href of ["./search", "https://private.example.test/metadata"]) {
    await assert.rejects(discoverStac(w, { fetch: async () => Response.json({
      type: "FeatureCollection", features: [], links: [{ rel: "next", href }]
    }) }), /cycle|approved/);
  }
  await assert.rejects(discoverStac(w, { fetch: async () => Response.json({
    type: "FeatureCollection", features: [item()], numberMatched: 2, links: []
  }) }), /pagination is incomplete/);
  const raw = item(); raw.assets.data.href += "?sig=never-persist-this";
  const result = await discoverStac(w, { fetch: async () => Response.json(raw) });
  await assert.rejects(result.records[0].prepare(), /credential/);
});
test("acquisition intervals and submillisecond metadata are retained without invented instants", () => {
  const raw = item(); raw.properties.datetime = null;
  raw.properties.start_datetime = "2024-06-08T10:46:31.123456Z";
  raw.properties.end_datetime = "2024-06-08T10:48:31.123456Z";
  const rebuilt = buildItem(importItems(raw, "interval")[0], "interval");
  assert.equal(rebuilt.properties.datetime, null);
  assert.equal(rebuilt.properties.start_datetime, raw.properties.start_datetime);
  assert.ok(isoMetadata(rebuilt).includes(raw.properties.end_datetime));
});

test("user-created automatic sources store an encrypted credential, publish as the verified account and can be removed", async t => {
  const { createStorageKeys } = await import("../server/storage-keys.mjs");
  const directory = await mkdtemp(join(tmpdir(), "studio-automation-user-"));
  t.after(() => rm(directory, { recursive: true }));
  const secrets = await createStorageKeys(join(directory, "credentials.json"));
  let time = Date.now(), records = [];
  const writes = [], seen = [];
  const dependencies = { directory: join(directory, "state"), now: () => time, secrets,
    identity: async (w, auth) => { seen.push(auth.authorization); return "publisher"; },
    credential: async (w, stored) => ({ username: stored.username, authorization: `Bearer ${stored.refresh}`,
      ...(stored.refresh === "first" ? { updated: { ...stored, refresh: "rotated" } } : {}) }),
    validateSource: async w => { if (w.source.location.includes("empty")) throw new Error("no files"); },
    discover: async () => ({ records, diagnostics: [] }),
    publish: async (w, value, id, auth) => { writes.push({ w, value, auth }); return { state: "completed" }; },
    reconcile: async () => ({ state: "completed" }) };
  let engine = await createAutomation(null, dependencies);
  t.after(() => engine.close());
  const input = { action: "create", confirm: true, label: "Blob", intervalMinutes: 60,
    source: { kind: "azure", location: "https://account.blob.core.windows.net/imagery/" },
    collection: { id: "auto-blob", title: "Auto", description: "Automatic", license: "proprietary" } };
  const context = { user: "rami", target: "local", sourceUser: "rami", studioAccount: "org:rami",
    grant: async () => ({ method: "arcgis-refresh", username: "publisher", refresh: "first" }) };
  await assert.rejects(engine.create({ ...input, confirm: false }, context), /Explicit approval/);
  await assert.rejects(engine.create({ ...input, source: { ...input.source, profile: "x" } }, context), /connected Blob/);
  let [w] = await engine.create(input, context);
  assert.equal(w.custom, true); assert.equal(w.enabled, true); assert.equal(w.publisher, "publisher"); assert.equal(w.credentialReady, true);
  assert.deepEqual(engine.status("someone-else", "local"), []);
  await assert.rejects(engine.create(input, context), /dedicated collection/);
  const s3 = (await engine.create({ ...input, label: "Bucket", source: { kind: "s3", location: "s3://bucket/x/" },
    collection: { ...input.collection, id: "auto-s3" } }, context)).find(entry => entry.collectionId === "auto-s3");
  assert.equal(s3.custom, true); assert.equal(s3.location, "s3://bucket/x/");
  await engine.remove(s3.id, "rami", "local");
  assert.equal(secrets.get("rami", `automation:${w.id}`).refresh, "rotated");
  const raw = await import("node:fs/promises").then(fs => fs.readFile(join(directory, "credentials.json"), "utf8"));
  assert.doesNotMatch(raw, /rotated|publisher/);
  await engine.close();
  engine = await createAutomation(null, dependencies);
  [w] = engine.status("rami", "local");
  assert.equal(w.label, "Blob");
  records = [{ key: "a.tif", version: "1", prepare: async () => item("a") }];
  await engine.tick(); time += 400000;
  await engine.setEnabled(w.id, true, "rami", "local", true);
  await engine.tick();
  assert.equal(writes.length, 1); assert.equal(writes[0].auth.authorization, "Bearer rotated");
  assert.equal(writes[0].w.collection.id, "auto-blob");
  await engine.remove(w.id, "rami", "local");
  assert.deepEqual(engine.status("rami", "local"), []);
  assert.equal(secrets.get("rami", `automation:${w.id}`), null);
});

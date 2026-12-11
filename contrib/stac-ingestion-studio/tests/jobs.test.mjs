import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { createJobs } from "../server/jobs.mjs";
import { createJobsApi } from "../server/jobs-api.mjs";
import { createMemoryEngine, createVault, openConfiguredVault } from "../server/vault.mjs";
import { generateVaultKey } from "../server/vault-key.mjs";

const owner = "account-a", stranger = "account-b";
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((good, bad) => { resolve = good; reject = bad; });
  return { promise, resolve, reject };
}
async function settle(jobs, id, who = owner) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (jobs.list(who).find(job => job.id === id)?.state !== "running") return;
    await tick();
  }
  throw new Error("The job never finished.");
}
function recorded(master = randomBytes(32)) {
  const engine = createMemoryEngine(), writes = [];
  const watching = { ...engine, async put(ns, key, value) { writes.push({ ns, key }); return engine.put(ns, key, value); } };
  return { engine, writes, master, vault: createVault({ master, engine: watching }) };
}
const quiet = { sweepMs: 0, log: () => {} };

test("a started job runs in the background and keeps its result for its owner", async () => {
  const jobs = await createJobs(quiet);
  const gate = deferred();
  const started = jobs.start({ owner, kind: "harvest", title: "Read catalog", meta: { url: "https://x.test/c.json", name: "Survey" },
    run: async job => {
      job.progress({ done: 3, unit: "documents", note: "2 items found" });
      await gate.promise;
      return { items: [1, 2] };
    } });
  assert.equal(started.state, "running");
  assert.equal(started.kind, "harvest");
  assert.deepEqual(started.meta, { url: "https://x.test/c.json", name: "Survey" });
  assert.ok(!("owner" in started), "the account key is never handed out");
  assert.deepEqual(jobs.list(owner)[0].progress, { done: 3, unit: "documents", note: "2 items found" });
  await assert.rejects(jobs.result(owner, started.id), { status: 409 });
  gate.resolve();
  await settle(jobs, started.id);
  const [done] = jobs.list(owner);
  assert.equal(done.state, "completed");
  assert.equal(done.hasResult, true);
  assert.ok(done.finishedAt);
  assert.deepEqual(await jobs.result(owner, started.id), { items: [1, 2] });
  await jobs.close();
});

test("one account never sees, reads, cancels or dismisses another account's jobs", async () => {
  const jobs = await createJobs(quiet);
  const gate = deferred();
  const { id } = jobs.start({ owner, kind: "harvest", title: "Mine", run: () => gate.promise });
  assert.deepEqual(jobs.list(stranger), []);
  assert.deepEqual(jobs.poll(stranger, { [id]: 0 }), { jobs: [] });
  for (const act of [() => jobs.result(stranger, id), () => jobs.cancel(stranger, id), () => jobs.dismiss(stranger, id)])
    await assert.rejects(Promise.resolve().then(act), { status: 404 });
  assert.equal(jobs.list(owner)[0].state, "running", "the other account's cancel did nothing");
  gate.resolve({});
  await settle(jobs, id);
  await assert.rejects(jobs.result(stranger, id), { status: 404 });
  await jobs.close();
});

test("events are numbered, capped, and polled after the last one a page has seen", async () => {
  const jobs = await createJobs({ ...quiet, maxEvents: 5, replay: 2 });
  const handle = jobs.begin({ owner, kind: "publish", title: "Publish", total: 10 });
  for (let step = 1; step <= 8; step++) handle.event(step === 8 ? "warning" : "info", `Step ${step}`);
  const [first] = jobs.poll(owner, {}).jobs;
  assert.deepEqual(first.events.map(event => [event.seq, event.message]), [[7, "Step 7"], [8, "Step 8"]],
    "a page that has seen nothing is replayed only the latest events");
  assert.equal(first.events[1].level, "warning");
  assert.equal(first.lastSeq, 8);
  handle.event("info", "Step 9");
  assert.deepEqual(jobs.poll(owner, { [handle.id]: 8 }).jobs[0].events.map(event => event.message), ["Step 9"]);
  assert.deepEqual(jobs.poll(owner, { [handle.id]: 9 }).jobs[0].events, []);
  assert.deepEqual(jobs.poll(owner, { [handle.id]: 0 }).jobs[0].events.map(event => event.message),
    ["Step 5", "Step 6", "Step 7", "Step 8", "Step 9"], "only the newest five are kept");
  handle.event("info", "x".repeat(2000));
  assert.ok(jobs.poll(owner, { [handle.id]: 9 }).jobs[0].events[0].message.length <= 480);
  await jobs.close();
});

test("cancelling aborts the run and ends the job as cancelled, even if the run still returns", async () => {
  const jobs = await createJobs(quiet);
  const aborted = deferred();
  const { id } = jobs.start({ owner, kind: "harvest", title: "Cancel me", run: async job => {
    job.signal.addEventListener("abort", () => aborted.resolve(true));
    await aborted.promise;
    return { late: true };
  } });
  assert.equal(jobs.cancel(owner, id).state, "cancelled");
  assert.equal(await aborted.promise, true, "the run is told to stop");
  await tick(); await tick();
  const [job] = jobs.list(owner);
  assert.equal(job.state, "cancelled", "a late result does not revive it");
  assert.equal(job.hasResult, false);
  await assert.rejects(jobs.result(owner, id), { status: 409 });
  assert.throws(() => jobs.cancel(owner, id), { status: 409 });
  await jobs.close();
});

test("a failed job shows its owner only messages the run marked safe", async () => {
  const jobs = await createJobs(quiet);
  const expected = jobs.start({ owner, kind: "harvest", title: "A", run: async () => {
    throw Object.assign(new Error("The catalog did not answer."), { status: 502 });
  } });
  const unexpected = jobs.start({ owner, kind: "harvest", title: "B", run: async () => { throw new TypeError("/var/secret/path exploded"); } });
  const described = jobs.start({ owner, kind: "harvest", title: "C", describe: () => "Studio could not read that catalog.",
    run: async () => { throw new TypeError("/var/secret/path exploded"); } });
  for (const { id } of [expected, unexpected, described]) await settle(jobs, id);
  const byId = Object.fromEntries(jobs.list(owner).map(job => [job.id, job]));
  assert.equal(byId[expected.id].state, "failed");
  assert.equal(byId[expected.id].outcome, "The catalog did not answer.");
  assert.equal(byId[unexpected.id].outcome, "The background job failed.");
  assert.equal(byId[described.id].outcome, "Studio could not read that catalog.");
  assert.ok(!JSON.stringify(jobs.poll(owner, {})).includes("/var/secret"));
  assert.ok(jobs.poll(owner, {}).jobs.every(job => job.events.at(-1).level === "error"));
  await jobs.close();
});

test("dismissing removes a finished job and refuses one that is still running", async () => {
  const jobs = await createJobs(quiet);
  const gate = deferred();
  const running = jobs.start({ owner, kind: "harvest", title: "Slow", run: () => gate.promise });
  assert.throws(() => jobs.dismiss(owner, running.id), { status: 409 });
  gate.resolve({ ok: true });
  await settle(jobs, running.id);
  jobs.dismiss(owner, running.id);
  assert.deepEqual(jobs.list(owner), []);
  await assert.rejects(jobs.result(owner, running.id), { status: 404 });
  await jobs.close();
});

test("with a vault, finished jobs survive a restart and one that was running comes back interrupted", async () => {
  const { engine, vault, master } = recorded();
  const first = await createJobs({ ...quiet, vault, flushMs: 0 });
  const done = first.start({ owner, kind: "harvest", title: "Finished one", meta: { url: "https://x.test/secret-catalog", name: "Survey" },
    run: async job => { job.event("info", "Halfway."); return { items: ["a"], note: "kept" }; } });
  await settle(first, done.id);
  const stuck = first.start({ owner, kind: "harvest", title: "Cut short", run: () => new Promise(() => {}) });
  await first.flush();
  // No close(): the process died.
  const second = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  const byTitle = Object.fromEntries(second.list(owner).map(job => [job.title, job]));
  assert.equal(byTitle["Finished one"].state, "completed");
  assert.deepEqual(byTitle["Finished one"].meta, { url: "https://x.test/secret-catalog", name: "Survey" });
  assert.deepEqual(await second.result(owner, done.id), { items: ["a"], note: "kept" });
  assert.equal(byTitle["Cut short"].state, "interrupted");
  assert.match(byTitle["Cut short"].outcome, /restart/i);
  assert.ok(second.poll(owner, {}).jobs.find(job => job.id === stuck.id).events.some(event => /restart/i.test(event.message)));
  assert.deepEqual(second.list(stranger), []);
  const third = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  assert.equal(third.list(owner).find(job => job.title === "Cut short").state, "interrupted", "the interruption was saved too");
  for (const ns of ["jobs", "job_results"]) {
    const rows = JSON.stringify((await engine.scan(ns, "", "", 100)).rows);
    for (const needle of ["Finished one", "secret-catalog", "kept", owner]) assert.ok(!rows.includes(needle), `${needle} is readable in ${ns}`);
  }
});

test("a large result is split into rows far below the vault's value limit and read back whole", async () => {
  const { engine, vault, writes, master } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 0, resultChunk: 1024 });
  const big = { items: Array.from({ length: 40 }, (_, index) => ({ id: `item-${index}`, text: "é😀".repeat(200) })) };
  const { id } = jobs.start({ owner, kind: "harvest", title: "Big", run: async () => big });
  await settle(jobs, id);
  await jobs.flush();
  assert.ok(writes.filter(write => write.ns === "job_results").length > 10, "the result was split");
  assert.deepEqual(await jobs.result(owner, id), big);
  const reopened = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  assert.deepEqual(await reopened.result(owner, id), big);
  await createVault({ master, engine }).delete("job_results", `${id}.0003`);
  await assert.rejects(reopened.result(owner, id), { status: 410 }, "a missing part is never read as a short result");
  await jobs.close();
});

test("finished jobs and their results are removed after the retention period, running jobs never", async () => {
  let clock = Date.parse("2026-12-11T10:00:00Z");
  const { vault } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 0, now: () => clock, retentionMs: 3600e3 });
  const done = jobs.start({ owner, kind: "harvest", title: "Old", run: async () => ({ items: [] }) });
  const live = jobs.begin({ owner, kind: "publish", title: "Still running" });
  await settle(jobs, done.id);
  await jobs.flush();
  clock += 3600e3 - 1;
  assert.equal(await jobs.sweep(), 0);
  clock += 2;
  assert.equal(await jobs.sweep(), 1);
  assert.deepEqual(jobs.list(owner).map(job => job.title), ["Still running"]);
  assert.deepEqual(await vault.list("jobs"), [live.id]);
  assert.deepEqual(await vault.list("job_results"), []);
  clock += 10 * 3600e3;
  assert.equal(await jobs.sweep(), 0, "a running job is never swept");
  await jobs.close();
});

test("rapid progress is coalesced into a few encrypted writes, and the end state is always written", async () => {
  const { vault, writes, master, engine } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 50 });
  const handle = jobs.begin({ owner, kind: "publish", title: "Many", total: 1000 });
  for (let done = 1; done <= 1000; done++) handle.progress({ done, total: 1000, unit: "items" });
  await handle.finish("completed", "All 1000 items are published.");
  await jobs.flush();
  const headerWrites = writes.filter(write => write.ns === "jobs").length;
  assert.ok(headerWrites <= 4, `${headerWrites} writes for 1000 updates`);
  const reread = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  assert.equal(reread.list(owner)[0].state, "completed");
  assert.equal(reread.list(owner)[0].outcome, "All 1000 items are published.");
  assert.deepEqual(reread.list(owner)[0].progress, { done: 1000, total: 1000, unit: "items" });
  await jobs.close();
});

test("each account keeps its newest jobs; a running job is never evicted and other accounts are untouched", async () => {
  const jobs = await createJobs({ ...quiet, maxPerOwner: 3 });
  jobs.begin({ owner, kind: "publish", title: "Running" });
  const other = jobs.start({ owner: stranger, kind: "harvest", title: "Theirs", run: async () => ({}) });
  for (let number = 1; number <= 5; number++) {
    const job = jobs.start({ owner, kind: "harvest", title: `H${number}`, run: async () => ({ number }) });
    await settle(jobs, job.id);
  }
  assert.deepEqual(jobs.list(owner).map(job => job.title), ["H5", "H4", "Running"]);
  await settle(jobs, other.id, stranger);
  assert.deepEqual(jobs.list(stranger).map(job => job.title), ["Theirs"]);
  await jobs.close();
});

test("finished jobs are evicted first, and all of them when running jobs alone fill the cap", async () => {
  const jobs = await createJobs({ ...quiet, maxPerOwner: 2 });
  const handles = ["A", "B", "C", "D"].map(title => jobs.begin({ owner, kind: "publish", title }));
  await handles[0].finish("completed", "Done.");
  await handles[1].finish("completed", "Done.");
  jobs.begin({ owner, kind: "publish", title: "E" });
  assert.deepEqual(jobs.list(owner).map(job => job.title), ["E", "D", "C"]);
  await jobs.close();
});

test("a finished harvest describes its own outcome, falling back to a plain message", async () => {
  const jobs = await createJobs(quiet);
  const named = jobs.start({ owner, kind: "harvest", title: "Named", summarize: result => `Found ${result.items.length} items.`,
    run: async () => ({ items: [1, 2, 3] }) });
  const broken = jobs.start({ owner, kind: "harvest", title: "Broken summary", summarize: () => { throw new Error("no"); }, run: async () => ({}) });
  await settle(jobs, named.id); await settle(jobs, broken.id);
  const byTitle = Object.fromEntries(jobs.poll(owner, {}).jobs.map(job => [job.title, job]));
  assert.equal(byTitle.Named.outcome, "Found 3 items.");
  assert.deepEqual(byTitle.Named.events.at(-1), { ...byTitle.Named.events.at(-1), level: "success", message: "Found 3 items." });
  assert.equal(byTitle["Broken summary"].state, "completed");
  assert.equal(byTitle["Broken summary"].outcome, "Finished.");
  await jobs.close();
});

test("results left behind without a job record are removed when Studio starts", async () => {
  const { engine, vault, master } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 0 });
  const kept = jobs.start({ owner, kind: "harvest", title: "Kept", run: async () => ({ items: ["a"] }) });
  await settle(jobs, kept.id);
  await jobs.flush();
  await vault.put("job_results", "00000000-0000-4000-8000-000000000000.0000", { part: "orphan" });
  await vault.put("job_results", "not-a-job", { part: "orphan" });
  const reopened = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  assert.deepEqual((await vault.list("job_results")).map(key => key.split(".")[0]), [kept.id]);
  assert.deepEqual(await reopened.result(owner, kept.id), { items: ["a"] });
});

test("a job driven from outside reports progress and results in a note, and cannot be cancelled from the Log", async () => {
  const jobs = await createJobs(quiet);
  const handle = jobs.begin({ owner, kind: "publish", title: "Publish 3 items to survey", total: 3, link: { receipt: "r-1" } });
  handle.progress({ done: 1, total: 3, unit: "items", note: "0 need attention" });
  assert.equal(jobs.list(owner)[0].cancellable, false);
  assert.throws(() => jobs.cancel(owner, handle.id), { status: 409 });
  await handle.finish("attention", "Finished with 1 item to check.");
  const [job] = jobs.list(owner);
  assert.equal(job.state, "attention");
  assert.equal(job.outcome, "Finished with 1 item to check.");
  assert.deepEqual(job.link, { receipt: "r-1" });
  assert.equal(job.hasResult, false);
  assert.equal(jobs.poll(owner, {}).jobs[0].events.at(-1).level, "warning");
  await handle.finish("failed", "Too late.");
  assert.equal(jobs.list(owner)[0].state, "attention", "a finished job keeps its first outcome");
  await jobs.close();
});

test("closing the manager stops running jobs and records them as interrupted", async () => {
  const { engine, vault, master } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 0 });
  const stopped = deferred();
  const { id } = jobs.start({ owner, kind: "harvest", title: "Running at shutdown", run: async job => {
    job.signal.addEventListener("abort", () => stopped.resolve(true));
    await stopped.promise;
  } });
  await jobs.close();
  assert.equal(await stopped.promise, true);
  const reopened = await createJobs({ ...quiet, vault: createVault({ master, engine }) });
  assert.equal(reopened.list(owner).find(job => job.id === id).state, "interrupted");
});

test("a damaged job record is removed at start and never blocks the other jobs", async () => {
  const { engine, vault, master } = recorded();
  const jobs = await createJobs({ ...quiet, vault, flushMs: 0 });
  const kept = jobs.start({ owner, kind: "harvest", title: "Kept", run: async () => ({}) });
  const lost = jobs.start({ owner, kind: "harvest", title: "Lost", run: async () => ({}) });
  await settle(jobs, kept.id); await settle(jobs, lost.id);
  await jobs.flush();
  const stolen = await engine.get("jobs", kept.id);
  await engine.put("jobs", lost.id, stolen);
  const messages = [];
  const reopened = await createJobs({ ...quiet, vault: createVault({ master, engine }), log: message => messages.push(message) });
  assert.deepEqual(reopened.list(owner).map(job => job.id), [kept.id]);
  assert.deepEqual(await createVault({ master, engine }).list("jobs"), [kept.id]);
  assert.ok(messages.some(message => /unreadable/i.test(message)) && messages.every(message => !message.includes(lost.id)));
});

function api(jobs) {
  const handler = createJobsApi({ jobs, identity: { authorize: async req => {
    if (req.headers["x-test-signed-out"]) throw Object.assign(new Error("Please sign in."), { status: 401 });
    req.studioAccount = { key: req.headers["x-test-account"], username: "reader" };
    return { username: "reader", csrf: "csrf" };
  } } });
  return async (path, input, { csrf = "csrf", account = owner, type = "application/json", method = "POST", signedOut = false } = {}) => {
    const req = Readable.from([Buffer.from(typeof input === "string" ? input : JSON.stringify(input ?? {}))]);
    req.method = method;
    req.headers = { "content-type": type, "x-studio-csrf": csrf, "x-test-account": account, ...(signedOut ? { "x-test-signed-out": "1" } : {}) };
    let status, body;
    await handler(req, { writeHead(value) { status = value; }, end(value) { body = value ? JSON.parse(value) : undefined; } },
      new URL(`https://studio.example.test/api/jobs/${path}`));
    return { status, body };
  };
}

test("the jobs API polls, reads results, cancels and dismisses for the signed-in account only", async () => {
  const jobs = await createJobs(quiet);
  const call = api(jobs);
  const gate = deferred();
  const finished = jobs.start({ owner, kind: "harvest", title: "Done", run: async job => { job.event("success", "All read."); return { items: ["x"] }; } });
  const waiting = jobs.start({ owner, kind: "harvest", title: "Waiting", run: () => gate.promise });
  await settle(jobs, finished.id);
  const polled = await call("poll", { seen: { [finished.id]: 0 } });
  assert.equal(polled.status, 200);
  assert.deepEqual(polled.body.jobs.map(job => job.title).sort(), ["Done", "Waiting"]);
  assert.ok(polled.body.jobs.every(job => !("owner" in job)));
  assert.deepEqual((await call("poll", {}, { account: stranger })).body, { jobs: [] });
  assert.deepEqual((await call("result", { id: finished.id })).body, { items: ["x"] });
  for (const route of ["result", "cancel", "dismiss"])
    assert.equal((await call(route, { id: finished.id }, { account: stranger })).status, 404, route);
  assert.equal((await call("result", { id: waiting.id })).status, 409);
  assert.equal((await call("cancel", { id: waiting.id })).body.state, "cancelled");
  assert.equal((await call("dismiss", { id: waiting.id })).status, 200);
  assert.equal((await call("dismiss", { id: finished.id })).status, 200);
  assert.deepEqual((await call("poll", {})).body, { jobs: [] });
  gate.resolve();
  await jobs.close();
});

test("the jobs API refuses unsigned, cross-site, non-JSON, oversized and malformed requests", async () => {
  const jobs = await createJobs(quiet);
  const call = api(jobs);
  const { id } = jobs.begin({ owner, kind: "publish", title: "Keep" });
  assert.equal((await call("poll", {}, { signedOut: true })).status, 401);
  assert.equal((await call("poll", {}, { csrf: "wrong" })).status, 403);
  assert.equal((await call("poll", {}, { type: "text/plain" })).status, 415);
  assert.equal((await call("poll", {}, { method: "GET" })).status, 405);
  assert.equal((await call("unknown", {})).status, 405);
  assert.equal((await call("poll", "{not json")).status, 400);
  assert.equal((await call("poll", { seen: [] })).status, 400);
  assert.equal((await call("poll", { seen: { [id]: -1 } })).status, 400);
  assert.equal((await call("poll", { seen: { [id]: 1.5 } })).status, 400);
  assert.equal((await call("poll", { seen: { "../x": 1 } })).status, 400);
  assert.equal((await call("poll", { seen: Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`id-${index}`, 0])) })).status, 400);
  assert.equal((await call("poll", { seen: {}, extra: true })).status, 400);
  assert.equal((await call("result", { id: 7 })).status, 400);
  assert.equal((await call("poll", JSON.stringify({ seen: {}, pad: "x".repeat(9000) }))).status, 413);
  assert.equal((await call("poll", { seen: {} })).status, 200);
  await jobs.close();
});

const jar = process.env.STUDIO_TEST_H2_JAR && resolve(process.env.STUDIO_TEST_H2_JAR);
test("on the real encrypted H2 database a multi-part result survives a crash and restart, and nothing readable reaches the files", { skip: !jar && "set STUDIO_TEST_H2_JAR to run against H2", timeout: 120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "studio-jobs-h2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "public"));
  const env = { STUDIO_H2_DIRECTORY: join(dir, "h2"), STUDIO_H2_JAR: jar, STUDIO_VAULT_KEY: generateVaultKey(),
    ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}) };
  const open = () => openConfiguredVault({ publicDirectory: join(dir, "public"), env });
  const marker = "Marker-Ångström-測定-7f3a";
  const big = { items: Array.from({ length: 600 }, (_, index) => ({ id: `item-${index}`, note: `${marker} ${"x".repeat(4000)}` })), itemCount: 600 };
  assert.ok(JSON.stringify(big).length > 2 * 1024 * 1024, "the result needs several 1 MiB parts");

  let vault = await open();
  // Whichever vault is current closes when the test ends, so a failed assertion never leaves its database process running.
  t.after(() => vault.close());
  let jobs = await createJobs({ vault, ...quiet });
  const finished = async id => {
    // Each part is a round trip to the database process, so this waits in real time instead of event-loop ticks.
    for (let attempt = 0; attempt < 1500; attempt++) {
      if (jobs.list(owner).find(job => job.id === id)?.state !== "running") return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("The job never finished.");
  };
  const done = jobs.start({ owner, kind: "harvest", title: `Read ${marker}`, run: async () => big });
  const stuck = jobs.start({ owner, kind: "harvest", title: "Never ends", run: () => new Promise(() => {}) });
  await finished(done.id);
  await jobs.flush();
  await vault.close();

  vault = await open();
  jobs = await createJobs({ vault, ...quiet });
  assert.deepEqual(await jobs.result(owner, done.id), big, "every part comes back, in order");
  assert.equal(jobs.list(owner).find(job => job.id === stuck.id).state, "interrupted", "a crash leaves no job pretending to run");
  assert.equal(jobs.list(owner).find(job => job.id === done.id).title, `Read ${marker}`);
  assert.deepEqual(await jobs.result(stranger, done.id).catch(error => error.status), 404);
  await jobs.close();

  const found = [];
  for (const name of await readdir(join(dir, "h2"))) {
    const bytes = await readFile(join(dir, "h2", name));
    for (const needle of [marker, "item-123", "Never ends"]) if (bytes.includes(needle)) found.push(`${name} contains ${needle}`);
  }
  assert.deepEqual(found, []);
});

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { activityEntries, clearActivity } from "../src/activity-log.ts";
import { parseJob, progressText, reconcile } from "../src/jobs.ts";
import { setStudioExpiryHandler } from "../src/studio-api.ts";

const title = 'Read STAC catalog "example.com"';
const at = (minute: number) => `2026-12-10T10:${String(minute).padStart(2, "0")}:00.000Z`;
const steps = [
  { seq: 1, at: at(0), level: "info", message: "Reading the catalog…" },
  { seq: 2, at: at(2), level: "info", message: "Read 500 documents." },
  { seq: 3, at: at(4), level: "info", message: "Read 1000 documents." }
];
const wire = (over: Record<string, unknown> = {}) => ({
  id: "job-1", kind: "harvest", title, meta: { url: "https://example.com/catalog.json" }, state: "running",
  createdAt: at(0), updatedAt: at(4), progress: { done: 1000, unit: "documents", note: "1204 items found" },
  hasResult: false, cancellable: true, lastSeq: 3, events: steps, ...over
});
const finished = wire({
  state: "completed", hasResult: true, cancellable: false, lastSeq: 4, finishedAt: at(6), outcome: "Found 1204 item(s) in 1000 document(s).",
  events: [...steps, { seq: 4, at: at(6), level: "success", message: "Found 1204 item(s) in 1000 document(s)." }]
});

test("steps this tab has not recorded go to the Log under their own time, once", () => {
  const first = reconcile([], [wire()], {}, new Set());
  assert.deepEqual(first.lines.map(line => line.message), steps.map(step => `${title}: ${step.message}`));
  assert.equal(first.lines[1].at, Date.parse(at(2)));
  assert.deepEqual(first.seen, { "job-1": 3 });
  const more = [...steps, { seq: 4, at: at(5), level: "warning", message: "Read 1500 documents." }];
  // Even a server that repeats earlier steps cannot make the Log repeat them.
  const next = reconcile(first.jobs, [wire({ lastSeq: 4, events: more })], first.seen, new Set());
  assert.deepEqual(next.lines.map(line => [line.level, line.message]), [["warning", `${title}: Read 1500 documents.`]]);
  assert.deepEqual(next.seen, { "job-1": 4 });
});

test("a job that finished before this tab saw it is summarised by its outcome alone", () => {
  const feed = reconcile([], [finished], {}, new Set());
  assert.deepEqual(feed.lines.map(line => [line.level, line.message]), [["success", `${title}: Found 1204 item(s) in 1000 document(s).`]]);
  assert.deepEqual(feed.finishedNow, [], "nothing was seen running in this tab");
});

test("work seen running that has now finished is reported once, unless this tab is waiting on it inline", () => {
  const running = reconcile([], [wire()], {}, new Set());
  const done = reconcile(running.jobs, [finished], running.seen, new Set());
  assert.deepEqual(done.finishedNow.map(job => job.id), ["job-1"]);
  assert.deepEqual(done.lines.map(line => line.message), [`${title}: Found 1204 item(s) in 1000 document(s).`]);
  const repeated = reconcile(done.jobs, [finished], done.seen, new Set());
  assert.deepEqual(repeated.finishedNow, []);
  const inline = reconcile(running.jobs, [finished], {}, new Set(["job-1"]));
  assert.deepEqual([inline.lines, inline.finishedNow, inline.seen], [[], [], {}]);
  assert.deepEqual(inline.jobs.map(job => job.state), ["completed"], "the job is still listed");
});

test("work that went away is forgotten and anything not shaped like a job is ignored", () => {
  const feed = reconcile([], [wire(), { id: "no-state" }, null, wire({ id: "job-2", progress: { done: -1 } }), wire({ id: "job-3", state: "paused" })],
    { "job-1": 1, gone: 9 }, new Set());
  assert.deepEqual(feed.jobs.map(job => job.id), ["job-1"]);
  assert.deepEqual(feed.seen, { "job-1": 3 });
  assert.deepEqual(feed.lines.map(line => line.message), [`${title}: Read 500 documents.`, `${title}: Read 1000 documents.`]);
});

test("a job keeps only the progress, steps and link it can show", () => {
  const parsed = parseJob(wire({
    progress: { done: 2, total: 9, unit: "items", note: "" }, link: { receipt: "plan-1", other: "x" },
    events: [{ seq: 1, at: "not a time", level: "debug", message: "dropped" }, { seq: 2, at: at(1), level: "warning", message: "kept" }, { seq: -1, at: at(1), level: "info", message: "dropped" }]
  }));
  assert.deepEqual(parsed?.job.progress, { done: 2, total: 9, unit: "items" });
  assert.deepEqual(parsed?.job.link, { receipt: "plan-1" });
  assert.deepEqual(parsed?.events.map(step => step.message), ["kept"]);
});

test("progress reads as a sentence", () => {
  assert.equal(progressText({ done: 0 }), "");
  assert.equal(progressText({ done: 1, unit: "documents" }), "1 document");
  assert.equal(progressText({ done: 312, unit: "documents", note: "1 item found" }), "312 documents · 1 item found");
  assert.equal(progressText({ done: 25, total: 100, unit: "items" }), "25 of 100 items");
  assert.equal(progressText({ done: 1, total: 1, unit: "items" }), "1 of 1 item");
  assert.equal(progressText({ done: 0, note: "Starting" }), "Starting");
});

class MemoryStorage {
  #values = new Map<string, string>();
  getItem(key: string) { return this.#values.get(key) ?? null; }
  setItem(key: string, value: string) { this.#values.set(key, String(value)); }
  removeItem(key: string) { this.#values.delete(key); }
}
type Jobs = typeof import("../src/jobs.ts");
type Call = { path: string; csrf: string | null; body: Record<string, unknown> };
let runs = 0;

// A page with a signed-in session and a fake Studio server that answers polls the way the real one does:
// with a `seen` entry only newer steps come back, otherwise the most recent twenty.
function page(t: TestContext) {
  const original = { fetch: globalThis.fetch, document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    storage: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage") };
  const env = {
    session: { configured: true, signedIn: true, username: "studio-owner", csrf: "studio-csrf" },
    calls: [] as Call[],
    serve: (_path: string, _body: Record<string, unknown>): Response => Response.json({ jobs: [] }),
    background: () => activityEntries().filter(entry => entry.area === "Background").map(entry => entry.message),
    load: async () => {
      const jobs = await import(`../src/jobs.ts?run=${++runs}`) as Jobs;
      jobs.setupBackgroundJobs(() => env.session);
      return jobs;
    },
    poll(job: ReturnType<typeof wire>, body: Record<string, unknown>) {
      const seen = body.seen as Record<string, number>;
      const after = Object.hasOwn(seen, job.id) ? seen[job.id] : Math.max(0, job.lastSeq - 20);
      return Response.json({ jobs: [{ ...job, events: job.events.filter(step => step.seq > after) }] });
    },
    // Pending checks must not outlive the test.
    async signOut(...instances: Jobs[]) {
      env.session = { ...env.session, signedIn: false };
      for (const jobs of instances) await jobs.refreshJobs();
    }
  };
  Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: Object.assign(new EventTarget(), { hidden: false }), configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true, writable: true,
    value: async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const path = String(input);
      env.calls.push({ path, csrf: new Headers(init?.headers).get("X-Studio-CSRF"), body });
      return env.serve(path, body);
    }
  });
  clearActivity();
  t.after(() => {
    setStudioExpiryHandler();
    globalThis.fetch = original.fetch;
    for (const [name, descriptor] of [["document", original.document], ["sessionStorage", original.storage]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name];
    }
    clearActivity();
  });
  return env;
}

test("the poller records recent steps once, asks with the session's CSRF token, and does not repeat them after a reload", async t => {
  const env = page(t);
  env.serve = (_path, body) => env.poll(wire(), body);
  const jobs = await env.load();
  await jobs.refreshJobs();
  assert.deepEqual(env.calls.map(call => [call.path, call.csrf]), [["/api/jobs/poll", "studio-csrf"]]);
  assert.deepEqual(env.calls[0].body, { seen: {} });
  assert.equal(env.background().length, 3);
  await jobs.refreshJobs();
  assert.deepEqual(env.calls[1].body, { seen: { "job-1": 3 } });
  assert.equal(env.background().length, 3);
  const reloaded = await env.load();
  await reloaded.refreshJobs();
  assert.deepEqual(env.calls.at(-1)?.body, { seen: { "job-1": 3 } }, "this tab remembers what it recorded");
  assert.equal(env.background().length, 3);
  await env.signOut(jobs, reloaded);
  assert.deepEqual(jobs.backgroundJobs(), []);
  env.session = { ...env.session, signedIn: true };
  await jobs.refreshJobs();
  assert.deepEqual(env.calls.at(-1)?.body, { seen: {} }, "signing out forgets what was recorded, as the Log itself is cleared");
  await env.signOut(jobs, reloaded);
});

test("a background check that is turned away stays quiet, but a person's own request is not", async t => {
  const env = page(t);
  env.serve = () => Response.json({ error: "Sign in to Studio to continue." }, { status: 401, headers: { "X-Studio-Sign-In": "required" } });
  let expired = 0;
  setStudioExpiryHandler(() => { expired++; });
  const jobs = await env.load();
  await jobs.refreshJobs();
  assert.equal(expired, 0);
  assert.deepEqual(jobs.backgroundJobs(), []);
  await assert.rejects(jobs.dismissJob("job-1"), /Sign in to Studio to continue/);
  assert.equal(expired, 1);
  assert.deepEqual(env.calls.at(-1), { path: "/api/jobs/dismiss", csrf: "studio-csrf", body: { id: "job-1" } });
  await env.signOut(jobs);
});

test("following a job returns it when it finishes, or null when the wait runs out; only then does the Log record it", async t => {
  const env = page(t);
  let current = wire();
  env.serve = (_path, body) => env.poll(current, body);
  const jobs = await env.load();
  const { events: _events, ...summary } = wire();
  assert.equal(jobs.trackJob(summary, true)?.id, "job-1");
  assert.equal(await jobs.followJob("job-1", 40), null, "still running when the wait ends");
  assert.deepEqual(env.background(), [], "work this tab waits on inline is reported by that path, not the Log");
  jobs.releaseJob("job-1");
  await jobs.refreshJobs();
  assert.equal(env.background().length, 3, "released work is recorded from its recent steps");
  const waiting = jobs.followJob("job-1", 5000);
  current = finished as unknown as ReturnType<typeof wire>;
  await jobs.refreshJobs();
  const done = await waiting;
  assert.equal(done?.state, "completed");
  assert.equal(env.background().at(-1), `${title}: Found 1204 item(s) in 1000 document(s).`);
  await env.signOut(jobs);
});

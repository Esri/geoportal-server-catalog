import { randomUUID } from "node:crypto";
import { isObject } from "../src/domain.ts";

export class JobError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "JobError";
    this.status = status;
  }
}

const FINISHED = new Set(["completed", "attention", "failed", "cancelled", "interrupted"]);
const LEVELS = new Set(["info", "success", "warning", "error"]);
const END_LEVEL = { completed: "success", attention: "warning", failed: "error", cancelled: "info", interrupted: "warning" };
const MAX_MESSAGE = 480;
const GENERIC_FAILURE = "The background job failed.";
const clip = (value, limit) => String(value ?? "").slice(0, limit);
const safeError = error => Number.isInteger(error?.status) && typeof error.message === "string" && error.message ? error.message : GENERIC_FAILURE;
const interruptedMessage = kind => kind === "publish"
  ? "Studio restarted while this was publishing. Open Review & publish and check the saved result before importing again."
  : "Studio restarted while this was running. Start it again.";

function cleanProgress(update) {
  const progress = { done: Number.isSafeInteger(update?.done) && update.done >= 0 ? update.done : 0 };
  if (Number.isSafeInteger(update?.total) && update.total >= 0) progress.total = update.total;
  if (typeof update?.unit === "string" && update.unit) progress.unit = update.unit.slice(0, 20);
  if (typeof update?.note === "string" && update.note) progress.note = update.note.slice(0, 160);
  return progress;
}

const summary = record => ({
  id: record.id, kind: record.kind, title: record.title,
  ...(record.meta ? { meta: record.meta } : {}), ...(record.link ? { link: record.link } : {}),
  state: record.state, createdAt: record.createdAt, updatedAt: record.updatedAt,
  ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
  progress: record.progress, ...(record.outcome ? { outcome: record.outcome } : {}),
  hasResult: record.hasResult, cancellable: record.cancellable && record.state === "running", lastSeq: record.lastSeq
});

// What is saved: everything the page can see plus the owner, but never the abort controller or the in-memory result.
const document = record => ({
  id: record.id, owner: record.owner, kind: record.kind, title: record.title, meta: record.meta, link: record.link,
  state: record.state, createdAt: record.createdAt, updatedAt: record.updatedAt, finishedAt: record.finishedAt,
  progress: record.progress, outcome: record.outcome, hasResult: record.hasResult, resultParts: record.resultParts,
  lastSeq: record.lastSeq, events: record.events
});

/**
 * Long-running work that continues after the page that started it is closed. A job belongs to one Studio account; every
 * lookup is by account and id, and an id that is not the caller's is reported as not found. With a vault, each job is
 * one encrypted row (header, progress and its newest events) and a result is split across encrypted rows so a big harvest
 * stays under the vault's value limit. Without a vault nothing reaches disk: jobs live only as long as the process.
 * A job still running when Studio stops is recorded as interrupted, never resumed: credentials stay in memory only.
 */
export async function createJobs({ vault = null, now = Date.now, retentionMs = 24 * 3600e3, sweepMs = 10 * 60e3, flushMs = 1000,
  maxEvents = 200, maxPerOwner = 20, resultChunk = 1024 * 1024, replay = 20, log = message => console.error(message) } = {}) {
  const records = new Map();
  let order = 0, queue = Promise.resolve(), failing = false, closed = false;
  const stamp = () => new Date(now()).toISOString();
  const part = (id, index) => `${id}.${String(index).padStart(4, "0")}`;

  // Writes are queued so they land in order; a failure is logged once per outage and never stops the job itself.
  const enqueue = work => {
    queue = queue.then(work).then(() => { failing = false; }, () => {
      if (!failing) log("Studio could not save background job progress to encrypted storage. Running jobs continue in memory.");
      failing = true;
    });
    return queue;
  };
  function write(record) {
    if (!vault) return queue;
    if (record.timer) { clearTimeout(record.timer); record.timer = null; }
    record.writtenAt = now();
    return enqueue(() => records.get(record.id) === record ? vault.put("jobs", record.id, document(record)) : undefined);
  }
  function touch(record) {
    if (!vault || closed || record.timer) return;
    record.timer = setTimeout(() => { record.timer = null; void write(record); }, Math.max(0, record.writtenAt + flushMs - now()));
    record.timer.unref?.();
  }
  function remove(record) {
    records.delete(record.id);
    if (record.timer) { clearTimeout(record.timer); record.timer = null; }
    if (vault) void enqueue(async () => {
      await vault.delete("jobs", record.id);
      await vault.deletePrefix("job_results", `${record.id}.`);
    });
  }
  function end(record, state, message) {
    record.state = state;
    record.finishedAt = record.updatedAt = stamp();
    record.outcome = clip(message, MAX_MESSAGE);
    record.cancellable = false;
    pushEvent(record, END_LEVEL[state], message);
    return write(record);
  }
  function pushEvent(record, level, message) {
    record.events.push({ seq: ++record.lastSeq, at: stamp(), level: LEVELS.has(level) ? level : "info", message: clip(message, MAX_MESSAGE) });
    if (record.events.length > maxEvents) record.events.splice(0, record.events.length - maxEvents);
    record.updatedAt = stamp();
  }
  const finished = record => FINISHED.has(record.state);

  function owned(owner, id) {
    const record = typeof id === "string" ? records.get(id) : undefined;
    if (!record || typeof owner !== "string" || record.owner !== owner) throw new JobError(404, "That background job was not found.");
    return record;
  }
  const ownedBy = owner => [...records.values()].filter(record => record.owner === owner).sort((a, b) => b.order - a.order);

  function register({ owner, kind, title, meta, link, total, cancellable = false }) {
    if (typeof owner !== "string" || !owner) throw new TypeError("A background job needs an owning account.");
    const at = stamp();
    const record = { id: randomUUID(), order: ++order, owner, kind, title: clip(title, 160), meta, link, state: "running", createdAt: at,
      updatedAt: at, finishedAt: undefined, progress: cleanProgress({ done: 0, total }), outcome: undefined, hasResult: false, resultParts: 0,
      lastSeq: 0, events: [], cancellable, controller: new AbortController(), timer: null, writtenAt: 0, result: undefined };
    records.set(record.id, record);
    const running = ownedBy(owner).filter(entry => !finished(entry)).length;
    for (const entry of ownedBy(owner).filter(finished).slice(Math.max(0, maxPerOwner - running))) remove(entry);
    void write(record);
    return record;
  }
  const handleFor = record => ({
    id: record.id,
    signal: record.controller.signal,
    progress(update) {
      if (finished(record)) return;
      record.progress = cleanProgress(update);
      record.updatedAt = stamp();
      touch(record);
    },
    event(level, message) {
      if (finished(record)) return;
      pushEvent(record, level, message);
      touch(record);
    },
    async finish(state, message) {
      if (finished(record)) return;
      if (!FINISHED.has(state) || state === "cancelled" || state === "interrupted") throw new TypeError("Unknown job outcome.");
      await end(record, state, message);
    }
  });

  async function keepResult(record, result) {
    const text = JSON.stringify(result ?? null);
    if (!vault) { record.result = JSON.parse(text); record.hasResult = true; return; }
    const parts = Math.max(1, Math.ceil(text.length / resultChunk));
    for (let index = 0; index < parts; index++)
      await vault.put("job_results", part(record.id, index), { part: text.slice(index * resultChunk, (index + 1) * resultChunk) });
    record.resultParts = parts;
    record.hasResult = true;
  }
  async function complete(record, result, summarize) {
    if (finished(record)) return;
    try { await keepResult(record, result); }
    catch {
      record.hasResult = false; record.resultParts = 0; record.result = undefined;
      if (vault) await vault.deletePrefix("job_results", `${record.id}.`).catch(() => {});
      await end(record, "failed", "Studio could not save the result. Start it again.");
      return;
    }
    if (finished(record)) {
      // Cancelled or interrupted while the result was being saved.
      if (record.hasResult) { record.hasResult = false; record.resultParts = 0; record.result = undefined; }
      if (vault) await vault.deletePrefix("job_results", `${record.id}.`).catch(() => {});
      return;
    }
    let message;
    try { message = summarize?.(result); } catch { message = undefined; }
    await end(record, "completed", typeof message === "string" && message ? message : "Finished.");
  }

  function interrupt(record) {
    record.controller?.abort();
    return end(record, "interrupted", interruptedMessage(record.kind));
  }

  async function load() {
    const damaged = [];
    const restored = [];
    for (const id of await vault.list("jobs")) {
      let saved;
      try { saved = await vault.get("jobs", id); } catch { damaged.push(id); continue; }
      if (saved === undefined) continue;
      if (!isObject(saved) || saved.id !== id || typeof saved.owner !== "string" || typeof saved.kind !== "string"
        || typeof saved.state !== "string" || !Array.isArray(saved.events) || !isObject(saved.progress)) { damaged.push(id); continue; }
      restored.push(saved);
    }
    restored.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    for (const saved of restored) {
      const record = { ...saved, order: ++order, cancellable: false, controller: null, timer: null, writtenAt: now(), result: undefined,
        resultParts: saved.resultParts || 0, hasResult: saved.hasResult === true };
      records.set(record.id, record);
      if (!finished(record)) await interrupt(record);
    }
    for (const id of damaged) {
      await vault.delete("jobs", id);
      await vault.deletePrefix("job_results", `${id}.`);
    }
    // A result whose job was dismissed or lost mid-save has nothing to open it.
    for (const key of await vault.list("job_results")) {
      const dot = key.lastIndexOf(".");
      if (dot < 0 || !records.has(key.slice(0, dot))) await vault.delete("job_results", key);
    }
    if (damaged.length) log(`Removed ${damaged.length} unreadable background job record(s).`);
  }

  async function sweep() {
    const cutoff = now() - retentionMs;
    const expired = [...records.values()].filter(record => finished(record) && Date.parse(record.finishedAt) < cutoff);
    for (const record of expired) remove(record);
    await queue;
    return expired.length;
  }

  if (vault) await load();
  const sweeper = sweepMs > 0 ? setInterval(() => { void sweep(); }, sweepMs) : null;
  sweeper?.unref();

  return {
    begin(spec) { return handleFor(register(spec)); },
    start({ run, describe = safeError, summarize, ...spec }) {
      const record = register({ cancellable: true, ...spec });
      const handle = handleFor(record);
      void (async () => run(handle))().then(value => ({ value }), error => ({ error })).then(async outcome => {
        if (finished(record)) return;
        if (!("error" in outcome)) { await complete(record, outcome.value, summarize); return; }
        let message;
        try { message = describe(outcome.error); } catch { message = GENERIC_FAILURE; }
        await end(record, "failed", message || GENERIC_FAILURE);
      });
      return summary(record);
    },
    list: owner => ownedBy(owner).map(summary),
    poll(owner, seen = {}) {
      return { jobs: ownedBy(owner).map(record => {
        const after = Object.hasOwn(seen, record.id) && Number.isSafeInteger(seen[record.id]) ? seen[record.id] : Math.max(0, record.lastSeq - replay);
        return { ...summary(record), events: record.events.filter(event => event.seq > after) };
      }) };
    },
    async result(owner, id) {
      const record = owned(owner, id);
      if (record.state === "running") throw new JobError(409, "That job is still running.");
      if (!record.hasResult) throw new JobError(409, "That job has no result to review.");
      if (!vault) return structuredClone(record.result);
      const gone = new JobError(410, "The saved result is no longer complete. Start it again.");
      let text = "", count = 0;
      try {
        for await (const [key, value] of vault.entries("job_results", `${record.id}.`)) {
          if (key !== part(record.id, count) || typeof value?.part !== "string") throw gone;
          text += value.part; count++;
        }
        if (count !== record.resultParts) throw gone;
        return JSON.parse(text);
      } catch { throw gone; }
    },
    cancel(owner, id) {
      const record = owned(owner, id);
      if (record.state !== "running") throw new JobError(409, "That job already finished.");
      if (!record.cancellable) throw new JobError(409, "This job cannot be cancelled here.");
      record.controller.abort();
      void end(record, "cancelled", "Cancelled.");
      return summary(record);
    },
    dismiss(owner, id) {
      const record = owned(owner, id);
      if (record.state === "running") throw new JobError(409, "Wait for the job to finish, or cancel it, before dismissing it.");
      remove(record);
    },
    sweep,
    async flush() {
      for (const record of records.values()) if (record.timer) void write(record);
      await queue;
    },
    async close() {
      closed = true;
      if (sweeper) clearInterval(sweeper);
      for (const record of records.values()) if (record.state === "running") void interrupt(record);
      for (const record of records.values()) if (record.timer) void write(record);
      await queue;
    }
  };
}

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isObject, validateUrl, validateBbox } from "../src/domain.ts";

export class AutomationError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function digest(value) {
  function ordered(value) {
    if (Array.isArray(value)) return value.map(ordered);
    if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
    return value;
  }
  return createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");
}
const envName = /^[A-Z][A-Z0-9_]{1,100}$/;
export function validateAutomationConfig(value, targets) {
  if (!isObject(value) || !Array.isArray(value.workflows) || value.workflows.length > 20)
    throw new AutomationError("Automatic ingestion needs at most 20 explicitly configured workflows.");
  const workflows = value.workflows.map(entry => {
    if (!isObject(entry) || !/^[a-z][a-z0-9-]{0,39}$/.test(entry.id || "")
      || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 100
      || !targets.some(target => target.id === entry.targetId)
      || typeof entry.owner !== "string" || !entry.owner || entry.owner.length > 200
      || !envName.test(entry.usernameEnv || "") || !envName.test(entry.passwordEnv || "")
      || !isObject(entry.source) || !["stac", "server", "azure", "s3"].includes(entry.source.kind)
      || !Number.isInteger(entry.intervalMinutes) || entry.intervalMinutes < 5 || entry.intervalMinutes > 10080
      || !Number.isInteger(entry.settleSeconds) || entry.settleSeconds < 60 || entry.settleSeconds > 86400
      || !Number.isInteger(entry.maxItemsPerRun) || entry.maxItemsPerRun < 1 || entry.maxItemsPerRun > 20)
      throw new AutomationError("Invalid automatic workflow identity, credential references, interval or limits.");
    const source = entry.source;
    if (source.kind === "stac") {
      if (typeof source.url !== "string" || validateUrl(source.url)
        || !Array.isArray(source.allowedRoots) || !source.allowedRoots.length || source.allowedRoots.length > 10
        || source.allowedRoots.some(root => typeof root !== "string" || validateUrl(root)
          || new URL(root).search || !root.endsWith("/")))
        throw new AutomationError("STAC sources need an HTTPS start URL and approved traversal roots ending in /.");
      if (!source.allowedRoots.some(root => source.url.startsWith(root)))
        throw new AutomationError("STAC start URL is outside its approved traversal roots.");
    } else if (typeof source.location !== "string" || !source.location
      || !["files", "products"].includes(source.mode))
      throw new AutomationError("Storage workflows need an approved location and files/products mode.");
    const collection = entry.collection;
    if (!isObject(collection) || collection.type !== "Collection" || !["1.0.0", "1.1.0"].includes(collection.stac_version)
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,24}$/.test(collection.id || "")
      || !["title", "description", "license"].every(key => typeof collection[key] === "string" && collection[key].trim())
      || !Array.isArray(collection.extent?.spatial?.bbox) || collection.extent.spatial.bbox.length !== 1
      || !validateBbox(collection.extent.spatial.bbox[0])
      || !Array.isArray(collection.extent?.temporal?.interval) || collection.extent.temporal.interval.length !== 1
      || collection.extent.temporal.interval[0].length !== 2
      || collection.extent.temporal.interval[0].some(t => t !== null && (typeof t !== "string" || !Number.isFinite(Date.parse(t)))))
      throw new AutomationError("Provide a reviewed STAC Collection with geographic coverage, temporal interval, license and description.");
    const [start, end] = collection.extent.temporal.interval[0];
    if (start && end && Date.parse(start) > Date.parse(end))
      throw new AutomationError("Collection interval is reversed.");
    return { id: entry.id, label: entry.label.trim(), targetId: entry.targetId, owner: entry.owner,
      usernameEnv: entry.usernameEnv, passwordEnv: entry.passwordEnv,
      source: structuredClone(source), collection: structuredClone(collection),
      intervalMinutes: entry.intervalMinutes, settleSeconds: entry.settleSeconds, maxItemsPerRun: entry.maxItemsPerRun };
  });
  if (new Set(workflows.map(w => w.id)).size !== workflows.length
    || new Set(workflows.map(w => `${w.targetId}:${w.collection.id}`)).size !== workflows.length)
    throw new AutomationError("Use unique workflow IDs and a dedicated collection for each automatic source.");
  return { workflows };
}
export async function loadAutomationConfig(targets, env = process.env) {
  return env.STUDIO_AUTOMATION_CONFIG
    ? validateAutomationConfig(JSON.parse(await readFile(env.STUDIO_AUTOMATION_CONFIG, "utf8")), targets) : null;
}
export function assertCoverage(item, collection) {
  const box = collection.extent.spatial.bbox[0], b = item.bbox;
  if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)
    || b[0] < box[0] || b[1] < box[1] || b[2] > box[2] || b[3] > box[3])
    throw new AutomationError("Item lies outside the approved collection coverage.", 422);
  const [start, end] = collection.extent.temporal.interval[0];
  const from = Date.parse(item.properties?.datetime || item.properties?.start_datetime);
  const to = Date.parse(item.properties?.datetime || item.properties?.end_datetime);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to
    || start && from < Date.parse(start) || end && to > Date.parse(end))
    throw new AutomationError("Item time is missing or outside the approved collection interval.", 422);
}

export async function createAutomation(config, dependencies) {
  if (!config && !dependencies.secrets) return null;
  config = { workflows: [...(config?.workflows || [])] };
  const directory = resolve(dependencies.directory || ".studio-automation");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const workerLock = new DatabaseSync(join(directory, "worker-lock.sqlite"));
  try { workerLock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;"); }
  catch (error) {
    workerLock.close();
    if (error.errcode === 5 || /database is locked|database is busy/i.test(error.message))
      throw new Error("Another automatic ingestion worker owns this state directory.");
    throw error;
  }
  let db;
  try {
    db = new DatabaseSync(join(directory, "state.sqlite"));
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY, digest TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
        next_run INTEGER NOT NULL DEFAULT 0, last_scan INTEGER, last_error TEXT, diagnostics TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS records(workflow TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL,
        first_seen INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT, message TEXT, attempted_at INTEGER,
        checked_at INTEGER, PRIMARY KEY(workflow,key));
      CREATE TABLE IF NOT EXISTS custom(id TEXT PRIMARY KEY, definition TEXT NOT NULL);`);
    for (const row of db.prepare("SELECT definition FROM custom ORDER BY rowid").all()) {
      const w = JSON.parse(row.definition);
      if (config.workflows.some(existing => existing.id === w.id)) throw new Error("Automatic workflow ID collision.");
      config.workflows.push(w);
    }
    if (!db.prepare("PRAGMA table_info(records)").all().some(column => column.name === "attempted_at"))
      db.exec("ALTER TABLE records ADD COLUMN attempted_at INTEGER");
    if (!db.prepare("PRAGMA table_info(records)").all().some(column => column.name === "checked_at"))
      db.exec("ALTER TABLE records ADD COLUMN checked_at INTEGER");
    db.exec("UPDATE records SET state='unknown', message='Interrupted operation: read-back required; no write retry.' WHERE state='publishing'");
    for (const w of config.workflows) {
      const hash = digest(w);
      const old = db.prepare("SELECT digest FROM workflows WHERE id=?").get(w.id);
      if (!old) db.prepare("INSERT INTO workflows(id,digest) VALUES(?,?)").run(w.id, hash);
      else if (old.digest !== hash) {
        const existing = db.prepare("SELECT count(*) AS count FROM records WHERE workflow=?").get(w.id);
        if (existing.count) throw new AutomationError("An automatic workflow with recorded items changed configuration. Restore it or use a new workflow ID and dedicated collection; existing checkpoints cannot be reassigned.");
        db.prepare("UPDATE workflows SET digest=?,enabled=0,last_error=? WHERE id=?")
          .run(hash, "Configuration changed. Review and approve this source again.", w.id);
      }
    }
  } catch (error) {
    try { db?.close(); } finally {
      try { workerLock.exec("ROLLBACK;"); } finally { workerLock.close(); }
    }
    throw error;
  }
  const now = dependencies.now || Date.now;
  const definitions = new Map(config.workflows.map(w => [w.id, w]));
  let active = null, timer = null, closing = false;
  const secretScope = workflow => `automation:${workflow.id}`;
  const hasCredentials = workflow => {
    if (workflow.stored) return !!dependencies.secrets?.get(workflow.createdBy, secretScope(workflow));
    try { envCredentials(workflow); return true; } catch { return false; }
  };
  const credentials = async workflow => {
    if (!workflow.stored) return envCredentials(workflow);
    const stored = dependencies.secrets?.get(workflow.createdBy, secretScope(workflow));
    if (!stored) throw new AutomationError("The stored publisher credential is missing. Remove this automatic source and authorize it again.", 503);
    const result = await dependencies.credential(workflow, stored);
    if (result.updated) await dependencies.secrets.set(workflow.createdBy, secretScope(workflow), result.updated);
    return { username: result.username, authorization: result.authorization };
  };
  const envCredentials = workflow => {
    const env = dependencies.env || process.env;
    const username = env[workflow.usernameEnv], password = env[workflow.passwordEnv];
    if (typeof username !== "string" || !username || /[:\r\n]/.test(username) || username.length > 200
      || typeof password !== "string" || !password || password.length > 1024)
      throw new AutomationError("Runtime publishing credentials are not configured. Interactive sign-in is not reused.", 503);
    return { username, authorization: "Basic " + Buffer.from(`${username}:${password}`).toString("base64") };
  };
  function approved(id, user, target) {
    const w = definitions.get(id);
    if (!w || (w.createdBy || w.owner) !== user || w.targetId !== target) throw new AutomationError("Automatic source is not available to this account and destination.", 404);
    return w;
  }
  function status(user, target) {
    return config.workflows.filter(w => (w.createdBy || w.owner) === user && w.targetId === target).map(w => {
      const row = db.prepare("SELECT * FROM workflows WHERE id=?").get(w.id);
      const counts = db.prepare("SELECT state,count(*) AS count FROM records WHERE workflow=? GROUP BY state").all(w.id);
      const attention = db.prepare("SELECT key,state,message,receipt FROM records WHERE workflow=? AND state IN ('review','unknown','unverified') LIMIT 50").all(w.id);
      const recent = db.prepare("SELECT receipt FROM records WHERE workflow=? AND receipt IS NOT NULL ORDER BY attempted_at DESC,rowid DESC LIMIT 1").get(w.id);
      const ready = hasCredentials(w);
      return { id: w.id, label: w.label, source: w.source.kind, mode: w.source.mode || "stac", custom: !!w.stored,
        location: w.source.location || w.source.url || "", publisher: w.owner,
        collectionId: w.collection.id, intervalMinutes: w.intervalMinutes, credentialReady: ready,
        enabled: !!row.enabled, running: active?.id === w.id, lastScan: row.last_scan, nextRun: row.next_run,
        error: row.last_error, diagnostics: JSON.parse(row.diagnostics), counts, attention, lastReceipt: recent?.receipt || null,
        policy: "New records only; changed records held for review; no automatic deletion. Generated previews become public." };
    });
  }
  async function setEnabled(id, enabled, user, target, confirm) {
    const w = approved(id, user, target);
    if (typeof enabled !== "boolean" || enabled && confirm !== true)
      throw new AutomationError("Explicit source-level approval is required.");
    if (enabled) {
      const auth = await credentials(w);
      if (await dependencies.identity(w, auth) !== w.owner) throw new AutomationError("Runtime account does not match the approved source owner.", 403);
    }
    db.prepare("UPDATE workflows SET enabled=?,next_run=? WHERE id=?").run(enabled ? 1 : 0, now(), w.id);
    return status(user, target);
  }
  async function run(w) {
    const auth = await credentials(w);
    if (await dependencies.identity(w, auth) !== w.owner)
      throw new AutomationError("Runtime account does not match the approved source owner.", 403);
    const result = await dependencies.discover(w);
    if (!Array.isArray(result.records) || result.records.length > 5000
      || new Set(result.records.map(record => record.key)).size !== result.records.length)
      throw new AutomationError("Discovery returned too many or duplicate records; no records submitted.", 422);
    const stamp = now();
    for (const record of result.records) {
      if (typeof record.key !== "string" || !record.key || record.key.length > 2000
        || typeof record.version !== "string" || !record.version || record.version.length > 200)
        throw new AutomationError("Discovery returned an invalid source identity/version.", 422);
    }
    // Persist observations only after complete discovery; late arrivals are found by full rescans.
    for (const record of result.records) {
      const old = db.prepare("SELECT * FROM records WHERE workflow=? AND key=?").get(w.id, record.key);
      if (!old) db.prepare("INSERT INTO records(workflow,key,version,first_seen,state) VALUES(?,?,?,?,?)")
        .run(w.id, record.key, record.version, stamp, "settling");
      else if (old.version !== record.version) {
        if (old.receipt) db.prepare("UPDATE records SET state='review',message=? WHERE workflow=? AND key=?")
          .run("Previously submitted source changed. Replacement requires review; no overwrite attempted.", w.id, record.key);
        else db.prepare("UPDATE records SET version=?,first_seen=?,state='settling',message=NULL WHERE workflow=? AND key=?")
          .run(record.version, stamp, w.id, record.key);
      }
    }
    db.prepare("UPDATE workflows SET last_scan=?,diagnostics=? WHERE id=?")
      .run(stamp, JSON.stringify((result.diagnostics || []).slice(0, 100)), w.id);
    const pending = db.prepare(`SELECT key,state,receipt FROM records WHERE workflow=?
      AND state IN ('unknown','unverified') AND receipt IS NOT NULL
      ORDER BY COALESCE(checked_at,0),rowid LIMIT ?`).all(w.id, w.maxItemsPerRun);
    for (const record of pending) {
      if (closing || !db.prepare("SELECT enabled FROM workflows WHERE id=?").get(w.id).enabled) break;
      db.prepare("UPDATE records SET checked_at=? WHERE workflow=? AND key=?").run(now(), w.id, record.key);
      try {
        const receipt = await dependencies.reconcile(w, record.receipt, auth);
        db.prepare("UPDATE records SET state=?,message=? WHERE workflow=? AND key=?")
          .run(receipt.state === "completed" ? "published" : record.state,
            receipt.error || (receipt.state === "completed" ? null : "Read-back has not verified publication. No writes retried."), w.id, record.key);
      } catch (error) {
        console.error("Automatic receipt reconciliation failed:", error.name);
        db.prepare("UPDATE records SET message=? WHERE workflow=? AND key=?")
          .run("Read-back is unavailable. Inspect this import receipt before further work; no writes retried.", w.id, record.key);
      }
    }
    let submitted = 0;
    for (const record of result.records) {
      if (closing || !db.prepare("SELECT enabled FROM workflows WHERE id=?").get(w.id).enabled) break;
      const old = db.prepare("SELECT * FROM records WHERE workflow=? AND key=?").get(w.id, record.key);
      if (old.state !== "settling" || stamp - old.first_seen < w.settleSeconds * 1000
        || submitted >= w.maxItemsPerRun) continue;
      let item;
      try {
        item = await record.prepare();
        assertCoverage(item, w.collection);
      } catch (error) {
        db.prepare("UPDATE records SET state='review',message=? WHERE workflow=? AND key=?")
          .run(error instanceof AutomationError ? error.message : "Metadata preparation failed. Check source package completeness, time, geometry and reader support.", w.id, record.key);
        console.error("Automatic metadata preparation failed:", error.name);
        continue;
      }
      const receiptId = randomUUID();
      db.prepare("UPDATE records SET state='publishing',receipt=?,attempted_at=?,message=NULL WHERE workflow=? AND key=?")
        .run(receiptId, now(), w.id, record.key);
      submitted++;
      try {
        const receipt = await dependencies.publish(w, item, receiptId, auth);
        db.prepare("UPDATE records SET state=?,message=? WHERE workflow=? AND key=?")
          .run(receipt.state === "completed" ? "published" : "unverified",
            receipt.error || null, w.id, record.key);
      } catch (error) {
        console.error("Automatic publication stopped:", error.name);
        db.prepare("UPDATE records SET state='unknown',message=? WHERE workflow=? AND key=?")
          .run("Publication outcome uncertain. Read-back only; no automatic write retry.", w.id, record.key);
      }
    }
  }
  async function tick() {
    if (active || closing) return;
    const w = config.workflows.find(w => {
      const row = db.prepare("SELECT enabled,next_run FROM workflows WHERE id=?").get(w.id);
      return row.enabled && row.next_run <= now();
    });
    if (!w) return;
    const pending = { id: w.id, promise: null };
    active = pending;
    pending.promise = (async () => {
      try { await run(w); db.prepare("UPDATE workflows SET last_error=NULL WHERE id=?").run(w.id); }
      catch (error) {
        console.error("Automatic source scan failed:", error.name);
        db.prepare("UPDATE workflows SET last_error=? WHERE id=?").run(error instanceof AutomationError
          ? error.message : "Source scan failed. Check runtime credentials, source access and saved receipts.", w.id);
      } finally {
        db.prepare("UPDATE workflows SET next_run=? WHERE id=?").run(now() + w.intervalMinutes * 60000, w.id);
        active = null;
      }
    })();
    await pending.promise;
  }
  // User-approved source: validated server-side, credential verified before anything is stored.
  async function create(input, context) {
    if (!dependencies.secrets || !dependencies.credential) throw new AutomationError("Automatic sources are not available on this Studio.", 503);
    if (!isObject(input) || input.confirm !== true) throw new AutomationError("Explicit approval of recurring publication is required.");
    if (config.workflows.filter(w => w.stored).length >= 50) throw new AutomationError("This Studio already has 50 automatic sources.", 409);
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const source = input.source, collection = input.collection;
    if (!label || label.length > 100) throw new AutomationError("Name this automatic source.");
    if (!isObject(source) || !["azure", "s3"].includes(source.kind) || typeof source.location !== "string"
      || !source.location || source.location.length > 2000 || Object.keys(source).some(key => !["kind", "location"].includes(key)))
      throw new AutomationError("Choose a connected Blob or S3 source.");
    if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 15 || input.intervalMinutes > 10080)
      throw new AutomationError("Check for new files every 15 minutes to 7 days.");
    if (!isObject(collection) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,24}$/.test(collection.id || "")
      || !["title", "description", "license"].every(key => typeof collection[key] === "string" && collection[key].trim() && collection[key].length <= 2000))
      throw new AutomationError("Provide the collection ID, title, description and license.");
    const id = `src-${randomUUID().slice(0, 8)}`;
    if (config.workflows.some(w => w.targetId === context.target && w.collection.id === collection.id))
      throw new AutomationError("Another automatic source already updates that collection. Use a dedicated collection.", 409);
    const w = { id, label, targetId: context.target, owner: "", createdBy: context.user, stored: true,
      sourceUser: context.sourceUser, studioAccount: context.studioAccount,
      source: { kind: source.kind, location: source.location, mode: "files", runtime: true },
      collection: { type: "Collection", stac_version: "1.0.0", id: collection.id, title: collection.title.trim(),
        description: collection.description.trim(), license: collection.license.trim(),
        extent: { spatial: { bbox: [[-180, -90, 180, 90]] }, temporal: { interval: [["1900-01-01T00:00:00Z", null]] } } },
      intervalMinutes: input.intervalMinutes, settleSeconds: 300, maxItemsPerRun: 20 };
    await dependencies.validateSource?.(w);
    await context.checkCollection?.(w.collection.id);
    const stored = await context.grant(input.publisher);
    const verified = await dependencies.credential(w, stored);
    w.owner = await dependencies.identity(w, { username: verified.username, authorization: verified.authorization });
    await dependencies.secrets.set(w.createdBy, secretScope(w), verified.updated || stored);
    db.prepare("INSERT INTO custom(id,definition) VALUES(?,?)").run(id, JSON.stringify(w));
    db.prepare("INSERT INTO workflows(id,digest,enabled,next_run) VALUES(?,?,1,?)").run(id, digest(w), now());
    config.workflows.push(w); definitions.set(id, w);
    return status(context.user, context.target);
  }
  async function remove(id, user, target) {
    const w = approved(id, user, target);
    if (!w.stored) throw new AutomationError("Administrator-configured sources can only be paused.", 403);
    if (active?.id === id) throw new AutomationError("This source is scanning now. Pause it and try again shortly.", 409);
    db.prepare("DELETE FROM records WHERE workflow=?").run(id);
    db.prepare("DELETE FROM workflows WHERE id=?").run(id);
    db.prepare("DELETE FROM custom WHERE id=?").run(id);
    config.workflows.splice(config.workflows.indexOf(w), 1); definitions.delete(id);
    await dependencies.secrets.remove(w.createdBy, secretScope(w));
    return status(user, target);
  }
  return {
    status, setEnabled, tick, create, remove,
    // Ownership-agnostic: one workflow may keep a collection on a destination, and it may belong to another account.
    covers: (target, collectionId) => config.workflows.some(w => w.targetId === target && w.collection.id === collectionId),
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick().catch(error => console.error("Automatic worker persistence failed:", error.name)); }, 15000);
      timer.unref();
    },
    async close() {
      closing = true; clearInterval(timer);
      await active?.promise;
      try { db.close(); } finally {
        try { workerLock.exec("ROLLBACK;"); } finally { workerLock.close(); }
      }
    }
  };
}

import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVaultKey } from "./vault-key.mjs";

const helper = fileURLToPath(new URL("../scripts/VaultServer.java", import.meta.url));
export const maxValueBytes = 16 * 1024 * 1024;
const maxLineBytes = 96 * 1024 * 1024;
const namespacePattern = /^[a-z][a-z0-9_]{0,63}$/;
const wire = text => Buffer.from(text, "utf8").toString("base64");
const unwire = text => Buffer.from(text, "base64").toString("utf8");
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export class VaultError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "VaultError";
    this.code = code;
    this.status = options.status ?? 503;
  }
}

const subkey = (master, purpose) => Buffer.from(hkdfSync("sha256", master, "studio-vault/v1", purpose, 32));

function checkName(ns, key) {
  if (!namespacePattern.test(ns)) throw new TypeError(`Invalid vault namespace: ${ns}`);
  if (typeof key !== "string" || !key || key.length > 512 || key.includes("\0")) throw new TypeError("Invalid vault key.");
}

const checkPrefix = prefix => {
  if (typeof prefix !== "string" || prefix.length > 512 || prefix.includes("\0")) throw new TypeError("Invalid vault key prefix.");
};

/**
 * The vault is a namespaced JSON store. Every value is sealed with AES-256-GCM before it reaches the engine, with the
 * namespace and key as authenticated data, so a row copied under another key fails to open. The engine, normally an
 * encrypted H2 file, only ever sees opaque text.
 */
export function createVault({ master, engine, status = {} }) {
  const sealKey = subkey(master, "seal");
  const seal = (ns, key, value) => {
    const text = JSON.stringify(value);
    if (text === undefined) throw new TypeError("Vault values must be JSON.");
    if (Buffer.byteLength(text) > maxValueBytes) throw new VaultError("too_large", `Vault entry ${ns}/${key} is larger than ${maxValueBytes} bytes.`, { status: 413 });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", sealKey, iv);
    cipher.setAAD(Buffer.from(`${ns}\0${key}`));
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return "v1." + Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
  };
  const open = (ns, key, sealed) => {
    const failed = cause => new VaultError("tampered", `Vault entry ${ns}/${key} failed authentication. The vault key is wrong or the entry was modified.`, { cause });
    if (typeof sealed !== "string" || !sealed.startsWith("v1.")) throw failed();
    const raw = Buffer.from(sealed.slice(3), "base64url");
    // The decoder ignores padding, whitespace and a trailing partial character, so the text must also be exactly what the vault wrote.
    if (raw.length < 28 || raw.toString("base64url") !== sealed.slice(3)) throw failed();
    try {
      const decipher = createDecipheriv("aes-256-gcm", sealKey, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${ns}\0${key}`));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8"));
    } catch (error) { throw failed(error); }
  };

  return {
    async get(ns, key) {
      checkName(ns, key);
      const sealed = await engine.get(ns, key);
      return sealed === undefined ? undefined : open(ns, key, sealed);
    },
    async put(ns, key, value) {
      checkName(ns, key);
      await engine.put(ns, key, seal(ns, key, value));
    },
    // False when the key already exists; the existing value is untouched.
    async insert(ns, key, value) {
      checkName(ns, key);
      return engine.insert(ns, key, seal(ns, key, value));
    },
    async delete(ns, key) {
      checkName(ns, key);
      return (await engine.delete(ns, key)) > 0;
    },
    async deletePrefix(ns, prefix) {
      checkName(ns, "x");
      checkPrefix(prefix);
      if (!prefix) throw new TypeError("deletePrefix needs a prefix.");
      return engine.deletePrefix(ns, prefix);
    },
    async list(ns, prefix = "") {
      checkName(ns, "x");
      checkPrefix(prefix);
      const keys = [];
      for (let after = ""; ;) {
        const page = await engine.list(ns, prefix, after, 1000);
        for (const row of page.keys) keys.push(row.key);
        if (!page.more || !page.keys.length) return keys;
        after = page.keys.at(-1).key;
      }
    },
    async *entries(ns, prefix = "") {
      checkName(ns, "x");
      checkPrefix(prefix);
      for (let after = ""; ;) {
        const page = await engine.scan(ns, prefix, after, 100);
        for (const row of page.rows) yield [row.key, open(ns, row.key, row.value)];
        if (!page.more || !page.rows.length) return;
        after = page.rows.at(-1).key;
      }
    },
    // All steps commit together or not at all. An `insert` step that finds its key taken rolls everything back.
    async batch(steps) {
      if (!Array.isArray(steps) || !steps.length || steps.length > 2000) throw new TypeError("A vault batch needs 1 to 2000 steps.");
      return engine.batch(steps.map(step => {
        checkName(step.ns, step.key);
        if (step.op === "delete") return { op: "delete", ns: step.ns, key: step.key };
        if (step.op !== "put" && step.op !== "insert") throw new TypeError("Unknown vault batch operation.");
        return { op: step.op, ns: step.ns, key: step.key, value: seal(step.ns, step.key, step.value) };
      }));
    },
    ping: () => engine.ping(),
    status: () => ({ ...status, engine: engine.name, version: engine.version?.() ?? "" }),
    close: () => engine.close(),
  };
}

// In-process engine for tests. Nothing persists.
export function createMemoryEngine() {
  const spaces = new Map();
  const space = ns => spaces.get(ns) ?? spaces.set(ns, new Map()).get(ns);
  const matching = (ns, prefix, after) => [...space(ns)].filter(([key]) => key.startsWith(prefix) && key > after).sort(([a], [b]) => order(a, b));
  const page = (ns, prefix, after, limit, shape) => {
    const rows = matching(ns, prefix, after);
    return { more: rows.length > limit, rows: rows.slice(0, limit).map(shape) };
  };
  return {
    name: "memory",
    version: () => "memory",
    async get(ns, key) { return space(ns).get(key); },
    async put(ns, key, value) { space(ns).set(key, value); },
    async insert(ns, key, value) {
      if (space(ns).has(key)) return false;
      space(ns).set(key, value);
      return true;
    },
    async delete(ns, key) { return space(ns).delete(key) ? 1 : 0; },
    async deletePrefix(ns, prefix) {
      const doomed = matching(ns, prefix, "");
      for (const [key] of doomed) space(ns).delete(key);
      return doomed.length;
    },
    async list(ns, prefix, after, limit) {
      const { more, rows } = page(ns, prefix, after, limit, ([key]) => ({ key }));
      return { more, keys: rows };
    },
    async scan(ns, prefix, after, limit) {
      const { more, rows } = page(ns, prefix, after, limit, ([key, value]) => ({ key, value }));
      return { more, rows };
    },
    async batch(steps) {
      const staged = new Map([...spaces].map(([ns, entries]) => [ns, new Map(entries)]));
      const at = ns => staged.get(ns) ?? staged.set(ns, new Map()).get(ns);
      for (const [index, step] of steps.entries()) {
        if (step.op === "delete") at(step.ns).delete(step.key);
        else if (step.op === "insert" && at(step.ns).has(step.key)) return { ok: false, conflict: index };
        else at(step.ns).set(step.key, step.value);
      }
      spaces.clear();
      for (const [ns, entries] of staged) spaces.set(ns, entries);
      return { ok: true };
    },
    async ping() {},
    async close() {},
  };
}

function fatalFailure(code, number) {
  if (code === "locked") return new VaultError("locked", "Another process is using the Studio vault database. Stop it, or give this Studio its own state volume.");
  if (code === "wrongkey") return new VaultError("wrongkey", "The vault key does not open the vault database. Restore the key that created it; Studio will not start with a new key because that would hide the stored data.");
  return new VaultError("failed", `The vault database could not be opened (H2 error ${number}).`);
}

/**
 * Supervises one long-lived Java process that owns the encrypted H2 file. Requests are single lines on its stdin and the
 * key is the first line, so nothing secret is in argv or the environment. A crashed or stuck process is killed and the
 * next request starts a new one; committed data is already durable (WRITE_DELAY=0).
 */
export function createH2Engine({ directory, jar, java = "java", fileKey, userKey, command, args, environment,
  requestTimeoutMs = 60000, startTimeoutMs = 60000, log = () => {} }) {
  let current = null, last = null, starting = null, closed = false, version = "", counter = 0, blockedUntil = 0, blocked = null, starts = [];

  // Requests belong to the process that received them, so a late exit never fails a newer process's requests.
  const rejectAll = (record, error) => {
    for (const entry of record.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    record.pending.clear();
  };

  function onResponse(record, line) {
    const [id, ...fields] = line.split("\t");
    const entry = record.pending.get(id);
    if (!entry) return;
    record.pending.delete(id);
    clearTimeout(entry.timer);
    if (fields[0] === "err") entry.reject(new VaultError(fields[1] === "bad_request" ? "bad_request" : "failed", `The vault database rejected the request (${fields[1]}, H2 error ${fields[2]}).`));
    else entry.resolve(fields);
  }

  function launch() {
    return new Promise((resolve, reject) => {
      const record = { proc: null, ready: false, finished: false, parts: [], size: 0, stderr: "", pending: new Map() };
      record.exited = new Promise(done => { record.exit = () => { record.finished = true; done(); }; });
      last = record;
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!error) return resolve(record);
        record.proc?.kill("SIGKILL");
        if (current === record) current = null;
        blocked = error;
        blockedUntil = Date.now() + 2000;
        reject(error);
      };
      const timer = setTimeout(() => finish(new VaultError("start_timeout", "The vault database did not start in time.")), startTimeoutMs);
      const argv = args ?? ["-Xmx256m", "-XX:+UseSerialGC", "-XX:-UsePerfData", `-Djava.io.tmpdir=${directory}`,
        "--class-path", jar, helper, join(directory, "vault")];
      const childEnvironment = environment ?? { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
      let proc;
      try { proc = spawn(command ?? java, argv, { stdio: ["pipe", "pipe", "pipe"], env: childEnvironment, windowsHide: true }); }
      catch (error) {
        record.exit();
        return finish(new VaultError("start_failed", "The vault database process could not start. Check the JDK (JAVA_HOME) and the H2 jar.", { cause: error }));
      }
      record.proc = proc;
      current = record;
      proc.on("error", error => {
        if (!record.ready) record.exit();
        finish(new VaultError("start_failed", "The vault database process could not start. Check the JDK (JAVA_HOME) and the H2 jar.", { cause: error }));
      });
      proc.on("exit", () => record.exit());
      // "close" follows "exit" only after stdout is drained, so a final fatal line is never lost to the exit.
      proc.on("close", (code, signal) => {
        if (current === record) current = null;
        if (!record.ready) return finish(new VaultError("start_failed", `The vault database process exited (${signal ?? code}) before it was ready.`));
        if (!closed) log(`Vault database process exited (${signal ?? code}). ${record.stderr.trim().slice(-200)}`);
        rejectAll(record, new VaultError(closed ? "closed" : "unavailable", "The vault database process stopped. Studio will restart it on the next request."));
      });
      proc.stderr.on("data", chunk => { record.stderr = (record.stderr + chunk).slice(-400); });
      proc.stdin.on("error", () => {}); // The close handler reports a dead process.
      proc.stdout.on("data", chunk => {
        for (let start = 0; ;) {
          const end = chunk.indexOf(10, start);
          if (end === -1) {
            record.size += chunk.length - start;
            if (record.size > maxLineBytes) { proc.kill("SIGKILL"); return; }
            if (start < chunk.length) record.parts.push(chunk.subarray(start));
            return;
          }
          record.parts.push(chunk.subarray(start, end));
          const line = Buffer.concat(record.parts).toString("utf8");
          record.parts = [];
          record.size = 0;
          start = end + 1;
          if (record.ready) onResponse(record, line);
          else {
            const [kind, first, second] = line.split("\t");
            if (kind === "ready") { record.ready = true; version = first ?? ""; finish(); }
            else finish(fatalFailure(first, second));
          }
        }
      });
      proc.stdin.write(`key\t${wire(fileKey)}\t${wire(userKey)}\n`);
    });
  }

  async function ensure() {
    if (closed) throw new VaultError("closed", "The vault is closed.");
    if (current?.ready) return current;
    if (starting) return starting;
    if (blockedUntil > Date.now()) throw blocked;
    const now = Date.now();
    starts = starts.filter(at => now - at < 60000);
    if (starts.length >= 5) {
      blocked = new VaultError("unavailable", "The vault database keeps stopping. Check the Studio log and the available memory.");
      blockedUntil = now + 15000;
      throw blocked;
    }
    starts.push(now);
    starting = (async () => {
      // A killed process may still hold the database lock for a moment; starting the next one early would report "locked".
      if (last && !last.finished) await Promise.race([last.exited, new Promise(resolve => setTimeout(resolve, 10000).unref())]);
      return launch();
    })().finally(() => { starting = null; });
    return starting;
  }

  async function call(op, ...fields) {
    const record = await ensure();
    return new Promise((resolve, reject) => {
      const id = String(++counter);
      const timer = setTimeout(() => {
        if (current === record) current = null;
        record.proc.kill("SIGKILL");
        rejectAll(record, new VaultError("timeout", "The vault database did not answer in time. Studio will restart it on the next request."));
      }, requestTimeoutMs);
      record.pending.set(id, { resolve, reject, timer });
      record.proc.stdin.write(`${id}\t${op}${fields.length ? "\t" + fields.join("\t") : ""}\n`);
    });
  }

  const pageOf = (fields, width) => {
    const rows = [];
    for (let at = 3; at < 3 + Number(fields[2]) * width; at += width) rows.push(fields.slice(at, at + width));
    return { more: fields[1] === "more", rows };
  };

  return {
    name: "h2",
    version: () => version,
    pid: () => current?.proc?.pid,
    async get(ns, key) {
      const fields = await call("get", wire(ns), wire(key));
      return fields[0] === "ok" ? fields[1] : undefined;
    },
    async put(ns, key, value) { await call("put", wire(ns), wire(key), value); },
    async insert(ns, key, value) { return (await call("insert", wire(ns), wire(key), value))[0] === "ok"; },
    async delete(ns, key) { return Number((await call("delete", wire(ns), wire(key)))[1]); },
    async deletePrefix(ns, prefix) { return Number((await call("deleteprefix", wire(ns), wire(prefix)))[1]); },
    async list(ns, prefix, after, limit) {
      const { more, rows } = pageOf(await call("list", wire(ns), wire(prefix), wire(after), String(limit)), 2);
      return { more, keys: rows.map(([key]) => ({ key: unwire(key) })) };
    },
    async scan(ns, prefix, after, limit) {
      const { more, rows } = pageOf(await call("scan", wire(ns), wire(prefix), wire(after), String(limit)), 3);
      return { more, rows: rows.map(([key, , value]) => ({ key: unwire(key), value })) };
    },
    async batch(steps) {
      const lines = steps.map(step => step.op === "delete" ? `delete\t${wire(step.ns)}\t${wire(step.key)}`
        : `${step.op}\t${wire(step.ns)}\t${wire(step.key)}\t${step.value}`);
      const fields = await call("batch", wire(lines.join("\n")));
      return fields[0] === "ok" ? { ok: true } : { ok: false, conflict: Number(fields[1]) };
    },
    async ping() { await call("ping"); },
    async close() {
      closed = true;
      await starting?.catch(() => {});
      const record = last;
      if (!record?.proc || record.finished) return;
      const timer = setTimeout(() => record.proc.kill("SIGKILL"), 5000);
      record.proc.stdin.end();
      await record.exited;
      clearTimeout(timer);
    },
  };
}

const inside = (parent, child) => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
};

// The H2 directory must be private to Studio, outside anything served to browsers, and hold only database files.
export async function prepareVaultDirectory(directory, publicDirectory) {
  const refuse = reason => new VaultError("directory", `STUDIO_H2_DIRECTORY is not usable: ${reason}`);
  if (!isAbsolute(directory) || /[;\r\n"]/.test(directory)) throw refuse("use an absolute path without ; or quotes.");
  const parent = await realpath(dirname(directory)).catch(() => { throw refuse("its parent directory must exist."); });
  const path = join(parent, basename(directory));
  const served = await realpath(publicDirectory);
  if (inside(served, path) || inside(path, served)) throw refuse("it must not overlap the directory Studio serves.");
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isDirectory()) throw refuse("it is not a directory.");
  if (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & 0o077))) throw refuse("it must be owned by the Studio user with mode 0700.");
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (!entry.isFile() || !/^(?:vault|workspace)\.(?:mv\.db|lock\.db|temp\.db|trace\.db|tempFile|newFile)$/.test(entry.name))
      throw refuse(`it contains an unexpected entry (${entry.name}).`);
  return path;
}

/**
 * Opens the encrypted vault when STUDIO_H2_DIRECTORY is set, or returns null for the legacy file mode.
 * Once configured, any failure is fatal: Studio never falls back to plaintext files for a vault that exists.
 */
export async function openConfiguredVault({ env = process.env, publicDirectory, fetch = globalThis.fetch, log = () => {}, engineOptions = {} }) {
  const required = /^(?:1|true|yes)$/i.test(env.STUDIO_VAULT_REQUIRED ?? "");
  if (!env.STUDIO_H2_DIRECTORY) {
    if (required) throw new VaultError("not_configured", "STUDIO_VAULT_REQUIRED is set but STUDIO_H2_DIRECTORY is not. Run the H2-enabled Studio image.");
    return null;
  }
  const jar = env.STUDIO_H2_JAR;
  if (!jar || !isAbsolute(jar)) throw new VaultError("not_configured", "STUDIO_H2_DIRECTORY is set but STUDIO_H2_JAR is not an absolute path to the H2 driver.");
  try { await access(jar, constants.R_OK); }
  catch (error) { throw new VaultError("not_configured", "The H2 driver at STUDIO_H2_JAR cannot be read.", { cause: error }); }
  const directory = await prepareVaultDirectory(env.STUDIO_H2_DIRECTORY, publicDirectory);
  const { key, source, separated } = await resolveVaultKey({ env, fetch, directory, required });
  const engine = createH2Engine({
    directory, jar, java: env.JAVA_HOME ? join(env.JAVA_HOME, "bin", "java") : "java",
    fileKey: subkey(key, "h2-file").toString("base64url"), userKey: subkey(key, "h2-user").toString("base64url"), log, ...engineOptions,
  });
  const vault = createVault({ master: key, engine, status: { enabled: true, encrypted: true, keySource: source, keySeparated: separated, required } });
  try { await vault.ping(); }
  catch (error) { await engine.close().catch(() => {}); throw error; }
  if (!separated) log("Vault key is stored beside the data (generated file). Set STUDIO_VAULT_KEY_FILE or STUDIO_VAULT_KEY_VAULT_URL so a copy of the state volume is not enough to read it.");
  return vault;
}

// Stands in for scripts/VaultServer.java so the Node client can be tested without a JDK. Same line protocol, in memory.
// Usage: node vault-helper-fake.mjs <mode>
//   mode: normal | wrongkey | locked | failed | silent | err | bad | crash-after:N | hang-after:N
// When VAULT_FAKE_STARTS names a file, every start appends one line to it.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [kind, count] = (process.argv[2] ?? "normal").split(":");
if (process.env.VAULT_FAKE_STARTS) appendFileSync(process.env.VAULT_FAKE_STARTS, "start\n");
const data = new Map();
const text = value => Buffer.from(value, "base64").toString("utf8");
const wire = value => Buffer.from(value, "utf8").toString("base64");
const reply = line => process.stdout.write(line + "\n");
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const like = (prefix) => key => key.startsWith(prefix);
const rows = (ns, prefix, after) => [...data].filter(([id]) => id.startsWith(ns + "\0")).map(([id, row]) => ({ key: id.slice(ns.length + 1), ...row }))
  .filter(row => like(prefix)(row.key) && row.key > after).sort((a, b) => order(a.key, b.key));
const page = (ns, prefix, after, limit, withValues) => {
  const allowed = Math.min(Math.max(limit, 1), 1000), found = rows(ns, prefix, after), shown = found.slice(0, allowed);
  return ["ok", found.length > allowed ? "more" : "end", shown.length,
    ...shown.flatMap(row => [wire(row.key), row.ts, ...(withValues ? [row.value] : [])])].join("\t");
};
const id = (ns, key) => ns + "\0" + key;

let greeted = false, served = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const p = line.split("\t");
  if (!greeted) {
    greeted = true;
    if (kind === "wrongkey") { reply("fatal\twrongkey\t90049"); process.exit(3); }
    if (kind === "locked") { reply("fatal\tlocked\t90020"); process.exit(3); }
    if (kind === "failed") { reply("fatal\tfailed\t50000"); process.exit(3); }
    if (kind === "silent") return;
    reply("ready\tfake-1");
    return;
  }
  served++;
  if (kind === "crash-after" && served > Number(count)) process.exit(1);
  if (kind === "hang-after" && served > Number(count)) return;
  const out = (...fields) => reply([p[0], ...fields].join("\t"));
  if (kind === "err") return out("err", "failed", 42);
  if (kind === "bad") return out("err", "bad_request", 0);
  const ns = p[2] === undefined ? "" : text(p[2]);
  switch (p[1]) {
    case "ping": return out("ok");
    case "get": { const row = data.get(id(ns, text(p[3]))); return row ? out("ok", row.value) : out("none"); }
    case "put": data.set(id(ns, text(p[3])), { value: p[4], ts: Date.now() }); return out("ok");
    case "insert":
      if (data.has(id(ns, text(p[3])))) return out("exists");
      data.set(id(ns, text(p[3])), { value: p[4], ts: Date.now() });
      return out("ok");
    case "delete": return out("ok", data.delete(id(ns, text(p[3]))) ? 1 : 0);
    case "deleteprefix": {
      const doomed = rows(ns, text(p[3]), "");
      for (const row of doomed) data.delete(id(ns, row.key));
      return out("ok", doomed.length);
    }
    case "list": return out(page(ns, text(p[3]), text(p[4]), Number(p[5]), false));
    case "scan": return out(page(ns, text(p[3]), text(p[4]), Number(p[5]), true));
    case "batch": {
      const staged = new Map(data), steps = text(p[2]).split("\n");
      for (const [index, step] of steps.entries()) {
        const s = step.split("\t"), key = id(text(s[1]), text(s[2]));
        if (s[0] === "delete") staged.delete(key);
        else if (s[0] === "insert" && staged.has(key)) return out("exists", index);
        else staged.set(key, { value: s[3], ts: Date.now() });
      }
      data.clear();
      for (const [key, row] of staged) data.set(key, row);
      return out("ok");
    }
    default: return out("err", "bad_request", 0);
  }
});

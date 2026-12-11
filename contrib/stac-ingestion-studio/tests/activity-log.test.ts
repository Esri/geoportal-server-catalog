import assert from "node:assert/strict";
import test from "node:test";

class MemoryStorage {
  #values = new Map<string, string>();
  getItem(key: string) { return this.#values.get(key) ?? null; }
  setItem(key: string, value: string) { this.#values.set(key, String(value)); }
  removeItem(key: string) { this.#values.delete(key); }
}

type Log = typeof import("../src/activity-log.ts");
let runs = 0;
// Each import is a fresh module instance, like a page reload that keeps the tab's session storage.
async function freshLog(storage: MemoryStorage = new MemoryStorage()): Promise<{ log: Log; storage: MemoryStorage }> {
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true, writable: true });
  return { log: await import(`../src/activity-log.ts?run=${++runs}`) as Log, storage };
}

test("redaction keeps the useful part of a link and removes anything that grants access", async () => {
  const { log } = await freshLog();
  assert.equal(log.redact("Read https://user:pw@catalog.example.test/stac/items?token=abc&page=2#top."),
    "Read https://catalog.example.test/stac/items.");
  assert.equal(log.redact("Read https://catalog.example.test/stac/items, then stop"), "Read https://catalog.example.test/stac/items, then stop");
  assert.equal(log.redact("blob https://acct.blob.core.windows.net/c/a.tif?sv=2024&sig=AbC%2F123 failed"),
    "blob https://acct.blob.core.windows.net/c/a.tif failed");
  assert.equal(log.redact("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer [redacted]");
  const basicFixture = Buffer.from("redaction-test:not-a-credential").toString("base64");
  assert.equal(log.redact(`sent Basic ${basicFixture} now`), "sent Basic [redacted] now");
  const jwtFixture = [{ alg: "none" }, { sub: "redaction-test" }, "unsigned"]
    .map(part => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url")).join(".");
  assert.equal(log.redact(`jwt ${jwtFixture} end`), "jwt [redacted] end");
  const awsKeyFixture = ["AK", "IA", "0".repeat(16)].join("");
  assert.equal(log.redact(`key ${awsKeyFixture} used`), "key [redacted] used");
  assert.equal(log.redact("password: hunter2 and secret=abc, api_key='x y'"), "password: [redacted] and secret=[redacted], api_key=[redacted]");
  assert.equal(log.redact('{"token":"abc123"}'), '{"token":[redacted]}');
  assert.equal(log.redact("The token expired and the signature is stale"), "The token expired and the signature is stale");
});

test("entries are bounded, deduplicated and never empty", async () => {
  const { log } = await freshLog();
  log.logActivity("info", "Review", "   ");
  log.logActivity("info", "Review", "Checking\n   permission");
  log.logActivity("info", "Review", "Checking permission");
  log.logActivity("warning", "Review", "Checking permission");
  log.logActivity("info", "Review", "Checking permission");
  assert.deepEqual(log.activityEntries().map(entry => [entry.level, entry.message]),
    [["info", "Checking permission"], ["warning", "Checking permission"], ["info", "Checking permission"]]);
  log.logActivity("error", "Publish", "x".repeat(2000));
  const last = log.activityEntries().at(-1);
  assert.equal(last?.message.length, 480);
  assert.ok(last?.message.endsWith("…"));
  for (let index = 0; index < 260; index++) log.logActivity("info", "Sources", `Step ${index}`);
  const entries = log.activityEntries();
  assert.equal(entries.length, 200);
  assert.equal(entries[0].message, "Step 60");
  assert.equal(entries.at(-1)?.message, "Step 259");
  assert.ok(entries.every((entry, index) => index === 0 || entry.seq === entries[index - 1].seq + 1));
});

test("the log survives a reload of the tab, and unseen counts follow what was opened", async () => {
  const first = await freshLog();
  first.log.logActivity("info", "Sources", "Connected Survey catalog");
  first.log.logActivity("error", "Publish", "Geoportal refused the request");
  assert.deepEqual(first.log.activitySummary(), { total: 2, unseen: 2, unseenProblems: 1 });
  first.log.markActivitySeen();
  first.log.logActivity("warning", "Review", "2 items need attention");
  assert.deepEqual(first.log.activitySummary(), { total: 3, unseen: 1, unseenProblems: 1 });

  const second = await freshLog(first.storage);
  assert.deepEqual(second.log.activityEntries().map(entry => entry.message),
    ["Connected Survey catalog", "Geoportal refused the request", "2 items need attention"]);
  assert.deepEqual(second.log.activitySummary(), { total: 3, unseen: 1, unseenProblems: 1 });
  second.log.markActivitySeen();
  second.log.logActivity("success", "Publish", "Published 3 items");
  assert.equal(second.log.activityEntries().at(-1)?.seq, 4);
  assert.deepEqual(second.log.activitySummary(), { total: 4, unseen: 1, unseenProblems: 0 });
});

test("a damaged or tampered saved log starts empty instead of breaking the page", async () => {
  for (const saved of ["{not json", "null", '{"entries":"nope"}',
    JSON.stringify({ owner: "a", seq: 1, seen: 0, entries: [{ seq: 1, at: 1, level: "fatal", area: "x", message: "bad level" }] })]) {
    const storage = new MemoryStorage();
    storage.setItem("stac-studio.activity.v1", saved);
    const { log } = await freshLog(storage);
    assert.deepEqual(log.activityEntries(), [], saved);
    log.logActivity("info", "Sources", "Still works");
    assert.equal(log.activityEntries().length, 1);
  }
  const failing = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
  Object.defineProperty(globalThis, "sessionStorage", { value: failing, configurable: true, writable: true });
  const log = await import(`../src/activity-log.ts?run=${++runs}`) as Log;
  log.logActivity("info", "Sources", "Kept in memory");
  assert.equal(log.activityEntries().length, 1);
});

test("a different person or a sign-out never inherits the previous log", async () => {
  const { log } = await freshLog();
  log.logActivity("info", "Sources", "Before sign-in");
  log.bindActivityOwner("");
  assert.equal(log.activityEntries().length, 1);
  log.bindActivityOwner("Alice");
  assert.equal(log.activityEntries().length, 1, "steps taken before signing in stay with the person who signs in");
  log.logActivity("info", "Review", "Alice reviewed");
  log.bindActivityOwner("alice");
  assert.equal(log.activityEntries().length, 2);
  log.bindActivityOwner("bob");
  assert.deepEqual(log.activityEntries(), []);
  assert.deepEqual(log.activitySummary(), { total: 0, unseen: 0, unseenProblems: 0 });
  log.logActivity("info", "Review", "Bob reviewed");
  log.bindActivityOwner("");
  assert.deepEqual(log.activityEntries(), []);
});

test("listeners hear every change, can unsubscribe and cannot break logging", async () => {
  const { log } = await freshLog();
  let heard = 0;
  const stop = log.onActivity(() => { heard++; });
  log.onActivity(() => { throw new Error("broken listener"); });
  log.logActivity("info", "Sources", "One");
  log.logActivity("info", "Sources", "One");
  log.logActivity("info", "Sources", "Two");
  log.markActivitySeen();
  log.clearActivity();
  assert.equal(heard, 4);
  stop();
  log.logActivity("info", "Sources", "Three");
  assert.equal(heard, 4);
  assert.deepEqual(log.activityEntries().map(entry => entry.message), ["Three"]);
});

test("the downloadable text is chronological, timestamped and free of link secrets", async () => {
  const { log } = await freshLog();
  log.logActivity("info", "Sources", "Read https://catalog.example.test/stac?token=secret");
  log.logActivity("error", "Publish", "Geoportal returned HTTP 500");
  const lines = log.activityText().trimEnd().split("\n");
  assert.match(lines[0], /^STAC Ingestion Studio activity log/);
  assert.match(lines[1], /^\d{4}-\d\d-\d\dT[\d:.]+Z \[info\] Sources: Read https:\/\/catalog\.example\.test\/stac$/);
  assert.match(lines[2], /\[error\] Publish: Geoportal returned HTTP 500$/);
  assert.doesNotMatch(log.activityText(), /secret/);
});

test("a step reported later keeps the time it really happened and the log stays in time order", async () => {
  const { log } = await freshLog();
  const earlier = Date.now() - 3600e3;
  log.logActivity("info", "Sources", "Signed in");
  log.logActivity("info", "Background", "Read 500 documents.", earlier + 2000);
  log.logActivity("info", "Background", "Reading the catalog…", earlier);
  log.logActivity("info", "Background", "Read 500 documents.", earlier + 2000);
  log.logActivity("info", "Sources", "Clock ahead", Date.now() + 86400e3);
  log.logActivity("info", "Sources", "No usable time", Number.NaN);
  const entries = log.activityEntries();
  assert.deepEqual(entries.map(entry => entry.message),
    ["Reading the catalog…", "Read 500 documents.", "Signed in", "Clock ahead", "No usable time"]);
  assert.equal(entries[0].at, earlier);
  assert.ok(entries.slice(2).every(entry => Math.abs(entry.at - Date.now()) < 5000), "a time in the future or missing is the time it was recorded");
  assert.equal(log.activitySummary().unseen, 5);
  assert.deepEqual(log.activityText().trimEnd().split("\n").slice(1).map(line => line.slice(0, 24)).sort(),
    log.activityText().trimEnd().split("\n").slice(1).map(line => line.slice(0, 24)));
});

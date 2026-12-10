import test from "node:test";
import assert from "node:assert/strict";
import { geoportalConfiguration, invalidateGeoportalConfiguration } from "../src/geoportal-config.ts";
import { sourceNextStep, sourceTypeGuidance } from "../src/workflows.ts";

async function withFetch(t, fetcher) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  invalidateGeoportalConfiguration();
  t.after(() => {
    invalidateGeoportalConfiguration();
    globalThis.fetch = original;
  });
}

test("Geoportal configuration coalesces concurrent requests and caches successful results", async t => {
  let release, calls = 0;
  await withFetch(t, () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  });

  const first = geoportalConfiguration();
  const second = geoportalConfiguration();
  assert.equal(first, second);
  assert.equal(calls, 1);
  release(Response.json({ configured: true }));
  assert.deepEqual(await first, { configured: true });
  assert.equal(geoportalConfiguration(), first);
  assert.equal(calls, 1);
});

test("a rejected Geoportal configuration request is evicted so the next call retries", async t => {
  let calls = 0;
  await withFetch(t, () => {
    calls++;
    return Promise.resolve(calls === 1
      ? new Response(null, { status: 503 })
      : Response.json({ configured: true }));
  });

  const failed = geoportalConfiguration();
  await assert.rejects(failed, /configuration is unavailable/);
  const retry = geoportalConfiguration();
  assert.notEqual(retry, failed);
  assert.deepEqual(await retry, { configured: true });
  assert.equal(calls, 2);
});

test("a stale rejection after invalidation cannot clear the newer coalesced request", async t => {
  const requests = [];
  await withFetch(t, () => new Promise((resolve, reject) => requests.push({ resolve, reject })));

  const stale = geoportalConfiguration();
  invalidateGeoportalConfiguration();
  const current = geoportalConfiguration();
  assert.notEqual(current, stale);
  requests[0].reject(new Error("stale request failed"));
  await assert.rejects(stale, /stale request failed/);
  assert.equal(geoportalConfiguration(), current);
  assert.equal(requests.length, 2);

  requests[1].resolve(Response.json({ version: 2 }));
  assert.deepEqual(await current, { version: 2 });
});

test("S3 guidance is path-first and deployment recovery never offers folder grants", () => {
  assert.match(sourceTypeGuidance("s3", false), /approved S3 bucket or folder/);
  assert.deepEqual(sourceNextStep("s3", false, false, true), {
    label: "S3 runtime setup required", action: "none"
  });
  assert.deepEqual(sourceNextStep("server", false, false, true), {
    label: "Open Connections", action: "connections"
  });
  assert.match(sourceTypeGuidance("device", false), /retired.*Saved drafts remain editable/);
});

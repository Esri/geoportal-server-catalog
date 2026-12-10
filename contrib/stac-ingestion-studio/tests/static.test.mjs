import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createStaticHandler } from "../server/static.mjs";

const origin = "https://geoportal.example.test:8447";
async function fixture(run, origins = [origin]) {
  const root = await mkdtemp(join(process.cwd(), ".studio-static-test-"));
  const handler = createStaticHandler(root, origins);
  const server = createServer((req, res) => void handler(req, res, new URL(req.url, "http://localhost").pathname));
  try {
    await writeFile(join(root, "image.tif"), Buffer.from("0123456789"));
    await writeFile(join(root, "index.html"), "<h1>Studio</h1>");
    await writeFile(join(root, "empty.las"), "");
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    await run(`http://127.0.0.1:${server.address().port}`, root);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
test("cold first requests await canonical paths and serve HTML without a readiness cache", () => fixture(async (base, root) => {
  const firstWave = await Promise.all(Array.from({ length: 32 }, async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<h1>Studio</h1>");
  }));

  test("local ArcGIS WebAssembly assets use the streaming compilation media type", () => fixture(async (base, root) => {
    await writeFile(join(root, "geometry.wasm"), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
    const response = await fetch(`${base}/geometry.wasm`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/wasm");
    assert.equal((await response.arrayBuffer()).byteLength, 8);
  }));
  assert.equal(firstWave.length, 32);
  // A transient missing file must not poison later requests through a cached promise.
  await rm(join(root, "index.html"));
  const missing = await fetch(`${base}/`);
  assert.equal(missing.status, 404);
  await missing.text();
  await writeFile(join(root, "index.html"), "<h1>Ready again</h1>");
  const restored = await fetch(`${base}/`);
  assert.equal(restored.status, 200);
  assert.equal(await restored.text(), "<h1>Ready again</h1>");
}));

test("explicitly saved destinations receive media CORS without reopening unrelated assets", async () => {
  const origins = [origin], saved = "https://saved.example.test";
  await fixture(async base => {
    const before = await fetch(`${base}/image.tif`, { headers: { Origin: saved } });
    assert.equal(before.headers.get("access-control-allow-origin"), null); await before.text();
    origins.push(saved);
    const after = await fetch(`${base}/image.tif`, { headers: { Origin: saved, Range: "bytes=0-1" } });
    assert.equal(after.status, 206);
    assert.equal(after.headers.get("access-control-allow-origin"), saved); await after.text();
    const html = await fetch(`${base}/index.html`, { headers: { Origin: saved } });
    assert.equal(html.headers.get("access-control-allow-origin"), null); await html.text();
  }, () => origins);
});
test("configured Geoportal can read exact TIFF ranges with exposed headers and no credentials", () => fixture(async base => {
  const response = await fetch(`${base}/image.tif`, { headers: { Origin: origin, Range: "bytes=2-5" } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), "2345");
  assert.equal(response.headers.get("content-type"), "image/tiff");
  assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.match(response.headers.get("access-control-expose-headers"), /Content-Range/);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  const head = await fetch(`${base}/image.tif`, { method: "HEAD", headers: { Origin: origin, Range: "bytes=2-5" } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(await head.text(), "");
}));
test("range boundaries, stale If-Range, and unsupported multipart requests retain HTTP semantics", () => fixture(async base => {
  for (const [range, status, text, contentRange] of [
    ["bytes=-3", 206, "789", "bytes 7-9/10"], ["bytes=8-", 206, "89", "bytes 8-9/10"],
    ["bytes=8-99", 206, "89", "bytes 8-9/10"], ["bytes=10-", 416, "", "bytes */10"],
    ["bytes=5-2", 416, "", "bytes */10"], ["bytes=-0", 416, "", "bytes */10"],
    ["bytes=0-1,4-5", 200, "0123456789", null], ["invalid", 200, "0123456789", null]
  ]) {
    const r = await fetch(`${base}/image.tif`, { headers: { Range: range, Origin: origin } });
    assert.equal(r.status, status, range); assert.equal(await r.text(), text, range);
    assert.equal(r.headers.get("content-range"), contentRange);
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
  }
  const stale = await fetch(`${base}/image.tif`, { headers: { Range: "bytes=0-1", "If-Range": '"old"' } });
  assert.equal(stale.status, 200); assert.equal(await stale.text(), "0123456789");
  const matching = await fetch(`${base}/image.tif`, { headers: { Range: "bytes=0-1", "If-Range": stale.headers.get("last-modified") } });
  assert.equal(matching.status, 206); assert.equal(await matching.text(), "01");
  const empty = await fetch(`${base}/empty.las`, { headers: { Range: "bytes=0-" } });
  assert.equal(empty.status, 416); assert.equal(empty.headers.get("content-range"), "bytes */0");
}));
test("CORS is limited to media and configured origins; preflight never permits credentials or writes", () => fixture(async base => {
  for (const [path, requestOrigin] of [["image.tif", "https://unapproved.example.test"], ["index.html", origin]]) {
    const r = await fetch(`${base}/${path}`, { headers: { Origin: requestOrigin } });
    assert.equal(r.status, 200); assert.equal(r.headers.get("access-control-allow-origin"), null); await r.text();
  }
  for (const [method, headers, status] of [["GET", "range, if-range", 204], ["HEAD", "", 204], ["POST", "", 403], ["GET", "authorization", 403]]) {
    const r = await fetch(`${base}/image.tif`, { method: "OPTIONS", headers: { Origin: origin,
      "Access-Control-Request-Method": method, "Access-Control-Request-Headers": headers } });
    assert.equal(r.status, status);
  }
  const missing = await fetch(`${base}/missing.tif`, { headers: { Origin: origin } });
  assert.equal(missing.status, 404); assert.equal(missing.headers.get("access-control-allow-origin"), origin); await missing.text();
  const auxiliary = await fetch(`${base}/image.tif.aux.xml`, { headers: { Origin: origin } });
  assert.equal(auxiliary.status, 404); assert.equal(auxiliary.headers.get("access-control-allow-origin"), origin); await auxiliary.text();
  const post = await fetch(`${base}/image.tif`, { method: "POST" }); assert.equal(post.status, 405);
}));

test("public serving cannot traverse or follow symlinks into private state or release history", () => fixture(async (base, root) => {
  const privateRoot = await mkdtemp(join(process.cwd(), ".studio-private-test-"));
  try {
    await mkdir(join(privateRoot, "state"));
    await writeFile(join(privateRoot, "state", ".studio-identity.json"), "private settings");
    await writeFile(join(privateRoot, "previous-index.html"), "private release history");
    await symlink(join(privateRoot, "state"), join(root, "state"), "dir");
    await symlink(join(privateRoot, "previous-index.html"), join(root, "history.html"));
    for (const path of ["/state/.studio-identity.json", "/history.html", "/%2e%2e%2fstate/.studio-identity.json",
      "/assets/missing-old-chunk.js", "/.studio-identity.json", "/history/manifest.json"]) {
      const response = await fetch(`${base}${path}`);
      assert.ok([403, 404].includes(response.status), path);
      assert.doesNotMatch(await response.text(), /private|<h1>Studio/);
    }
  } finally { await rm(privateRoot, { recursive: true, force: true }); }
}));

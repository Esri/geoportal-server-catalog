import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThumbnails } from "../server/thumbnails.mjs";
import { thumbnail } from "../src/domain.ts";

const image = { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6foAAAAASUVORK5CYII=",
  width: 1, height: 1, method: "Synthetic fixture" };
test("thumbnail metadata validates bounded PNG bytes, dimensions and safe URLs", () => {
  assert.deepEqual(thumbnail(image), image);
  for (const change of [{ width: 257 }, { height: 2 }, { data: "not-an-image" },
    { href: "https://example.test/x.png?sig=secret" }, { data: "A".repeat(409604) }])
    assert.throws(() => thumbnail({ ...image, ...change }), /thumbnail|PNG/);
});
test("generated pixels stay private until confirmed publication and survive restart immutably", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-thumbnails-"));
  t.after(() => rm(directory, { recursive: true }));
  const origin = "https://studio.example.test";
  const store = createThumbnails(origin, { directory });
  const staged = await store.stage(image, "alice", "local");
  const path = new URL(staged.href).pathname;
  const item = { assets: { thumbnail: { href: staged.href, roles: ["thumbnail"], type: "image/png" } } };
  const server = createServer((req, res) => void store.handle(req, res, new URL(req.url, origin).pathname));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}${path}`;
  assert.equal((await fetch(url)).status, 404);
  await store.check([item], "alice", "local");
  assert.equal((await fetch(url)).status, 404, "Planning must not expose pixels");
  await assert.rejects(store.publish([item], "bob", "local"), /not available/);
  await assert.rejects(store.publish([item], "alice", "other"), /not available/);
  assert.equal((await fetch(url)).status, 404);
  assert.deepEqual(await store.publish([item], "alice", "local"), [staged.href]);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(image.data, "base64"));
  assert.equal((await fetch(url, { method: "HEAD" })).headers.get("content-length"), String(Buffer.from(image.data, "base64").length));
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
  assert.equal((await fetch(url.replace(/[^/]+$/, "unknown.png"))).status, 404);
  const restored = createThumbnails(origin, { directory });
  assert.deepEqual(await restored.publish([item], "alice", "local"), [staged.href]);
  assert.deepEqual(await restored.check([{ assets: { thumb: { href: "https://external.example.test/preview.png" } } }], "alice", "local"), []);
});
test("cloud previews belong to the Studio account, not the default destination or Geoportal username", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-thumbnails-"));
  t.after(() => rm(directory, { recursive: true }));
  const store = createThumbnails("https://studio.example.test", { directory });
  const staged = await store.stage(image, "rami@studio", "default-target", "org:rami");
  const item = { assets: { thumbnail: { href: staged.href, roles: ["thumbnail"], type: "image/png" } } };
  assert.deepEqual(await store.check([item], "rami-geoportal", "chosen-target", "org:rami"), [staged.href]);
  await assert.rejects(store.check([item], "rami-geoportal", "chosen-target"), /not available/);
  await assert.rejects(store.check([item], "bob", "chosen-target", "org:bob"), /not available/);
  assert.deepEqual(await store.publish([item], "rami-geoportal", "chosen-target", "org:rami"), [staged.href]);
});

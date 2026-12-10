import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, request } from "node:http";
import { Readable } from "node:stream";
import { createHmac, randomBytes } from "node:crypto";
import { createImageryLinks } from "../server/imagery-links.mjs";
import { createSources, validateSourceConfig } from "../server/sources.mjs";

const blob = "https://acct.blob.core.windows.net/private/area/scene%201.tif";
const bytes = Buffer.from("0123456789");

test("private asset reads require current viewer authorization independently of signed links and origins", async t => {
  const reads = [];
  let denied = false;
  let unavailable = false;
  const policy = { owner: "org:rami", groups: ["a".repeat(32)] };
  const identity = { async authorizeAsset(req, audience) {
    assert.deepEqual(audience, policy);
    if (unavailable) throw Object.assign(new Error("Portal unavailable"), { status: 502 });
    if (!req.headers.cookie) throw Object.assign(new Error("Sign in"), { status: 401 });
    if (denied || req.headers.cookie !== "viewer=authorized") throw Object.assign(new Error("Not permitted"), { status: 403 });
  } };
  const sources = {
    enabled: true,
    privateAsset: (href, user) => href === blob && user === "rami"
      ? { kind: "azure", location: "https://acct.blob.core.windows.net/private/", path: "area/scene 1.tif" } : null,
    openAsset: async (object, user, target, range, head) => {
      reads.push({ object, user, target, range, head });
      const parsed = range ? /bytes=(\d+)-(\d+)/.exec(range) : null;
      const span = parsed ? { start: +parsed[1], end: +parsed[2] } : null;
      return { size: bytes.length, range: span, etag: '"v1"',
        body: head ? undefined : Readable.from([span ? bytes.subarray(span.start, span.end + 1) : bytes]) };
    }
  };
  const key = randomBytes(32);
  const links = await createImageryLinks({ origin: "https://studio.example.test:8450", sources, identity, secret: key,
    targetOrigin: id => id === "azure" ? "https://geoportal.example.test" : null });
  const items = [{ assets: { data: { href: blob }, public: { href: "https://public.example.test/a.tif" } } }];
  assert.equal(links.rewrite(items, "someone-else", "azure", policy), 0);
  assert.throws(() => links.rewrite(structuredClone(items), "rami", "azure", policy, () => {
    throw new Error("Unmatched asset");
  }), /Unmatched asset/, "One matched asset must not silently confirm protection for an entire mixed batch");
  const unmatched = [];
  links.rewrite(structuredClone(items).map(item => ({ ...item, id: "scene-a" })), "rami", "azure", policy, item => unmatched.push(item.id));
  assert.deepEqual(unmatched, ["scene-a"], "the callback names the item whose imagery is not covered");
  assert.equal(links.rewrite(items, "rami", "azure", policy), 1);
  const signed = new URL(items[0].assets.data.href);
  assert.equal(signed.origin, "https://studio.example.test:8450");
  assert.match(signed.pathname, /^\/imagery\/[\w-]+\.[\w-]+\/scene%201\.tif$/);
  assert.equal(items[0].assets.public.href, "https://public.example.test/a.tif");
  assert.ok(!signed.href.includes("acct") && !signed.href.includes("sig="));

  const server = createServer(async (req, res) => {
    if (!await links.handle(req, res, decodeURIComponent(new URL(req.url, "http://x").pathname))) { res.writeHead(418); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const local = `http://127.0.0.1:${server.address().port}${signed.pathname}`;
  const geoportal = { Origin: "https://geoportal.example.test", Cookie: "viewer=authorized" };

  const ranged = await fetch(local, { headers: { ...geoportal, Range: "bytes=2-5" } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "2345");
  assert.equal(ranged.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(ranged.headers.get("access-control-allow-origin"), "https://geoportal.example.test");
  assert.equal(ranged.headers.get("content-type"), "image/tiff");
  assert.equal(ranged.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(reads[0], { object: { kind: "azure", location: "https://acct.blob.core.windows.net/private/", path: "area/scene 1.tif" },
    user: "rami", target: "azure", range: "bytes=2-5", head: false });

  const preflight = await fetch(local, { method: "OPTIONS", headers: geoportal });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /Range/);
  assert.equal((await fetch(local, { headers: { ...geoportal, Referer: "https://geoportal.example.test/geoportal/" } })).status, 200);
  assert.equal((await fetch(local, { headers: { Origin: "https://elsewhere.example.test" } })).status, 403);
  assert.equal((await fetch(local)).status, 401);
  assert.equal((await fetch(local, { headers: { Origin: geoportal.Origin } })).status, 401, "A forged Origin is not authorization");
  assert.equal((await fetch(local, { headers: { ...geoportal, Cookie: "viewer=unrelated" } })).status, 403);
  const tampered = local.replace(/\.([\w-]+)\//, ".AAAA/");
  assert.equal((await fetch(tampered, { headers: geoportal })).status, 404);
  const legacy = Buffer.from(JSON.stringify({ v: 1, u: "rami", t: "azure", k: "azure" })).toString("base64url");
  const legacySignature = createHmac("sha256", key).update(legacy).digest("base64url");
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/imagery/${legacy}.${legacySignature}/scene.tif`,
    { headers: geoportal })).status, 404, "Origin-only links must be regenerated with an explicit viewer policy");
  assert.equal(reads.length, 2);
  const head = await fetch(local, { method: "HEAD", headers: geoportal });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const downloaded = await fetch(local + "?download=1", { headers: geoportal });
  assert.equal(await downloaded.text(), bytes.toString());
  assert.match(downloaded.headers.get("content-disposition"), /^attachment;/);
  const info = await fetch(local + "?info=1", { headers: geoportal });
  assert.deepEqual(await info.json(), { name: "scene 1.tif", size: 10, preview: null });
  assert.equal(reads.at(-1).head, true);
  const entry = await new Promise((resolve, reject) => {
    const navigation = request(local, { headers: { "Sec-Fetch-Mode": "navigate" } }, response => {
      response.resume();
      resolve({ status: response.statusCode, location: response.headers.location });
    });

    navigation.on("error", reject); navigation.end();
  });
  assert.equal(entry.status, 303);
  assert.equal(new URL(entry.location, signed.origin).searchParams.get("asset"), signed.pathname);
  const count = reads.length;
  denied = true;
  for (const suffix of ["", "?info=1", "?download=1"])
    assert.equal((await fetch(local + suffix, { headers: geoportal })).status, 403);
  assert.equal(reads.length, count, "Revoked viewers never reach storage");
  unavailable = true;
  assert.equal((await fetch(local, { headers: geoportal })).status, 503);
  assert.equal(reads.length, count, "Unavailable Portal verification fails closed before storage access");
  const restarted = await createImageryLinks({ origin: signed.origin, sources, identity, secret: key, targetOrigin: () => geoportal.Origin });
  assert.equal(restarted.link({ kind: "azure", location: "https://acct.blob.core.windows.net/private/", path: "area/scene 1.tif" },
    "rami", "azure", policy), signed.href, "Restart retains stable links, not viewer sessions");
});

test("native private thumbnails are linked and served under the same viewer policy as original assets", async t => {
  const location = "https://acct.blob.core.windows.net/private/";
  const policy = { owner: "org:publisher", groups: ["b".repeat(32)] };
  const reads = [];
  const links = await createImageryLinks({
    origin: "https://studio.example.test", secret: randomBytes(32), targetOrigin: () => "https://catalog.example.test",
    identity: { async authorizeAsset(req, current) {
      assert.deepEqual(current, policy);
      if (req.headers.cookie !== "viewer=member") throw Object.assign(new Error("Denied"), { status: 401 });
    } },
    sources: { enabled: true, privateAsset(href) {
      return href.startsWith(location) ? { kind: "azure", location, path: href.slice(location.length) } : null;
    }, async openAsset(object, owner, target, range, head) {
      reads.push({ ...object, owner, head });
      return { size: 3, range: range ? false : null, body: head || range ? undefined : Readable.from(["png"]) };
    } }
  });
  const items = [{ assets: { data: { href: location + "scene.tif", roles: ["data"] },
    thumbnail: { href: location + "preview.png", roles: ["thumbnail"], type: "image/png" } } }];
  assert.equal(links.rewrite(items, "publisher", "target", policy), 2);
  const server = createServer((req, res) => void links.handle(req, res, new URL(req.url, "http://local").pathname));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const local = `http://127.0.0.1:${server.address().port}`;
  const headers = { Cookie: "viewer=member" };
  const info = await (await fetch(local + new URL(items[0].assets.data.href).pathname + "?info=1", { headers })).json();
  assert.ok(info.preview.startsWith("https://studio.example.test/imagery/"));
  const previewPath = new URL(info.preview).pathname;
  assert.equal((await fetch(local + previewPath)).status, 401);
  const preview = await fetch(local + previewPath, { headers });
  assert.equal(preview.headers.get("content-type"), "image/png");
  assert.equal(await preview.text(), "png");
  assert.equal(reads.at(-1).owner, "publisher", "Viewer membership does not select or reveal storage credentials");
  assert.equal(reads.at(-1).path, "preview.png");
  const invalidRange = await fetch(local + previewPath, { headers: { ...headers, Range: "bytes=99-100" } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get("content-range"), "bytes */3");
});

test("only Blob and S3 URLs covered by the user's saved key are treated as private", async () => {
  const saved = new Map([["rami\nhttps://acct.blob.core.windows.net/private", { kind: "azure" }], ["rami\ns3://bucket", { kind: "s3" }]]);
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }),
    { keys: { get: (user, scope) => saved.get(`${user}\n${scope}`) || null } });
  assert.deepEqual(sources.privateAsset(blob, "rami"),
    { kind: "azure", location: "https://acct.blob.core.windows.net/private/", path: "area/scene 1.tif" });
  assert.equal(sources.privateAsset(blob, "other"), null);
  assert.equal(sources.privateAsset("https://acct.blob.core.windows.net/public/a.tif", "rami"), null);
  assert.equal(sources.privateAsset(`${blob}?sv=1`, "rami"), null);
  assert.deepEqual(sources.privateAsset("https://bucket.s3.eu-west-1.amazonaws.com/x/a.tif", "rami"),
    { kind: "s3", location: "s3://bucket/", path: "x/a.tif" });
  assert.equal(sources.privateAsset("https://bucket.s3.amazonaws.com/x%2F..%2Fa.tif", "rami"), null);
});

test("managed identity can serve only explicitly approved Azure prefixes for the publisher and destination", async t => {
  const previous = process.env.STUDIO_AZURE_MANAGED_IDENTITY;
  t.after(() => {
    if (previous === undefined) delete process.env.STUDIO_AZURE_MANAGED_IDENTITY;
    else process.env.STUDIO_AZURE_MANAGED_IDENTITY = previous;
  });
  process.env.STUDIO_AZURE_MANAGED_IDENTITY = "true";
  const root = { kind: "azure", location: "https://acct.blob.core.windows.net/private/area", targetId: "catalog",
    users: ["publisher"], assetAccess: "managed-identity" };
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [root] }), {
    azure(container, key) {
      assert.equal(container, "https://acct.blob.core.windows.net/private");
      assert.equal(key, null);
      return { getBlobClient(path) {
        assert.equal(path, "area/scene 1.tif");
        return { getProperties: async () => ({ contentLength: 4 }) };
      } };
    }
  });
  const object = sources.privateAsset(blob, "publisher", "catalog");
  assert.equal(object.service, true);
  assert.equal((await sources.openAsset(object, "publisher", "catalog", undefined, true)).size, 4);
  assert.equal(sources.privateAsset(blob, "viewer", "catalog"), null);
  assert.equal(sources.privateAsset(blob, "publisher", "elsewhere"), null);
  assert.equal(sources.privateAsset(blob.replace("/area/", "/area2/"), "publisher", "catalog"), null);
  await sources.configureRoots([]);
  await assert.rejects(sources.openAsset(object, "publisher", "catalog", undefined, true), /no longer available/);
});

test("signed reads use the saved key's container, conditional ranges and reject invalid ranges", async () => {
  const calls = [];
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    keys: { get: () => ({ kind: "azure" }) },
    azure: url => ({ getBlobClient(path) {
      calls.push({ url, path });
      return {
        getProperties: async () => ({ contentLength: 10, etag: '"v1"', contentType: "image/tiff" }),
        download: async (offset, count, options) => {
          calls.push({ offset, count, ifMatch: options.conditions.ifMatch });
          return { readableStreamBody: Readable.from([bytes.subarray(offset, offset + count)]) };
        }
      };
    } })
  });
  const object = { kind: "azure", location: "https://acct.blob.core.windows.net/private/", path: "area/scene 1.tif" };
  const read = await sources.openAsset(object, "rami", "azure", "bytes=-3");
  assert.deepEqual(read.range, { start: 7, end: 9 });
  let text = ""; for await (const chunk of read.body) text += chunk;
  assert.equal(text, "789");
  assert.deepEqual(calls.slice(0, 2), [{ url: "https://acct.blob.core.windows.net/private", path: "area/scene 1.tif" },
    { offset: 7, count: 3, ifMatch: '"v1"' }]);
  assert.equal((await sources.openAsset(object, "rami", "azure", "bytes=20-30")).range, false);
  await assert.rejects(sources.openAsset({ ...object, path: "../x.tif" }, "rami", "azure"), /Invalid imagery/);
});

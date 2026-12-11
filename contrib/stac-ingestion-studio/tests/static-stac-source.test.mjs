import test from "node:test";
import assert from "node:assert/strict";
import { checkCrawlUrl, crawlStaticStac } from "../server/static-stac-source.mjs";
import { publicLookup } from "../server/harvest-http.mjs";
import { SourceError } from "../server/sources.mjs";

function mockFetch(routes) {
  return async url => {
    const route = routes[url];
    if (!route) throw new TypeError("fetch failed");
    if (route.networkError) throw new TypeError("fetch failed");
    return new Response(typeof route.body === "string" ? route.body : JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { "content-type": route.contentType ?? "application/json", ...(route.headers || {}) }
    });
  };
}

function stacItem(id, overrides = {}) {
  return {
    type: "Feature", stac_version: "1.0.0", id,
    geometry: { type: "Point", coordinates: [1, 2] }, bbox: [1, 2, 1, 2],
    properties: { datetime: "2024-01-01T00:00:00Z" },
    assets: { data: { href: "./data.tif", type: "image/tiff; application=geotiff", roles: ["data"] } },
    links: [{ rel: "self", href: `https://example.test/items/${id}.json` }],
    ...overrides
  };
}

test("STAC API follows linked collections, items and GET next only; embedded assets resolve against each Item", async () => {
  const root = "https://example.test/api";
  const collection = root + "/collections/survey", page = collection + "/items";
  const routes = {
    [root]: { body: { type: "Catalog", stac_version: "1.1.0", conformsTo: ["https://api.stacspec.org/v1.0.0/ogcapi-features"], links: [
      { rel: "data", href: "/api/collections", type: "application/json" }, { rel: "search", href: "/api/search", method: "POST" }] } },
    [root + "/collections"]: { body: { collections: [{ type: "Collection", stac_version: "1.1.0", links: [
      { rel: "self", href: collection }, { rel: "items", href: page, type: "application/geo+json" }] }], links: [] } },
    [page]: { body: { type: "FeatureCollection", features: [stacItem("first", { links: [{ rel: "self", href: page + "/first" }] })],
      links: [{ rel: "next", href: "?cursor=page2", method: "GET" }] } },
    [page + "?cursor=page2"]: { body: { type: "FeatureCollection", features: [stacItem("last", { links: [] })], links: [] } }
  };
  const seen = [];
  const result = await crawlStaticStac(root, { fetch: async (url, opts) => {
    assert.equal(opts.method, "GET"); assert.equal(opts.redirect, "manual");
    assert.deepEqual(Object.keys(opts.headers), ["Accept"]);
    seen.push(url); return mockFetch(routes)(url);
  } });
  assert.deepEqual(seen, Object.keys(routes));
  assert.equal(result.truncated, false);
  assert.deepEqual(result.items.map(item => [item.id, item.assets.data.href]),
    [["first", page + "/data.tif"], ["last", collection + "/data.tif"]]);
});

test("STAC source never requests out-of-scope next/redirect/self URLs or header/body-bearing continuations", async () => {
  const root = "https://example.test/api/items";
  const link = { rel: "next", href: "?cursor=ok" };
  const unsafe = [
    { ...link, href: "https://other.example.test/api/items" }, { ...link, href: "/api/items-other" },
    { ...link, href: "/api/items/%252e%252e%252fprivate" }, { ...link, href: "/api/items/../other" },
    { ...link, href: "?X-Amz-Signature=secret" }, { ...link, href: "https://user:pass@example.test/api/items" },
    { ...link, method: "POST" }, { ...link, headers: { authorization: "private" } }, { ...link, body: {} },
    { ...link, rel: "self", href: "https://other.example.test/api/items" }, { ...link, href: root }
  ];
  for (const bad of unsafe) {
    const calls = [];
    await assert.rejects(crawlStaticStac(root, { fetch: async url => {
      calls.push(url); return Response.json({ type: "FeatureCollection", features: [], links: [bad] });
    } }), error => error.status === 422 && !error.message.includes("secret"));
    assert.deepEqual(calls, [root]);
  }
  for (const location of ["https://other.example.test", "/api/other", "?token=private"]) {
    const calls = [];
    await assert.rejects(crawlStaticStac(root, { fetch: async url => {
      calls.push(url); return new Response(null, { status: 302, headers: { location } });
    } }), error => error.status === 422);
    assert.deepEqual(calls, [root]);
  }
});

test("STAC transport refuses IP literals, internal names, nonstandard ports, and mixed/private DNS socket answers", async () => {
  for (const hostname of ["localhost", "localhost.localdomain", "10.0.0.2", "[::1]", "example.test:8443"])
    await assert.rejects(crawlStaticStac(`https://${hostname}/items`, { fetch: assert.fail }), e => e.status === 422);
  const lookup = (records, all) => new Promise((resolve, reject) => {
    publicLookup(async (host, opts) => {
      assert.equal(host, "source.example.test."); assert.deepEqual(opts, { all: true }); return records;
    })("source.example.test", { all }, (err, address) => err ? reject(err) : resolve(address));
  });
  const publicRecord = { address: "93.184.216.34", family: 4 };
  for (const [family, address] of [[4, "0.0.0.1"], [4, "169.254.169.254"], [4, "168.63.129.16"],
    [4, "100.64.0.1"], [4, "192.168.1.1"], [6, "::ffff:7f00:1"], [6, "fd00::1"], [6, "2002::1"]])
    await assert.rejects(lookup([publicRecord, { family, address }], true), e => e.status === 422);
  assert.deepEqual(await lookup([publicRecord], true), [publicRecord]);
  assert.equal(await lookup([publicRecord], false), publicRecord.address);
});

test("STAC API validates individual features and enforces page/document-byte bounds", async () => {
  const root = "https://example.test/items";
  await assert.rejects(crawlStaticStac(root, { fetch: async () => Response.json({
    type: "FeatureCollection", features: [{ ...stacItem("bad"), stac_version: undefined }]
  }) }), /stac_version/);
  let calls = 0;
  const result = await crawlStaticStac(root, { fetch: async () => Response.json({
    type: "FeatureCollection", features: [], links: [{ rel: "next", href: `?page=${++calls}` }]
  }) });
  assert.equal(calls, 100); assert.equal(result.truncated, true); assert.match(result.truncationReason, /page/);
  await assert.rejects(crawlStaticStac(root, { fetch: async () => Response.json({
    type: "FeatureCollection", features: [], filler: "x".repeat(5 * 1024 ** 2)
  }) }), /byte limit/);
});

test("STAC harvest does not expose signed links in upstream assets or vendor metadata", async () => {
  const root = "https://example.test/items";
  for (const field of [{ assets: { thumbnail: { href: "./thumbnail?Signature=fixture-private" } } },
    { properties: { source: "https://another.example.test/path?sig=fixture-private" } }]) {
    await assert.rejects(crawlStaticStac(root, { fetch: async () => Response.json({
      type: "FeatureCollection", features: [stacItem("signed", { links: [], ...field })]
    }) }), error => error.status === 422 && /credential-bearing/.test(error.message) && !error.message.includes("fixture-private"));
  }
});

test("crawlStaticStac follows child/item links and resolves relative hrefs against each document's location", async () => {
  const routes = {
    "https://example.test/catalog.json": { body: {
      type: "Catalog", stac_version: "1.0.0", id: "root",
      links: [{ rel: "self", href: "https://example.test/catalog.json" }, { rel: "child", href: "./collection.json" },
        { rel: "data", href: "./untouched-data-file" }]
    } },
    "https://example.test/collection.json": { body: {
      type: "Collection", stac_version: "1.0.0", id: "coll",
      links: [
        { rel: "self", href: "https://example.test/collection.json" },
        { rel: "item", href: "items/a.json" },
        { rel: "item", href: "items/b.json" }
      ]
    } },
    "https://example.test/items/a.json": { body: stacItem("a") },
    "https://example.test/items/b.json": { body: stacItem("b", { collection: "coll" }) }
  };
  const result = await crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routes) });
  assert.equal(result.itemCount, 2);
  assert.equal(result.documentsFetched, 4);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.items.map(item => item.id).sort(), ["a", "b"]);
  const itemA = result.items.find(item => item.id === "a");
  assert.equal(itemA.assets.data.href, "https://example.test/items/data.tif",
    "asset href resolves relative to the item's own self-declared location, not the catalog root");
});

test("crawlStaticStac accepts a root that is itself a single Item", async () => {
  const routes = { "https://example.test/item.json": { body: stacItem("solo") } };
  const result = await crawlStaticStac("https://example.test/item.json", { fetch: mockFetch(routes) });
  assert.equal(result.itemCount, 1);
  assert.equal(result.items[0].id, "solo");
});

test("crawlStaticStac preserves existing item properties, assets and extensions without mutation", async () => {
  const original = stacItem("ext", {
    properties: { datetime: "2024-01-01T00:00:00Z", "eo:cloud_cover": 12.5, "proj:epsg": 32633 },
    stac_extensions: ["https://stac-extensions.github.io/eo/v1.1.0/schema.json"]
  });
  const routes = { "https://example.test/item.json": { body: original } };
  const result = await crawlStaticStac("https://example.test/item.json", { fetch: mockFetch(routes) });
  const [item] = result.items;
  assert.equal(item.properties["eo:cloud_cover"], 12.5);
  assert.equal(item.properties["proj:epsg"], 32633);
  assert.deepEqual(item.stac_extensions, ["https://stac-extensions.github.io/eo/v1.1.0/schema.json"]);
  assert.equal(item.properties.datetime, "2024-01-01T00:00:00Z", "datetime is preserved exactly, never invented");
  assert.equal(original.properties["eo:cloud_cover"], 12.5, "the crawler must not mutate the source document object");
});

test("crawlStaticStac truncates at the maximum crawl depth and reports a clear reason", async () => {
  const depth = 20;
  const routes = {};
  for (let i = 0; i < depth; i++) {
    routes[`https://example.test/level-${i}.json`] = { body: {
      type: "Catalog", stac_version: "1.0.0", id: `level-${i}`,
      links: [{ rel: "self", href: `https://example.test/level-${i}.json` },
        ...(i + 1 < depth ? [{ rel: "child", href: `./level-${i + 1}.json` }] : [])]
    } };
  }
  const result = await crawlStaticStac("https://example.test/level-0.json", { fetch: mockFetch(routes) });
  assert.equal(result.itemCount, 0);
  assert.equal(result.truncated, true);
  assert.match(result.truncationReason, /maximum depth/);
});

test("crawlStaticStac truncates at the maximum item count and reports a clear reason", async () => {
  const total = 2005;
  const itemLinks = Array.from({ length: total }, (_, i) => ({ rel: "item", href: `items/${i}.json` }));
  const routes = { "https://example.test/collection.json": { body: {
    type: "Collection", stac_version: "1.0.0", id: "big",
    links: [{ rel: "self", href: "https://example.test/collection.json" }, ...itemLinks]
  } } };
  for (let i = 0; i < total; i++) routes[`https://example.test/items/${i}.json`] = { body: stacItem(`item-${i}`) };
  const result = await crawlStaticStac("https://example.test/collection.json", { fetch: mockFetch(routes) });
  assert.equal(result.itemCount, 2000);
  assert.equal(result.truncated, true);
  assert.match(result.truncationReason, /2,000 items/);
});

test("crawlStaticStac rejects a non-HTTPS root URL without crawling", async () => {
  await assert.rejects(
    crawlStaticStac("http://example.test/catalog.json", { fetch: mockFetch({}) }),
    error => error instanceof SourceError && error.status === 400 && /HTTPS/.test(error.message)
  );
});

test("crawlStaticStac rejects a non-HTTPS link found mid-crawl", async () => {
  const routes = { "https://example.test/catalog.json": { body: {
    type: "Catalog", stac_version: "1.0.0", id: "root",
    links: [{ rel: "self", href: "https://example.test/catalog.json" }, { rel: "child", href: "http://evil.example.test/collection.json" }]
  } } };
  await assert.rejects(
    crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routes) }),
    error => error instanceof SourceError && error.status === 422 && /non-HTTPS/.test(error.message)
  );
});

test("crawlStaticStac rejects documents without a valid stac_version", async () => {
  const routes = { "https://example.test/catalog.json": { body: { type: "Catalog", id: "root", links: [] } } };
  await assert.rejects(
    crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routes) }),
    error => error instanceof SourceError && error.status === 422 && /stac_version/.test(error.message)
  );
  const routesBadVersion = { "https://example.test/catalog.json": { body: { type: "Catalog", stac_version: "0.9.0", id: "root", links: [] } } };
  await assert.rejects(
    crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routesBadVersion) }),
    error => error instanceof SourceError && error.status === 422 && /stac_version/.test(error.message)
  );
});

test("crawlStaticStac rejects a non-JSON response", async () => {
  const routes = { "https://example.test/catalog.json": { body: "<html>not stac</html>", contentType: "text/html" } };
  await assert.rejects(
    crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routes) }),
    error => error instanceof SourceError && error.status === 422 && /JSON/.test(error.message)
  );
});

test("crawlStaticStac rejects invalid JSON bodies", async () => {
  const routes = { "https://example.test/catalog.json": { body: "{ not valid json" } };
  await assert.rejects(
    crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(routes) }),
    error => error instanceof SourceError && error.status === 422 && /valid JSON/.test(error.message)
  );
});

test("crawlStaticStac rejects duplicate item IDs within the same collection, even across distinct documents", async () => {
  const routes = {
    "https://example.test/collection.json": { body: {
      type: "Collection", stac_version: "1.0.0", id: "coll",
      links: [
        { rel: "self", href: "https://example.test/collection.json" },
        { rel: "item", href: "items/a.json" },
        { rel: "item", href: "items/a-again.json" }
      ]
    } },
    "https://example.test/items/a.json": { body: stacItem("dup", { collection: "coll" }) },
    "https://example.test/items/a-again.json": { body: stacItem("dup", { collection: "coll" }) }
  };
  await assert.rejects(
    crawlStaticStac("https://example.test/collection.json", { fetch: mockFetch(routes) }),
    error => error instanceof SourceError && error.status === 422 && /Duplicate STAC item ID/.test(error.message)
  );
});

test("crawlStaticStac rejects items missing an id or assets", async () => {
  const noId = { "https://example.test/item.json": { body: { ...stacItem("x"), id: undefined } } };
  await assert.rejects(
    crawlStaticStac("https://example.test/item.json", { fetch: mockFetch(noId) }),
    error => error instanceof SourceError && error.status === 422 && /no "id"/.test(error.message)
  );
  const noAssets = { "https://example.test/item.json": { body: { ...stacItem("x"), assets: undefined } } };
  await assert.rejects(
    crawlStaticStac("https://example.test/item.json", { fetch: mockFetch(noAssets) }),
    error => error instanceof SourceError && error.status === 422 && /no "assets"/.test(error.message)
  );
});

test("crawlStaticStac rejects an unreachable root URL with a clear network error", async () => {
  await assert.rejects(
    crawlStaticStac("https://unreachable.example.test/catalog.json", { fetch: mockFetch({}) }),
    error => error instanceof SourceError && error.status === 502 && /Could not reach/.test(error.message)
  );
});

const catalogRoutes = () => ({
  "https://example.test/catalog.json": { body: { type: "Catalog", stac_version: "1.0.0", id: "root",
    links: [{ rel: "self", href: "https://example.test/catalog.json" }, { rel: "child", href: "./collection.json" }] } },
  "https://example.test/collection.json": { body: { type: "Collection", stac_version: "1.0.0", id: "coll",
    links: [{ rel: "self", href: "https://example.test/collection.json" }, { rel: "item", href: "items/a.json" }, { rel: "item", href: "items/b.json" }] } },
  "https://example.test/items/a.json": { body: stacItem("a") },
  "https://example.test/items/b.json": { body: stacItem("b") }
});

test("a crawl reports its running counts before each document and once more at the end", async () => {
  const calls = [];
  const result = await crawlStaticStac("https://example.test/catalog.json", { fetch: mockFetch(catalogRoutes()) },
    { onProgress: progress => calls.push(progress) });
  assert.equal(result.itemCount, 2);
  assert.deepEqual(calls, [{ documents: 0, items: 0 }, { documents: 1, items: 0 }, { documents: 2, items: 0 }, { documents: 3, items: 1 },
    { documents: 4, items: 2 }]);
});

test("a crawl stops with a cancelled error when its caller cancels, before and during a request", async () => {
  const before = new AbortController();
  before.abort();
  const calls = [];
  await assert.rejects(crawlStaticStac("https://example.test/catalog.json", { fetch: async url => { calls.push(url); return mockFetch(catalogRoutes())(url); } },
    { signal: before.signal }), error => error instanceof SourceError && error.status === 409 && /cancelled/.test(error.message));
  assert.deepEqual(calls, []);

  const during = new AbortController();
  const requested = [];
  const fetcher = async (url, opts) => {
    requested.push(url);
    if (requested.length < 2) return mockFetch(catalogRoutes())(url);
    during.abort();
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  };
  await assert.rejects(crawlStaticStac("https://example.test/catalog.json", { fetch: fetcher }, { signal: during.signal }),
    error => error instanceof SourceError && error.status === 409 && /cancelled/.test(error.message));
  assert.equal(requested.length, 2);
});

test("a crawl keeps what it read when its own time budget runs out, and the budget can be extended", async () => {
  const hang = async (url, opts) => {
    if (url.endsWith("catalog.json")) return mockFetch(catalogRoutes())(url);
    return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const started = Date.now();
  const result = await crawlStaticStac("https://example.test/catalog.json", { fetch: hang }, { timeoutMs: 25 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.truncated, true);
  assert.match(result.truncationReason, /time limit/);
  assert.equal(result.documentsFetched, 1);
  const budgets = [];
  const noteBudget = async (url, opts) => { budgets.push(opts.signal.aborted); return mockFetch(catalogRoutes())(url); };
  const full = await crawlStaticStac("https://example.test/catalog.json", { fetch: noteBudget }, { timeoutMs: 20 * 60e3 });
  assert.equal(full.truncated, false);
  assert.ok(budgets.length === 4 && budgets.every(aborted => aborted === false));
});

test("the root URL can be checked without crawling, with the same refusals", () => {
  assert.equal(checkCrawlUrl("https://example.test/catalog.json"), "https://example.test/catalog.json");
  for (const bad of ["http://example.test/catalog.json", "https://user:pass@example.test/catalog.json", "", 7, undefined,
    "https://example.test/catalog.json?X-Amz-Signature=secret"])
    assert.throws(() => checkCrawlUrl(bad), error => error instanceof SourceError && error.status === 400, String(bad));
  for (const outside of ["https://localhost/catalog.json", "https://127.0.0.1/catalog.json", "https://example.test:8443/catalog.json"])
    assert.throws(() => checkCrawlUrl(outside), error => error instanceof SourceError && [400, 422].includes(error.status), outside);
});

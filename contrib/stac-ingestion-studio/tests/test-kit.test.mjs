import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fromArrayBuffer } from "geotiff";
import { importItems } from "../src/domain.ts";
import { readFile as ingest } from "../src/ingest.ts";
import { kitVersion, scenarios } from "../test-kit/scenarios.mjs";

const root = join("public", kitVersion);
test("test-kit manifest, scenario references and genuine GeoTIFF pixels are consistent", async () => {
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  for (const entry of manifest.files) {
    const bytes = await readFile(join(root, entry.path));
    assert.equal(bytes.length, entry.bytes, entry.path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, entry.path);
  }
  for (const scenario of scenarios) for (const path of scenario.files) {
    assert.ok(path === "manifest.json" || manifest.files.some(f => f.path === path || f.path.startsWith(path + "/")), `${scenario.id}: ${path}`);
  }
  for (const [path, width, bounds] of [
    ["01-imagery/coastal-a.tif", 2, [4, 52.8, 4.2, 53]],
    ["01-imagery/coastal-b.tif", 2, [4.2, 52.9, 4.4, 53.1]],
    ["03-updated/coastal-a.tif", 3, [4, 52.8, 4.3, 53]]
  ]) {
    const bytes = await readFile(join(root, path));
    const tiff = await fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    try {
      const image = await tiff.getImage();
      assert.equal(image.getWidth(), width);
      assert.equal(image.getHeight(), 2);
      assert.equal(image.getGeoKeys().GeographicTypeGeoKey, 4326);
      assert.deepEqual(image.getBoundingBox().map(n => Number(n.toFixed(7))), bounds);
      const pixels = await image.readRasters({ interleave: true });
      assert.equal(pixels.length, width * 2);
      assert.equal(pixels[0], 10);
    } finally { await tiff.close(); }
  }
  assert.notEqual(manifest.files.find(f => f.path === "01-imagery/coastal-a.tif").bytes,
    manifest.files.find(f => f.path === "03-updated/coastal-a.tif").bytes);
});

test("test-kit STAC success and rejection fixtures exercise the documented outcomes", async () => {
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const valid = importItems(await read("04-stac/valid-item.json"), "valid-item.json");
  assert.equal(valid.length, 1);
  assert.equal(valid[0].original.geometry.coordinates[0].length, 4);
  assert.ok(valid[0].original.assets.overview);
  assert.equal(importItems(await read("04-stac/valid-batch.json"), "batch.json").length, 2);
  assert.equal(importItems(await read("07-limits/batch-20.json"), "20.json").length, 20);
  assert.equal(importItems(await read("07-limits/batch-21.json"), "21.json").length, 21);
  for (const path of ["05-invalid/collection.json", "05-invalid/open-ring.json", "05-invalid/bad-version.json", "05-invalid/signed-secondary.json"]) {
    const value = await read(path);
    assert.throws(() => importItems(value, path), undefined, path);
  }
  const oversized = await readFile(join(root, "07-limits/over-5mb.json"));
  assert.doesNotThrow(() => JSON.parse(oversized.toString()));
  await assert.rejects(ingest(new File([oversized], "over-5mb.json")), /5 MB/);
});

test("real aerial downloads have distinct files, recorded attribution and matching hashes", async () => {
  const sources = JSON.parse(await readFile("public/aerial-test-v1/sources.json", "utf8"));
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0].path.split("/")[0], sources[1].path.split("/")[0]);
  for (const source of sources) {
    const bytes = await readFile(join("public/aerial-test-v1", source.path));
    assert.equal(bytes.length, source.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256);
    assert.equal(source.platform, "uav");
    assert.equal(source.license, "CC-BY-4.0");
    assert.ok(source.attribution.includes(source.provider));
    assert.ok(source.acquisitionStart <= source.acquisitionEnd);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { buildItem, extractedDraft } from "../src/domain.ts";
import { isoMetadata } from "../src/iso-metadata.ts";

test("ISO companions validate against ISO 19139 and render real raster metadata with Geoportal's stylesheet", {
  skip: process.env.STUDIO_TEST_ISO !== "1"
}, async t => {
  const root = resolve("test-results/iso-validation");
  const temporary = await mkdtemp(join(tmpdir(), "studio-iso-"));
  t.after(() => rm(temporary, { recursive: true }));
  const report = JSON.parse(await readFile("test-results/rumicucho-extraction.json", "utf8"));
  const draft = extractedDraft(report, "rumicucho.tif");
  draft.datetime = "2024-06-19T10:23:21Z";
  draft.href = "https://imagery.example.test/rumicucho.tif";
  draft.title = 'Rumicucho <test> & "review"';
  const item = buildItem(draft, "iso-validation");
  item.properties["studio:publisher"] = 'publisher & <test>';
  item.assets.thumbnail = { href: "https://imagery.example.test/preview.png", type: "image/png", roles: ["thumbnail"], title: "RGB preview" };
  const xml = join(temporary, "item.xml");
  await writeFile(xml, isoMetadata(item));
  const schema = spawnSync("xmllint", ["--nonet", "--noout", "--schema",
    join(root, "schemas/schemas.opengis.net/iso/19139/20070417/gmd/gmd.xsd"), xml],
  { encoding: "utf8", env: { ...process.env, XML_CATALOG_FILES: join(root, "schemas/catalog.xml") } });
  assert.ifError(schema.error);
  assert.equal(schema.status, 0, schema.stderr);
  const transform = spawnSync("xsltproc", ["--nonet", join(root, "upstream/xml-to-html-ISO.xsl"), xml], { encoding: "utf8" });
  assert.ifError(transform.error);
  assert.equal(transform.status, 0, transform.stderr);
  for (const text of ["Rumicucho &lt;test&gt; &amp;", "publisher &amp; &lt;test&gt;", "preview.png", "proj:shape", "13066", "8959", "raster:bands", "uint8", "EPSG:4326"])
    assert.ok(transform.stdout.includes(text), text);
  assert.ok(!transform.stdout.includes("<test>"));
});

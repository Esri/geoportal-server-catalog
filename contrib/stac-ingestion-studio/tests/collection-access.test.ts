import { test } from "node:test";
import assert from "node:assert/strict";
import { proAccessHandoff } from "../src/collection-access.ts";
import { buildItem, importItems, samples } from "../src/domain.ts";

function drafts() {
  const item = buildItem({ ...samples()[0], href: "https://account.blob.core.windows.net/imagery/scene.tif" }, "coastal");
  assert.ok(item.assets && typeof item.assets === "object");
  item.assets = { ...item.assets,
    qa: { href: "https://bucket.s3.eu-west-1.amazonaws.com/scene/qa.tif", roles: ["data"] },
    metadata: { href: "https://files.example.test/scene.xml", roles: ["metadata"] }
  };
  return importItems(item, "fixture");
}

test("Pro handoff retains mixed-source companion assets without claiming access or exporting provenance", () => {
  const value = drafts();
  const before = structuredClone(value);
  const report = proAccessHandoff(value, "coastal", "https://catalog.example.test/stac");
  assert.equal(report.assets.length, 3);
  assert.deepEqual(report.assets.map(asset => asset.assetKey), ["visual", "qa", "metadata"]);
  assert.equal(report.assetOrigins.length, 3);
  assert.equal(report.accessVerified, false);
  assert.equal(report.stacApi, "https://catalog.example.test/stac");
  assert.ok(report.instructions.some(text => text.includes(".acs")));
  assert.deepEqual(value, before);
  assert.equal("origin" in report, false);
});

test("static handoff does not claim an API is hosted and rejects credential-bearing URLs", () => {
  assert.equal(proAccessHandoff(drafts(), "coastal").stacApi, undefined);
  assert.throws(() => proAccessHandoff(drafts(), "coastal", "https://catalog.example.test/stac?token=secret"));
  const value = drafts();
  value[0].href += "?sig=secret";
  assert.throws(() => proAccessHandoff(value, "coastal"));
});

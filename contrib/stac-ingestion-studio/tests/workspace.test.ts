import { test } from "node:test";
import assert from "node:assert/strict";
import { boundsFromInput, buildItem, manualDraft, samples } from "../src/domain.ts";
import {
  assetUrl, fileRecord, inventoryState, mergeInventory, parseWorkspace, saveWorkspace,
  validateSource, removeSourceAndDrafts, WORKSPACE_KEY, type Source, type Workspace
} from "../src/workspace.ts";

const file = { path: "scene.tif", size: 12, modified: 10 };
const source = (): Source => ({
  id: "source-1", name: "Coastal", kind: "device", location: "Coastal",
  assetBase: "https://example.org/imagery", inventory: [file]
});
const workspace = (): Workspace => ({
  version: 1, sources: [source()], drafts: [manualDraft()], collection: "coastal", catalog: "https://example.org/stac"
});

test("canonical collection access mode persists and old workspaces retain their previous behavior", () => {
  assert.equal(parseWorkspace(workspace()).canonicalAssets, undefined);
  assert.equal(parseWorkspace({ ...workspace(), canonicalAssets: true }).canonicalAssets, true);
  assert.equal(parseWorkspace({ ...workspace(), canonicalAssets: false }).canonicalAssets, false);
  assert.throws(() => parseWorkspace({ ...workspace(), canonicalAssets: "true" }), /asset access/);
});

test("private browser policy persists group IDs but rejects malformed or contradictory access modes", () => {
  const value = { ...workspace(), browserAssets: true, assetGroups: ["a".repeat(32)] };
  assert.deepEqual(parseWorkspace(value), value);
  assert.equal(parseWorkspace(workspace()).browserAssets, undefined);
  for (const assetGroups of [["invalid"], ["a".repeat(32), "a".repeat(32)], "all", null])
    assert.throws(() => parseWorkspace({ ...value, assetGroups }), /groups/);
  assert.throws(() => parseWorkspace({ ...value, canonicalAssets: true }), /browser access/);
  assert.throws(() => parseWorkspace({ ...value, browserAssets: "true" }), /browser access/);
});

test("source deletion removes only linked drafts, preserves unrelated edits and survives saving", () => {
  for (const kind of ["device", "azure", "s3", "server"] as const) {
    const value = workspace();
    value.sources.push({ ...source(), id: "keep", name: "Keep" });
    const target = value.sources[0];
    target.kind = kind;
    target.location = kind === "azure" ? "https://account.blob.core.windows.net/imagery"
      : kind === "s3" ? "s3://imagery-bucket/test" : kind === "server" ? "/imagery" : "Coastal";
    const linked = { ...manualDraft(), origin: { sourceId: target.id, ...file } };
    const keep = { ...manualDraft(), origin: { sourceId: "keep", ...file } };
    value.drafts.push(linked, keep);
    const original = JSON.stringify(value);
    const result = removeSourceAndDrafts(value, target.id);
    assert.deepEqual(result.sources, [value.sources[1]]);
    assert.deepEqual(result.drafts, [value.drafts[0], keep]);
    assert.equal(JSON.stringify(value), original);
    let saved = "";
    saveWorkspace({ setItem: (_key, text) => { saved = text; } }, result);
    assert.deepEqual(parseWorkspace(JSON.parse(saved)), result);
    assert.throws(() => removeSourceAndDrafts(result, target.id), /no longer available/);
  }
});

test("workspace retains incomplete drafts, source inventory and provenance without file contents", () => {
  const value = workspace();
  value.drafts[0].origin = { sourceId: "source-1", ...file };
  const saved = new Map<string, string>();
  saveWorkspace({ setItem: (key, text) => { saved.set(key, text); } }, value);
  assert.deepEqual(parseWorkspace(JSON.parse(saved.get(WORKSPACE_KEY)!)), value);
  assert.equal(value.drafts[0].datetime, "");
});

test("workspace supports the 500-item collection limit", () => {
  const value = workspace();
  value.drafts = Array.from({ length: 500 }, (_, index) => ({ ...manualDraft(), key: `draft-${index}` }));
  assert.equal(parseWorkspace(value).drafts.length, 500);
  assert.throws(() => parseWorkspace({ ...value, drafts: [...value.drafts, manualDraft()] }), /500-item/);
});

test("source plans validate provider locations without claiming verified access", () => {
  for (const [kind, location] of [
    ["azure", "https://account.blob.core.windows.net/imagery/prefix"],
    ["s3", "s3://imagery-bucket/prefix"], ["server", "/mnt/imagery"], ["server", "\\\\server\\imagery"]
  ] as const) assert.doesNotThrow(() => validateSource({ ...source(), kind, location }));
  for (const [kind, location] of [
    ["azure", "https://account.blob.core.windows.net/imagery?sig=secret"],
    ["azure", "https://example.org/imagery"], ["s3", "s3://bucket/path?token=secret"], ["server", "relative/path"]
  ] as const) assert.throws(() => validateSource({ ...source(), kind, location }));
});

test("source filename timezone is optional, validated and persisted without a default", () => {
  const value = workspace();
  assert.equal(parseWorkspace(value).sources[0].filenameTimezone, undefined);
  value.sources[0].filenameTimezone = "UTC";
  assert.equal(parseWorkspace(value).sources[0].filenameTimezone, "UTC");
  assert.throws(() => parseWorkspace({ ...value,
    sources: [{ ...value.sources[0], filenameTimezone: "local" }] }), /Filename timezone must be UTC/);
  assert.throws(() => parseWorkspace({ ...value,
    sources: [{ ...value.sources[0], filenameTimezone: null }] }), /Filename timezone must be UTC/);
  assert.throws(() => validateSource({ ...source(), filenameTimezone: "local" as "UTC" }),
    /Filename timezone must be UTC/);
});

test("personal Blob sources persist only public sign-in settings and do not migrate existing shared sources", () => {
  const value = workspace();
  const settings = { tenantId: "11111111-1111-4111-8111-111111111111", clientId: "22222222-2222-4222-8222-222222222222" };
  const personal: Source = { ...source(), kind: "azure", location: "https://account.blob.core.windows.net/imagery",
    personalBlob: settings };
  value.sources = [personal];
  assert.deepEqual(parseWorkspace(value).sources[0].personalBlob, settings);
  const legacy = { ...personal };
  delete legacy.personalBlob;
  assert.equal(parseWorkspace({ ...value, sources: [legacy] }).sources[0].personalBlob, undefined);
  for (const invalid of [null, {}, { ...settings, tenantId: "not-a-tenant" },
    { ...settings, clientId: "not-a-client" }, { ...settings, accessToken: "secret" }, { ...settings, clientSecret: "secret" }])
    assert.throws(() => parseWorkspace({ ...value, sources: [{ ...personal, personalBlob: invalid }] }));
  assert.throws(() => validateSource({ ...source(), personalBlob: settings }), /Only Azure/);
});

test("asset mapping preserves source subfolders and encodes file names without traversal", () => {
  assert.equal(assetUrl("https://example.org/imagery/", "scene A/band #1.tif"), "https://example.org/imagery/scene%20A/band%20%231.tif");
  assert.equal(assetUrl("", "scene.tif"), "");
  for (const path of ["../scene.tif", "/scene.tif", "a/../b.tif", "a\\b.tif"])
    assert.throws(() => assetUrl("https://example.org/imagery", path));
  assert.throws(() => assetUrl("https://example.org/imagery?sig=secret", "scene.tif"));
});

test("repeat registration is idempotent and reports changed records without deleting absent files", () => {
  const other = { ...file, path: "other.tif" };
  const first = mergeInventory([file, other], [file]);
  assert.deepEqual([first.added, first.changed, first.unchanged, first.inventory.length], [0, 0, 1, 2]);
  const next = mergeInventory(first.inventory, [{ ...file, size: 15 }, { ...file, path: "new.tif" }]);
  assert.deepEqual([next.added, next.changed, next.unchanged, next.inventory.length], [1, 1, 0, 3]);
});

test("repeat extraction distinguishes existing and changed drafts within each source", () => {
  const draft = { ...samples()[0], origin: { sourceId: "source-1", ...file } };
  assert.equal(inventoryState("source-1", file, [draft]), "in-draft");
  assert.equal(inventoryState("source-1", { ...file, size: 16 }, [draft]), "changed");
  assert.equal(inventoryState("source-2", file, [draft]), "new");
  assert.equal(inventoryState("source-1", file, []), "new");
});

test("credential-bearing draft URLs are not persisted, and storage failures are surfaced", () => {
  const value = workspace();
  let written = false;
  value.drafts[0].href = "https://example.org/a.tif?sig=secret";
  assert.throws(() => saveWorkspace({ setItem: () => { written = true; } }, value), /cannot be saved/);
  assert.equal(written, false);
  assert.throws(() => saveWorkspace({ setItem: () => { throw new Error("Quota exceeded"); } }, workspace()), /Quota/);
});

test("malformed, oversized and ambiguous saved workspaces are rejected", () => {
  for (const value of [
    { ...workspace(), version: 2 },
    { ...workspace(), drafts: [{}] },
    { ...workspace(), sources: [source(), source()] },
    { ...workspace(), sources: Array.from({ length: 21 }, source) },
    { ...workspace(), sources: [{ ...source(), inventory: [file, file] }] },
    { ...workspace(), drafts: [{ ...manualDraft(), origin: { sourceId: "missing", ...file } }] }
  ]) assert.throws(() => parseWorkspace(value));
});

test("inventory and file inspection enforce bounds", () => {
  assert.throws(() => mergeInventory([], Array.from({ length: 501 }, (_, i) => ({ ...file, path: `${i}.tif` }))), /500/);
  assert.deepEqual(fileRecord(new File(["abc"], "scene.tif", { lastModified: 10 })), { ...file, size: 3 });
});

test("loaded cloud inventories exceed a collection size without changing device or collection limits", () => {
  const inventory = Array.from({ length: 2507 }, (_, index) => ({ ...file, path: `folder-${index}/image.tif` }));
  const cloud = { ...source(), kind: "s3" as const, location: "s3://imagery-test/approved/", inventory };
  assert.equal(parseWorkspace({ ...workspace(), sources: [cloud] }).sources[0]!.inventory.length, 2507);
  assert.throws(() => parseWorkspace({ ...workspace(), sources: [{ ...source(), inventory }] }), /500/);
});

test("partial bounds survive saving and never reuse a stale complete export bbox", () => {
  const value = workspace();
  const draft = { ...samples()[0], boundsInput: ["4", "52", "", ""] as [string, string, string, string] };
  value.drafts = [draft];
  const saved = new Map<string, string>();
  saveWorkspace({ setItem: (key, text) => { saved.set(key, text); } }, value);
  const restored = parseWorkspace(JSON.parse(saved.get(WORKSPACE_KEY)!)).drafts[0];
  assert.deepEqual(restored.boundsInput, ["4", "52", "", ""]);
  assert.equal(restored.bbox, null);
  assert.throws(() => buildItem(draft, "coastal", value.catalog), /metadata errors/);
  restored.boundsInput = ["4", "52", "5", "53"];
  assert.deepEqual(buildItem(restored, "coastal", value.catalog).bbox, [4, 52, 5, 53]);
  assert.equal(boundsFromInput(["4", "52", "-", "53"]), null);
  assert.equal(boundsFromInput(["4", "52", "Infinity", "53"]), null);
  assert.equal("boundsInput" in buildItem(restored, "coastal", value.catalog), false);
});

test("legacy saved drafts restore without editable inputs; malformed inputs are rejected", () => {
  const value = workspace();
  value.drafts = [samples()[0]];
  assert.deepEqual(parseWorkspace(value).drafts[0].bbox, value.drafts[0].bbox);
  assert.equal(parseWorkspace(value).drafts[0].boundsInput, undefined);
  for (const boundsInput of ["4,52,5,53", ["4"], [4, 52, 5, 53], ["4", "52", "", "x".repeat(101)]]) {
    assert.throws(() => parseWorkspace({ ...value, drafts: [{ ...value.drafts[0], boundsInput }] }), /invalid/);
  }
});

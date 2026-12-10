import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createPackage, publicEntries, runtimeFiles, verifyPackage } from "../scripts/package.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "studio-package-"));
  t.after(() => rm(directory, { recursive: true }));
  const put = async (path, value = "fixture") => {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), value);
  };
  for (const file of runtimeFiles) await put(file === "server" ? "server/example.mjs" : file);
  await put("server/spatial-capabilities.d.mts", "export declare function spatialCapabilities(): unknown;");
  for (const entry of publicEntries)
    await put(`.validation-dist/${entry}${entry.includes(".") ? "" : "/example.txt"}`);
  await put(".validation-dist/assets/font + symbol (fixture).woff2");
  await put("package.json", JSON.stringify({ name: "stac-ingestion-studio", version: "1.0.0", type: "module",
    scripts: { start: "node server.mjs", dev: "not included" }, dependencies: {} }));
  for (const path of [".studio-identity.json", ".studio-identity.json.setup-code.json", "config/geoportal.json",
    ".studio-publish/private.json", "node_modules/private.txt", "test-results/private.json"])
    await put(path, "private fixture - must not be packaged");
  return { directory, put };
}

test("a distribution contains only allowed runtime inputs and verifies extracted file hashes", async t => {
  const { directory } = await fixture(t);
  const result = await createPackage(directory);
  assert.equal(result.sha256, createHash("sha256").update(await readFile(result.archive)).digest("hex"));
  const installed = join(directory, "installed");
  await mkdir(installed);
  await promisify(execFile)("tar", ["-xzf", result.archive, "-C", installed]);
  const checked = await verifyPackage(installed);
  assert.equal(checked.id, result.id);
  const manifest = JSON.parse(await readFile(join(installed, "package-manifest.json"), "utf8"));
  assert.ok(manifest.files.some(file => file.path === "extractor/camera_metadata.py"));
  assert.ok(manifest.files.some(file => file.path === "extractor/products_vector.py"));
  assert.equal(manifest.files.some(file => /private|node_modules|\.studio-|test-results|config\/geoportal\.json/.test(file.path)), false);
  const metadata = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(metadata.scripts), ["start", "setup", "setup:rotate", "verify"]);
  await writeFile(join(installed, "server.mjs"), "modified");
  await assert.rejects(verifyPackage(installed), /does not match/);
  assert.deepEqual((await readdir(join(directory, ".packages"))).sort(), [`${result.id}.tar.gz`, `${result.id}.tar.gz.sha256`]);
});

test("packaging rejects extra public files and symlinks rather than copying private state", async t => {
  const { directory, put } = await fixture(t);
  await put(".validation-dist/.studio-identity.json", "private fixture");
  await assert.rejects(createPackage(directory), /allowlist/);
  await rm(join(directory, ".validation-dist/.studio-identity.json"));
  await symlink(join(directory, ".studio-identity.json"), join(directory, ".validation-dist/assets/private.json"));
  await assert.rejects(createPackage(directory), /symlink/);
  assert.deepEqual(await readdir(join(directory, ".packages")), []);
});

test("installed package verification rejects manifest traversal and symlink parents", async t => {
  const { directory, put } = await fixture(t);
  const file = { path: "../outside", size: 0, sha256: "0".repeat(64) };
  const save = () => put("package-manifest.json", JSON.stringify({ version: 1, id: "fixture", files: [file] }));
  await save();
  await assert.rejects(verifyPackage(directory), /Invalid package file/);
  await mkdir(join(directory, "real"));
  await symlink(join(directory, "real"), join(directory, "linked"));
  file.path = "linked/entry";
  await save();
  await assert.rejects(verifyPackage(directory), /Invalid installed file/);
});

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const runtimeFiles = [
  "server.mjs", "server", "package-lock.json", "README.md", "INSTALLATION.md", "docs/AUTOMATION-API.md", "docs/PUBLISHING.md",
  "scripts/studio-identity.mjs", "scripts/studio-vault.mjs", "scripts/package.mjs", "scripts/WorkspaceDraft.java", "scripts/VaultServer.java",
  "integrations/geoportal/studio-assets.js", "integrations/geoportal/studio-assets-package.js",
  "integrations/geoportal/README.md",
  "src/asset-policy.ts",
  "src/domain.ts", "src/descriptive-metadata.ts", "src/workspace.ts", "src/blob-location.ts", "src/iso-metadata.ts", "src/formats.ts",
  "extractor/Dockerfile", "extractor/environment.yml", "extractor/extract.py", "extractor/camera_metadata.py",
  "extractor/products.py", "extractor/products_vector.py", "extractor/products_dimap.py", "extractor/products_maxar.py",
  "extractor/product-compatibility.json", "blob.config.example.json",
  "config/sources.example.json", "config/sources.folders.example.json", "config/automation.example.json"
];
export const publicEntries = [
  "index.html", "assets", "branding", "auth-callback.html", "api-explorer.html", "api-explorer.js",
  "test-kit-v3", "test-kit-v3.zip", "aerial-test-v1", "aerial-test-v1.zip"
];
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const execute = promisify(execFile);

async function copyTree(source, destination) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`Package inputs must not be symlinks: ${source}`);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true });
    for (const entry of (await readdir(source)).sort()) {
      if (entry.startsWith(".")) throw new Error(`Hidden files are not package inputs: ${entry}`);
      await copyTree(join(source, entry), join(destination, entry));
    }
  } else {
    if (!info.isFile()) throw new Error(`Package input is not a regular file: ${source}`);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}

async function inventory(directory, prefix = "") {
  const files = [];
  for (const entry of (await readdir(join(directory, prefix))).sort()) {
    const path = prefix ? `${prefix}/${entry}` : entry;
    const info = await lstat(join(directory, path));
    if (info.isDirectory()) files.push(...await inventory(directory, path));
    else {
      if (!info.isFile()) throw new Error(`Unexpected package entry: ${path}`);
      const bytes = await readFile(join(directory, path));
      files.push({ path, size: bytes.length, sha256: digest(bytes) });
    }
  }
  return files;
}

export async function verifyPackage(directory = resolve(".")) {
  const manifest = JSON.parse(await readFile(join(directory, "package-manifest.json"), "utf8"));
  if (manifest.version !== 1 || typeof manifest.id !== "string" || !Array.isArray(manifest.files)
    || !manifest.files.length || new Set(manifest.files.map(file => file.path)).size !== manifest.files.length)
    throw new Error("Invalid package manifest.");
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || /[\\:\u0000-\u001f\u007f]/.test(file.path)
      || file.path.split("/").some(part => !part || part === "." || part === "..")
      || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)
      throw new Error("Invalid package file entry.");
    const parts = file.path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const info = await lstat(join(directory, ...parts.slice(0, i)));
      if (info.isSymbolicLink() || (i < parts.length ? !info.isDirectory() : !info.isFile()))
        throw new Error(`Invalid installed file: ${file.path}`);
    }
    const bytes = await readFile(join(directory, file.path));
    if (bytes.length !== file.size || digest(bytes) !== file.sha256)
      throw new Error(`Package file does not match its manifest: ${file.path}`);
  }
  return { id: manifest.id, files: manifest.files.length, verified: true };
}

export async function createPackage(directory = resolve(".")) {
  const source = resolve(directory);
  const build = join(source, ".validation-dist");
  for (const entry of [".validation-dist", "src", "scripts", "extractor", "config"]) {
    if (!(await lstat(join(source, entry))).isDirectory())
      throw new Error(`Package source directory must not be a symlink: ${entry}`);
  }
  if (!(await lstat(join(source, "package.json"))).isFile()) throw new Error("Package metadata must be a regular file.");
  const entries = (await readdir(build)).sort();
  if (JSON.stringify(entries) !== JSON.stringify([...publicEntries].sort()))
    throw new Error("Build contents differ from the package's public-asset allowlist. Review them before packaging.");
  for (const entry of await readdir(join(source, "server"))) {
    if (!/^[a-z-]+\.mjs$/.test(entry) && !/^[a-z-]+\.d\.mts$/.test(entry))
      throw new Error(`Unexpected server package input: ${entry}`);
  }
  const metadata = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(metadata.version)) throw new Error("Invalid package version.");
  const id = `stac-ingestion-studio-${metadata.version}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const output = join(source, ".packages");
  await mkdir(output, { recursive: true, mode: 0o700 });
  if ((await lstat(output)).isSymbolicLink()) throw new Error("Package output must not be a symlink.");
  const stage = join(output, id), archive = stage + ".tar.gz";
  await mkdir(stage, { mode: 0o700 });
  try {
    for (const file of runtimeFiles) await copyTree(join(source, file), join(stage, file));
    for (const entry of publicEntries) await copyTree(join(build, entry), join(stage, "dist", entry));
    metadata.scripts = {
      start: "node server.mjs",
      setup: "node scripts/studio-identity.mjs setup",
      "setup:rotate": "node scripts/studio-identity.mjs rotate-setup-code",
      verify: "node scripts/package.mjs --verify"
    };
    await writeFile(join(stage, "package.json"), JSON.stringify(metadata, null, 2) + "\n", { flag: "wx" });
    const files = await inventory(stage);
    await writeFile(join(stage, "package-manifest.json"), JSON.stringify({ version: 1, id, files }, null, 2) + "\n", { flag: "wx" });
    await verifyPackage(stage);
    await execute("tar", ["-czf", archive, "-C", stage, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const sha256 = digest(await readFile(archive));
    await writeFile(archive + ".sha256", `${sha256}  ${id}.tar.gz\n`, { flag: "wx" });
    return { id, archive, sha256, files: files.length };
  } catch (error) {
    await rm(archive, { force: true });
    throw error;
  } finally {
    if (!stage.startsWith(output + sep)) throw new Error("Invalid package staging directory.");
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--verify"))
    throw new Error("Usage: node scripts/package.mjs [--verify]");
  console.log(JSON.stringify(await (process.argv[2] ? verifyPackage() : createPackage()), null, 2));
}

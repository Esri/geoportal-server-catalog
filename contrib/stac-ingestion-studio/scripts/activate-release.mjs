import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const hasCode = (error, code) => error instanceof Error && "code" in error && error.code === code;

async function inventory(root, prefix = "") {
  const files = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Release trees must not contain symlinks: ${path}`);
    if (entry.isDirectory()) files.push(...await inventory(root, path));
    else if (entry.isFile()) {
      const bytes = await readFile(join(root, path));
      files.push({ path, bytes, sha256: hash(bytes) });
    } else throw new Error(`Unsupported release entry: ${path}`);
  }
  return files;
}

export async function activateRelease(candidateDirectory, liveDirectory, historyDirectory) {
  const candidate = resolve(candidateDirectory), live = resolve(liveDirectory), history = resolve(historyDirectory);
  const nested = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
  if (nested(candidate, live) || nested(history, live) || nested(history, candidate))
    throw new Error("Candidate, live and release history directories must be separate trees.");
  for (const root of [candidate, live, history]) {
    try {
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Release root must be a directory, not a symlink: ${root}`);
    } catch (error) {
      if (root === candidate || !hasCode(error, "ENOENT")) throw error;
    }
  }
  await mkdir(history, { recursive: true });
  const lock = join(history, "activation.lock");
  await writeFile(lock, `${process.pid}\n`, { flag: "wx" });
  let temporaryHtml;
  try {
    const incoming = await inventory(candidate);
    const html = incoming.find(file => file.path === "index.html");
    if (!html) throw new Error("Candidate index.html is missing.");
    for (const match of html.bytes.toString().matchAll(/\b(?:src|href)="(\/assets\/[^"]+)"/g))
      if (!incoming.some(file => `/${file.path}` === match[1])) throw new Error(`Missing candidate asset: ${match[1]}`);
    await mkdir(live, { recursive: true });
    const previous = await inventory(live);
    const oldFiles = new Map(previous.map(file => [file.path, file.sha256]));
    for (const file of incoming) {
      if (file.path !== "index.html" && oldFiles.has(file.path) && oldFiles.get(file.path) !== file.sha256)
        throw new Error(`Refusing to overwrite an existing asset with different content: ${file.path}`);
    }
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const release = join(history, id);
    await mkdir(release);
    const previousHtml = previous.find(file => file.path === "index.html");
    if (previousHtml) await writeFile(join(release, "previous-index.html"), previousHtml.bytes, { flag: "wx" });
    const metadata = files => files.map(({ path, sha256 }) => ({ path, sha256 }));
    const manifest = { id, candidate: relative(process.cwd(), candidate), previous: metadata(previous), incoming: metadata(incoming) };
    await writeFile(join(release, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    for (const file of incoming) {
      if (file.path === "index.html") continue;
      const target = join(live, file.path);
      await mkdir(dirname(target), { recursive: true });
      try { await writeFile(target, file.bytes, { flag: "wx" }); }
      catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
      if (hash(await readFile(target)) !== file.sha256) throw new Error(`Staged asset verification failed: ${file.path}`);
    }
    for (const file of previous)
      if (hash(await readFile(join(live, file.path))) !== file.sha256) throw new Error(`Live release changed while staging: ${file.path}`);
    temporaryHtml = join(live, `.index-${id}.tmp`);
    await writeFile(temporaryHtml, html.bytes, { flag: "wx" });
    await rename(temporaryHtml, join(live, "index.html"));
    temporaryHtml = undefined;
    await writeFile(join(release, "activated.json"), JSON.stringify({ id, htmlSha256: html.sha256, activatedAt: new Date().toISOString() }) + "\n");
    return { id, newFileCount: incoming.length, retainedFileCount: previous.length, htmlSha256: html.sha256 };
  } finally {
    if (temporaryHtml) await unlink(temporaryHtml).catch(error => { if (!hasCode(error, "ENOENT")) throw error; });
    await unlink(lock);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await activateRelease(process.argv[2] || ".build", "dist", ".releases");
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

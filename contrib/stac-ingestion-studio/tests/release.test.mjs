import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { activateRelease } from "../scripts/activate-release.mjs";
import { prepareContainerAssets } from "../scripts/start-container.mjs";
import { createStaticHandler } from "../server/static.mjs";

async function fixture(run) {
  const root = await mkdtemp(join(process.cwd(), ".stac-release-test-"));
  const candidate = join(root, "candidate"), live = join(root, "live"), history = join(root, "history");
  try {
    await mkdir(join(candidate, "assets"), { recursive: true });
    await mkdir(join(live, "assets"), { recursive: true });
    await writeFile(join(live, "index.html"), '<script src="/assets/old.js"></script>');
    await writeFile(join(live, "assets", "old.js"), 'import("./old-decoder.js")');
    await writeFile(join(live, "assets", "old-decoder.js"), "export default 1");
    await writeFile(join(candidate, "index.html"), '<script src="/assets/new.js"></script>');
    await writeFile(join(candidate, "assets", "new.js"), 'import("./new-decoder.js")');
    await writeFile(join(candidate, "assets", "new-decoder.js"), "export default 2");
    await run({ root, candidate, live, history });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("release activation preserves old lazy assets and backs up HTML before switching", () => fixture(async ({ candidate, live, history }) => {
  const result = await activateRelease(candidate, live, history);
  assert.equal(await readFile(join(live, "index.html"), "utf8"), '<script src="/assets/new.js"></script>');
  assert.equal(await readFile(join(live, "assets", "old-decoder.js"), "utf8"), "export default 1");
  assert.equal(await readFile(join(live, "assets", "new-decoder.js"), "utf8"), "export default 2");
  assert.equal(await readFile(join(history, result.id, "previous-index.html"), "utf8"), '<script src="/assets/old.js"></script>');
}));

test("asset conflicts and missing entry assets leave live HTML and assets unchanged", () => fixture(async ({ candidate, live, history }) => {
  await writeFile(join(candidate, "assets", "old-decoder.js"), "different bytes");
  await assert.rejects(activateRelease(candidate, live, history), /Refusing to overwrite/);
  assert.equal(await readFile(join(live, "assets", "old-decoder.js"), "utf8"), "export default 1");
  await rm(join(candidate, "assets", "old-decoder.js"));
  await rm(join(candidate, "assets", "new.js"));
  await assert.rejects(activateRelease(candidate, live, history), /Missing candidate asset/);
  assert.equal(await readFile(join(live, "index.html"), "utf8"), '<script src="/assets/old.js"></script>');
}));

test("nested release trees and symlink roots/assets are refused before activation", () => fixture(async ({ candidate, live, history }) => {
  await assert.rejects(activateRelease(candidate, live, join(live, "history")), /separate trees/);
  const alias = join(candidate, "..", "candidate-link");
  await symlink(candidate, alias, "dir");
  await assert.rejects(activateRelease(alias, live, history), /not a symlink/);
  await symlink(join(live, "assets", "old.js"), join(candidate, "assets", "alias.js"));
  await assert.rejects(activateRelease(candidate, live, history), /must not contain symlinks/);
  assert.equal(await readFile(join(live, "index.html"), "utf8"), '<script src="/assets/old.js"></script>');
}));

async function serve(root, run) {
  const handler = createStaticHandler(root);
  const server = createServer((req, res) => void handler(req, res, decodeURIComponent(new URL(req.url, "http://localhost").pathname)));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("container replacement activates matching HTML while retaining the complete old public graph", () => fixture(async ({ root, candidate, live }) => {
  const storage = join(root, "persistent-assets");
  await mkdir(join(live, "assets", "nested"));
  const oldGraph = {
    "assets/old.js": 'import("./old-decoder.js")',
    "assets/old-decoder.js": 'import("./nested/worker-a1.js")',
    "assets/nested/worker-a1.js": 'new URL("../texture-a1.png", import.meta.url)',
    "assets/texture-a1.png": "old texture bytes",
    "assets/style-a1.css": '@import "./nested/theme-a1.css";',
    "assets/nested/theme-a1.css": '@font-face{src:url("../font-a1.woff2")}',
    "assets/font-a1.woff2": "old font bytes"
  };
  for (const [path, bytes] of Object.entries(oldGraph)) await writeFile(join(live, path), bytes);
  const oldHtml = '<script src="/assets/old.js"></script><link href="/assets/style-a1.css">';
  await writeFile(join(live, "index.html"), oldHtml);
  const first = await prepareContainerAssets(live, storage);
  await serve(first.live, async base => {
    const response = await fetch(base);
    assert.equal(await response.text(), oldHtml);
  });
  // The old image is gone. Only the public volume survives replacement.
  await rm(live, { recursive: true });
  const next = await prepareContainerAssets(candidate, storage);
  assert.equal(next.live, first.live);
  await mkdir(join(root, "state"));
  await writeFile(join(root, "state", ".studio-identity.json"), "private setup and identity");
  await serve(next.live, async base => {
    const response = await fetch(base);
    assert.equal(await response.text(), await readFile(join(candidate, "index.html"), "utf8"));
    for (const [path, bytes] of Object.entries({ ...oldGraph, "assets/new.js": 'import("./new-decoder.js")', "assets/new-decoder.js": "export default 2" })) {
      const response = await fetch(`${base}/${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), bytes, path);
    }
    for (const path of ["/state/.studio-identity.json", "/history/manifest.json", `/history/${next.id}/previous-index.html`,
      "/%2e%2e%2f%2e%2e%2fstate/.studio-identity.json", "/assets/missing.js"]) {
      const response = await fetch(`${base}${path}`);
      assert.ok([403, 404].includes(response.status), path);
      assert.doesNotMatch(await response.text(), /private setup|<script/);
    }
  });
  // Restarting the same image safely reuses identical bytes.
  await prepareContainerAssets(candidate, storage);
  assert.equal(await readFile(join(next.live, "assets", "old-decoder.js"), "utf8"), oldGraph["assets/old-decoder.js"]);
}));

test("container activation refuses same-name changed chunks before switching HTML or adding files", () => fixture(async ({ root, candidate, live }) => {
  const storage = join(root, "persistent-assets");
  const first = await prepareContainerAssets(live, storage);
  await writeFile(join(candidate, "assets", "old-decoder.js"), "changed bytes at an old URL");
  await assert.rejects(prepareContainerAssets(candidate, storage), /Refusing to overwrite.*old-decoder\.js/);
  assert.equal(await readFile(join(first.live, "index.html"), "utf8"), '<script src="/assets/old.js"></script>');
  assert.equal(await readFile(join(first.live, "assets", "old-decoder.js"), "utf8"), "export default 1");
  await assert.rejects(readFile(join(first.live, "assets", "new.js")), { code: "ENOENT" });
}));

test("Docker startup and Compose persist the activated public tree separately from state", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const compose = await readFile(new URL("../compose.example.yaml", import.meta.url), "utf8");
  const ignore = await readFile(new URL("../.dockerignore", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY scripts\/activate-release\.mjs scripts\/start-container\.mjs \.\/scripts\//);
  assert.match(dockerfile, /STUDIO_DIST=\/assets\/live/);
  assert.match(dockerfile, /CMD \["node", "\/app\/scripts\/start-container\.mjs"\]/);
  assert.match(compose, /studio-state:\/state/);
  assert.match(compose, /studio-assets:\/assets/);
  assert.match(compose, /^  studio-assets:$/m);
  for (const file of ["activate-release.mjs", "start-container.mjs"])
    assert.ok(ignore.split("\n").includes(`!scripts/${file}`));
});

test("the default image carries JDK 21, pinned H2 and both helpers, with the encrypted database on the state volume", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const ignore = (await readFile(new URL("../.dockerignore", import.meta.url), "utf8")).split("\n");
  assert.match(dockerfile, /^FROM workspace-h2 AS default-runtime$/m, "the image Compose builds by default is the H2-capable one");
  assert.match(dockerfile, /--checksum=sha256:[0-9a-f]{64} https:\/\/repo\.maven\.apache\.org\S+\/h2-2\.4\.240\.jar/);
  assert.match(dockerfile, /^COPY scripts\/WorkspaceDraft\.java scripts\/VaultServer\.java \/app\/scripts\/$/m);
  assert.match(dockerfile, /^ENV JAVA_HOME=\/opt\/java\/openjdk STUDIO_H2_JAR=\/opt\/studio-h2\/h2\.jar STUDIO_H2_DIRECTORY=\/state\/h2$/m);
  for (const file of ["WorkspaceDraft.java", "VaultServer.java", "studio-vault.mjs"]) assert.ok(ignore.includes(`!scripts/${file}`), file);
});

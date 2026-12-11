import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { S3Client, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createStorageKeys, readLegacyStorageKeys, storageCredential } from "../server/storage-keys.mjs";
import { createMemoryEngine, createVault } from "../server/vault.mjs";
import { createCloudSources } from "../server/cloud-sources.mjs";
import { createSources, validateSourceConfig, withStorageAccess } from "../server/sources.mjs";

const accountKey = "A".repeat(86) + "==";
const sas = "sv=2024-11-04&ss=b&srt=co&sp=rl&se=2030-01-01T00:00:00Z&sig=c3ludGhldGlj";
const location = "https://testaccount.blob.core.windows.net/imagery/area/";

test("storage rejections retain only allowlisted provider codes, not sensitive error bodies", async () => {
  for (const name of ["SignatureDoesNotMatch", "InvalidAccessKeyId", "ExpiredToken", "AccessDenied", "NoSuchBucket", "untrusted"]) {
    const error = Object.assign(new Error("secret/signed/request"), { name, $metadata: { httpStatusCode: 403 } });
    if (name === "AccessDenied") {
      await assert.rejects(withStorageAccess([{}], async () => { throw error; }, "Key rejected."),
        result => result.status === 403 && !result.needsKey
          && /does not establish that the saved key is invalid/.test(result.message) && !result.message.includes(error.message));
      continue;
    }
    await assert.rejects(withStorageAccess([{}], async () => { throw error; }, "Key rejected."),
      result => result.status === 403 && result.needsKey
        && result.message === (name === "untrusted" ? "Key rejected." : `Key rejected. Storage response: ${name}.`)
        && !result.message.includes(error.message));
  }
});

test("storage credentials validate read/list keys without echoing secrets", () => {
  const mixed = "fIxTuRe/Secret+with=Case";
  assert.equal(storageCredential("s3", { accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: mixed }).secretAccessKey, mixed);
  assert.deepEqual(storageCredential("azure", { key: "?" + sas }), { kind: "azure", sasToken: sas });
  assert.deepEqual(storageCredential("azure", { key: accountKey }), { kind: "azure", accountKey });
  assert.throws(() => storageCredential("azure", { key: sas.replace("sp=rl", "sp=r") }), /read \(r\) and list \(l\)/);
  assert.throws(() => storageCredential("azure", { key: "not a key" }), error => !error.message.includes("not a key"));
  assert.throws(() => storageCredential("azure", { key: sas, extra: 1 }), /SAS token or storage account key/);
  assert.deepEqual(storageCredential("s3", { accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "synthetic/secret" }),
    { kind: "s3", accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "synthetic/secret" });
  assert.throws(() => storageCredential("s3", { accessKeyId: "short", secretAccessKey: "x" }), /access key ID and secret/);
  assert.deepEqual(storageCredential("azure", { key: ` ${accountKey.slice(0, 40)}\n${accountKey.slice(40)} \n` }), { kind: "azure", accountKey });
  assert.deepEqual(storageCredential("azure", { key: `DefaultEndpointsProtocol=https;AccountName=testaccount;AccountKey=${accountKey};EndpointSuffix=core.windows.net` }),
    { kind: "azure", accountKey });
  assert.deepEqual(storageCredential("azure", { key: `BlobEndpoint=https://testaccount.blob.core.windows.net/;SharedAccessSignature=${sas}` }),
    { kind: "azure", sasToken: sas });
  assert.deepEqual(storageCredential("azure", { key: `${location}?${sas}` }), { kind: "azure", sasToken: sas });
  assert.throws(() => storageCredential("azure", { key: "  \n" }), /key field is empty/);
  assert.throws(() => storageCredential("azure", { key: accountKey.slice(0, 60) }), /88 characters/);
  assert.throws(() => storageCredential("server", { key: sas }), /Blob and S3/);
});

test("storage keys are encrypted at rest, user-scoped and removable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-keys-"));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, "keys.json");
  const keys = await createStorageKeys(file);
  const credential = { kind: "azure", sasToken: sas };
  await keys.set("alice", "https://a.blob.core.windows.net/c", credential);
  assert.deepEqual(keys.get("alice", "https://a.blob.core.windows.net/c"), credential);
  assert.equal(keys.get("bob", "https://a.blob.core.windows.net/c"), null);
  const stored = await readFile(file, "utf8");
  assert.ok(!stored.includes("sig=") && !stored.includes("alice"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, "keys.key"))).mode & 0o777, 0o600);
  assert.deepEqual((await createStorageKeys(file)).get("alice", "https://a.blob.core.windows.net/c"), credential);
  assert.equal(await keys.remove("alice", "https://a.blob.core.windows.net/c"), true);
  assert.equal(keys.get("alice", "https://a.blob.core.windows.net/c"), null);
});

test("S3 connections reuse the encrypted key across device requests for the same account only", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-s3-keys-"));
  t.after(() => rm(directory, { recursive: true }));
  const keys = await createStorageKeys(join(directory, "keys.json"));
  const credential = { accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "fIxTuRe/Secret+with=Case" };
  t.mock.method(S3Client.prototype, "send", async function(command) {
    const supplied = await this.config.credentials();
    if (supplied.accessKeyId !== credential.accessKeyId || supplied.secretAccessKey !== credential.secretAccessKey)
      throw Object.assign(new Error("Synthetic denial."), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    if (command instanceof ListObjectsV2Command) return {
      Contents: [{ Key: "coastal/a.tif", Size: 4, LastModified: new Date(0), ETag: '"fixture"' }]
    };
    return { BucketRegion: "eu-west-1" };
  });
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }),
    { keys, worker: async () => ({}), directory: join(directory, "x") });
  const input = { kind: "s3", location: "s3://imagery-test/coastal/", folder: "" };
  const options = { runtimeIdentity: true, paged: true };
  const desktop = await sources.list({ ...input, credential }, "alice", "t", options);
  const restored = createSources(validateSourceConfig({ image: "worker:1", roots: [] }),
    { keys: await createStorageKeys(join(directory, "keys.json")), worker: async () => ({}), directory: join(directory, "restored") });
  const phone = await restored.list(input, "alice", "t", options);
  assert.deepEqual(phone.files, desktop.files);
  assert.deepEqual(keys.get("alice", "s3://imagery-test"), { kind: "s3", ...credential });
  await assert.rejects(sources.list(input, "bob", "t", options), error => error.status === 403 && error.needsKey);
});

test("an unreadable saved credential is an explicit persistence error, not a missing key", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-corrupt-key-"));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, "keys.json");
  const keys = await createStorageKeys(file);
  await keys.set("alice", "scope", { kind: "azure", accountKey });
  await writeFile(join(directory, "keys.key"), Buffer.alloc(32, 1));
  const restored = await createStorageKeys(file);
  assert.throws(() => restored.get("alice", "scope"), error => error.status === 500 && /could not be decrypted/.test(error.message));
  assert.equal(restored.get("bob", "scope"), null);
});
test("saved-key permission denial does not fall back to anonymous access or claim the key is invalid", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-saved-key-denial-"));
  t.after(() => rm(directory, { recursive: true }));
  const keys = await createStorageKeys(join(directory, "keys.json"));
  await keys.set("alice", "s3://imagery-test", { kind: "s3", accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "synthetic" });
  let calls = 0;
  t.mock.method(S3Client.prototype, "send", async function() {
    calls++;
    assert.equal((await this.config.credentials()).accessKeyId, "AKIASYNTHETIC0001");
    throw Object.assign(new Error("Sensitive provider details"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  });
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), { keys });
  await assert.rejects(sources.list({ kind: "s3", location: "s3://imagery-test/coastal/", folder: "" }, "alice", "t",
    { runtimeIdentity: true, paged: true }), error => error.status === 403
      && !error.needsKey && /does not establish that the saved key is invalid/.test(error.message)
      && /AccessDenied/.test(error.message) && !/Sensitive provider/.test(error.message));
  assert.equal(calls, 1);
  assert.ok(keys.get("alice", "s3://imagery-test"));
});
test("a private path asks for a key, a working key is saved, and later reads reuse it", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-keys-"));
  t.after(() => rm(directory, { recursive: true }));
  const keys = await createStorageKeys(join(directory, "keys.json"));
  const seen = [];
  const denied = Object.assign(new Error("denied"), { statusCode: 403, code: "AuthenticationFailed" });
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), { keys, worker: async () => ({}), directory: join(directory, "x"),
    azure: (url, key) => {
      seen.push(key?.sasToken ? "key" : "none");
      return { listBlobsFlat: () => ({ byPage: async function* () {
        if (key?.sasToken !== sas) throw denied;
        yield { segment: { blobItems: [{ name: "area/a.tif", properties: { contentLength: 4, lastModified: new Date(0), etag: "0x8DCAFE0123456789" } }] } };
      } }) };
    } });
  const options = { runtimeIdentity: true };
  await assert.rejects(sources.list({ kind: "azure", location }, "alice", "t", options), error => error.status === 403);
  await assert.rejects(sources.list({ kind: "azure", location, credential: { key: sas.replace("sig=c3", "sig=x") } }, "alice", "t", options),
    error => error.status === 403 && error.needsKey && /did not accept that key/.test(error.message));
  assert.equal(keys.get("alice", "https://testaccount.blob.core.windows.net/imagery"), null);
  const listed = await sources.list({ kind: "azure", location, credential: { key: sas } }, "alice", "t", options);
  assert.deepEqual(listed.files.map(file => [file.path, file.etag]), [["a.tif", '"0x8DCAFE0123456789"']]);
  assert.equal(keys.get("alice", "https://testaccount.blob.core.windows.net/imagery").sasToken, sas);
  assert.equal(await sources.forgetKey({ kind: "azure", location }, "alice"), true);
  assert.deepEqual(seen, ["none", "key", "key"]);
});

test("extraction reuses persisted S3 credentials without credentials in the request", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-saved-extract-"));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, "keys.json");
  const keys = await createStorageKeys(file);
  await keys.set("alice", "s3://imagery-test", { kind: "s3", accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "synthetic" });
  t.mock.method(S3Client.prototype, "send", async function(command) {
    assert.equal(command.constructor.name, "GetObjectCommand");
    assert.equal((await this.config.credentials()).accessKeyId, "AKIASYNTHETIC0001");
    assert.equal(command.input.Key, "coastal/image.tif");
    return { ContentLength: 4, ETag: '"v1"', Body: Readable.from([Buffer.from("test")]) };
  });
  let extracted = false;
  const sources = createSources(validateSourceConfig({ image: "worker:1", roots: [] }), {
    keys: await createStorageKeys(file), directory: join(directory, "extract"),
    worker: async sourceFile => {
      assert.equal((await readFile(sourceFile)).toString(), "test");
      extracted = true;
      return { version: 1, category: "imagery", geometry: null, bbox: null, properties: {},
        asset: { type: "image/tiff", roles: ["data"], "file:size": 4 },
        extensions: [], facts: [], warnings: [], missing: [] };
    }
  });
  await sources.extract({ kind: "s3", location: "s3://imagery-test/coastal/", path: "image.tif", size: 4, etag: '"v1"' },
    "alice", "t", undefined, undefined, true);
  assert.equal(extracted, true);
});

test("the cloud handler accepts a list key, flags private paths and never accepts keys on extract", async () => {
  let received;
  const handler = createCloudSources({
    identity: { authorize: async () => ({ username: "reader", csrf: "csrf" }) },
    targets: () => [], defaultTarget: () => "same",
    sources: {
      cloudTarget: () => "same",
      list: async input => {
        received = input;
        if (!input.credential) throw Object.assign(new Error("private"), { status: 403, needsKey: true });
        return { files: [] };
      },
      extract: async () => ({}), forgetKey: async () => true
    }
  });
  async function request(input, path = "/api/sources/list") {
    const req = Readable.from([Buffer.from(JSON.stringify(input))]);
    req.method = "POST"; req.headers = { "content-type": "application/json", "x-studio-csrf": "csrf" };
    let status, data;
    await handler(req, { writeHead: value => { status = value; }, end: value => { data = JSON.parse(value); } }, new URL(path, "https://studio.example.test"));
    return { status, data };
  }
  assert.deepEqual(await request({ kind: "azure", location }), { status: 403, data: { error: "private", needsKey: true } });
  assert.equal((await request({ kind: "azure", location, credential: { key: sas } })).status, 200);
  assert.deepEqual(received.credential, { key: sas });
  assert.equal((await request({ kind: "azure", location, path: "a.tif", size: 1, modified: 0, etag: '"v"', credential: { key: sas } }, "/api/sources/extract")).status, 400);
  assert.deepEqual(await request({ kind: "azure", location }, "/api/sources/forget-key"), { status: 200, data: { forgotten: true } });
});

test("vault-backed storage keys are sealed per account and source, read synchronously and survive a restart without any file", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-vault-keys-"));
  t.after(() => rm(directory, { recursive: true }));
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const file = join(directory, "keys.json"), scope = "https://a.blob.core.windows.net/c";
  const keys = await createStorageKeys(file, { vault });
  const credential = { kind: "azure", sasToken: sas };
  await keys.set("alice", scope, credential);
  assert.deepEqual(keys.get("alice", scope), credential);
  assert.notEqual(keys.get("alice", scope), keys.get("alice", scope), "callers never share the stored object");
  assert.equal(keys.get("bob", scope), null);
  const id = createHash("sha256").update(`alice\n${scope}`).digest("hex");
  assert.deepEqual(await vault.list("storage_keys"), [id], "the row name reveals neither the account nor the source");
  assert.ok(!(await engine.get("storage_keys", id)).includes("sig="));
  assert.deepEqual(await readdir(directory), [], "no key file or ciphertext file is created");
  assert.deepEqual((await createStorageKeys(file, { vault })).get("alice", scope), credential);
  assert.equal(await keys.remove("alice", scope), true);
  assert.equal(await keys.remove("alice", scope), false);
  assert.equal(keys.get("alice", scope), null);
  assert.deepEqual(await vault.list("storage_keys"), []);
});

test("a damaged vault row blocks only its own account and source, with the same explicit error", async () => {
  const engine = createMemoryEngine(), vault = createVault({ master: randomBytes(32), engine });
  const keys = await createStorageKeys("unused.json", { vault, namespace: "automation_credentials" });
  await keys.set("alice", "scope", { kind: "azure", accountKey });
  await keys.set("bob", "scope", { kind: "azure", accountKey: accountKey.replace("A", "B") });
  const aliceId = createHash("sha256").update("alice\nscope").digest("hex");
  const bobId = createHash("sha256").update("bob\nscope").digest("hex");
  await engine.put("automation_credentials", aliceId, await engine.get("automation_credentials", bobId));
  const restored = await createStorageKeys("unused.json", { vault, namespace: "automation_credentials" });
  assert.throws(() => restored.get("alice", "scope"), error => error.status === 500 && /could not be decrypted/.test(error.message));
  assert.equal(restored.get("bob", "scope").kind, "azure");
  await restored.set("alice", "scope", { kind: "s3", accessKeyId: "AKIASYNTHETIC0001", secretAccessKey: "replacement" });
  assert.equal(restored.get("alice", "scope").kind, "s3");
});

test("legacy encrypted storage keys can be read for migration and report undecryptable entries", async t => {
  const directory = await mkdtemp(join(tmpdir(), "studio-legacy-keys-"));
  t.after(() => rm(directory, { recursive: true }));
  const file = join(directory, "keys.json");
  assert.equal(await readLegacyStorageKeys(file), null);
  const keys = await createStorageKeys(file);
  await keys.set("alice", "scope-a", { kind: "azure", sasToken: sas });
  await keys.set("bob", "scope-b", { kind: "azure", accountKey });
  const legacy = await readLegacyStorageKeys(file);
  assert.equal(legacy.entries.length, 2);
  assert.deepEqual(legacy.unreadable, []);
  const alice = legacy.entries.find(entry => entry.id === createHash("sha256").update("alice\nscope-a").digest("hex"));
  assert.deepEqual(alice.credential, { kind: "azure", sasToken: sas });
  assert.equal(typeof alice.saved, "number");
  const stored = JSON.parse(await readFile(file, "utf8"));
  const [first, second] = Object.keys(stored);
  stored[first].data = stored[second].data;
  await writeFile(file, JSON.stringify(stored));
  const damaged = await readLegacyStorageKeys(file);
  assert.equal(damaged.entries.length, 1);
  assert.deepEqual(damaged.unreadable, [first]);
  await rm(join(directory, "keys.key"));
  await assert.rejects(readLegacyStorageKeys(file), /encryption key/i);
});

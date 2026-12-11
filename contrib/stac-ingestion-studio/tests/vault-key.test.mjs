import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatedKeyName, generateVaultKey, parseVaultKey, resolveVaultKey, VaultKeyError } from "../server/vault-key.mjs";

const posix = process.platform !== "win32";
const material = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7 + 3));
const hex = material.toString("hex"), base64 = material.toString("base64"), base64url = material.toString("base64url");
const keyVaultUrl = "https://studio-kv.vault.azure.net";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "studio-vault-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function keyVault({ value = base64url, tokenStatus = 200, secretStatus = 200, token = "token-for-test" } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("http://169.254.169.254/")) return tokenStatus === 200 ? Response.json({ access_token: token }) : new Response("denied", { status: tokenStatus });
    return secretStatus === 200 ? Response.json({ value }) : new Response("missing", { status: secretStatus });
  };
  return { fetch, calls };
}

test("keys are 32+ random bytes in hex or base64; weak, short and passphrase values are refused without echoing them", () => {
  for (const text of [hex, base64, base64url, ` ${hex}\r\n`]) assert.deepEqual(parseVaultKey(text), material);
  assert.equal(parseVaultKey(Buffer.concat([material, material]).toString("hex")).length, 64);
  for (const weak of ["", undefined, null, "short", hex.slice(2), "00".repeat(32), "ab".repeat(32), "correct horse battery staple correct horse battery",
    base64url.slice(0, 42), base64url + "!", "Pass-Phrase_With_Symbols_But_Short"]) {
    assert.throws(() => parseVaultKey(weak), error => error instanceof VaultKeyError && /generate-key/.test(error.message) && !error.message.includes(String(weak || "\u0000")));
  }
  const generated = generateVaultKey();
  assert.equal(parseVaultKey(generated).length, 32);
  assert.notEqual(generated, generateVaultKey());
});

test("the key tool prints a usable key, writes a private key file once, and refuses relative paths and overwrites", async t => {
  const dir = await directory(t), tool = fileURLToPath(new URL("../scripts/studio-vault.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: "utf8" });

  const printed = run("generate-key");
  assert.equal(printed.status, 0);
  assert.equal(parseVaultKey(printed.stdout).length, 32);
  assert.notEqual(printed.stdout, run("generate-key").stdout);

  const file = join(dir, "vault.key"), written = run("generate-key", "--file", file);
  assert.equal(written.status, 0);
  assert.equal(written.stdout, "", "a key written to a file is not also printed");
  if (posix) assert.equal((await stat(file)).mode & 0o777, 0o600);
  const stored = await readFile(file, "utf8");
  assert.deepEqual((await resolveVaultKey({ env: { STUDIO_VAULT_KEY_FILE: file }, directory: join(dir, "h2") })).key, parseVaultKey(stored));

  const again = run("generate-key", "--file", file);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  assert.equal(await readFile(file, "utf8"), stored);
  for (const args of [["generate-key", "--file", "relative.key"], ["generate-key", "--file"], ["generate-key", "--out", file], ["rotate"], []]) {
    const refused = run(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stdout, "");
  }
});

test("the key comes from the environment, then a file, then Key Vault, then a generated file, and only the generated file is not separated", async t => {
  const dir = await directory(t), file = join(dir, "key.txt");
  await writeFile(file, base64url + "\n");
  const { fetch, calls } = keyVault({ value: generateVaultKey() });
  const env = { STUDIO_VAULT_KEY: hex, STUDIO_VAULT_KEY_FILE: file, STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl };
  assert.deepEqual(await resolveVaultKey({ env, fetch, directory: join(dir, "h2") }), { key: material, source: "environment", separated: true });
  delete env.STUDIO_VAULT_KEY;
  assert.deepEqual(await resolveVaultKey({ env, fetch, directory: join(dir, "h2") }), { key: material, source: "file", separated: true });
  delete env.STUDIO_VAULT_KEY_FILE;
  const vault = await resolveVaultKey({ env, fetch, directory: join(dir, "h2") });
  assert.equal(vault.source, "azure-key-vault");
  assert.equal(vault.separated, true);
  assert.equal(calls.length, 2);
  delete env.STUDIO_VAULT_KEY_VAULT_URL;
  const local = await resolveVaultKey({ env, fetch, directory: join(dir, "h2") });
  assert.equal(local.source, "generated-file");
  assert.equal(local.separated, false);
  assert.equal(calls.length, 2, "Key Vault is not contacted when it is not configured");
});

test("a required vault refuses to invent a key and leaves no generated file behind", async t => {
  const dir = await directory(t);
  await assert.rejects(resolveVaultKey({ env: {}, directory: join(dir, "h2"), required: true }), error => error instanceof VaultKeyError && /STUDIO_VAULT_REQUIRED/.test(error.message));
  await assert.rejects(stat(join(dir, generatedKeyName)), { code: "ENOENT" });
});

test("the generated key lives beside the data directory, is created private, stays stable and is refused when exposed", { skip: !posix }, async t => {
  const dir = await directory(t), h2 = join(dir, "h2"), path = join(dir, generatedKeyName);
  const first = await resolveVaultKey({ env: {}, directory: h2 });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual((await resolveVaultKey({ env: {}, directory: h2 })).key, first.key);
  assert.deepEqual(parseVaultKey(await readFile(path, "utf8")), first.key);
  await chmod(path, 0o644);
  await assert.rejects(resolveVaultKey({ env: {}, directory: h2 }), error => error instanceof VaultKeyError && /private regular file/.test(error.message));
  await chmod(path, 0o600);
  const link = join(await directory(t), generatedKeyName);
  await symlink(path, link);
  await assert.rejects(resolveVaultKey({ env: {}, directory: join(link, "..", "h2") }), error => error instanceof VaultKeyError);
});

test("a key file must be an absolute, small, regular file; a symlink to one works for mounted secrets", async t => {
  const dir = await directory(t), file = join(dir, "key.txt");
  await writeFile(file, hex);
  const read = path => resolveVaultKey({ env: { STUDIO_VAULT_KEY_FILE: path }, directory: join(dir, "h2") });
  assert.deepEqual((await read(file)).key, material);
  if (posix) { await symlink(file, join(dir, "mounted")); assert.deepEqual((await read(join(dir, "mounted"))).key, material); }
  await assert.rejects(read("key.txt"), /absolute/);
  await assert.rejects(read(join(dir, "absent")), /cannot be read/);
  await mkdir(join(dir, "folder"));
  await assert.rejects(read(join(dir, "folder")), /regular file/);
  await writeFile(join(dir, "large"), "a".repeat(5000));
  await assert.rejects(read(join(dir, "large")), /regular file/);
  await writeFile(join(dir, "weak"), "passphrase");
  await assert.rejects(read(join(dir, "weak")), VaultKeyError);
});

test("Key Vault is read with the VM's managed identity over the metadata endpoint and never follows redirects", async () => {
  const { fetch, calls } = keyVault();
  const result = await resolveVaultKey({ env: { STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl + "/" }, fetch, directory: "/unused/h2" });
  assert.deepEqual(result, { key: material, source: "azure-key-vault", separated: true });
  assert.equal(calls[0].url, "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net");
  assert.equal(calls[0].init.headers.Metadata, "true");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[1].url, `${keyVaultUrl}/secrets/studio-vault-key?api-version=7.4`);
  assert.equal(calls[1].init.headers.Authorization, "Bearer token-for-test");
  assert.equal(calls[1].init.redirect, "error");

  const other = keyVault();
  const client = "11111111-2222-3333-4444-555555555555";
  await resolveVaultKey({ env: { STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl, STUDIO_VAULT_KEY_SECRET: "other-name", STUDIO_VAULT_KEY_CLIENT_ID: client }, fetch: other.fetch, directory: "/unused/h2" });
  assert.match(other.calls[0].url, new RegExp(`&client_id=${client}$`));
  assert.equal(other.calls[1].url, `${keyVaultUrl}/secrets/other-name?api-version=7.4`);
});

test("only a real Key Vault address and valid names are accepted, and nothing is sent anywhere else", async () => {
  const { fetch, calls } = keyVault();
  const attempt = env => resolveVaultKey({ env, fetch, directory: "/unused/h2" });
  for (const url of ["http://studio-kv.vault.azure.net", "https://evil.example.com", "https://studio-kv.vault.azure.net.evil.example.com",
    "https://studio-kv.vault.azure.net:8443", "https://studio-kv.vault.azure.net/secrets/other", "https://user:pw@studio-kv.vault.azure.net",
    "https://studio-kv.vault.azure.net?x=1", "https://studio-kv.vault.azure.net#x", "https://ab.vault.azure.net", "not a url"])
    await assert.rejects(attempt({ STUDIO_VAULT_KEY_VAULT_URL: url }), VaultKeyError, url);
  for (const secret of ["bad/name", "bad name", "x".repeat(128), "a?b"])
    await assert.rejects(attempt({ STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl, STUDIO_VAULT_KEY_SECRET: secret }), VaultKeyError, secret);
  await assert.rejects(attempt({ STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl, STUDIO_VAULT_KEY_CLIENT_ID: "not-a-guid" }), VaultKeyError);
  assert.equal(calls.length, 0);
});

test("Key Vault failures are reported without leaking the token or the secret", async () => {
  const env = { STUDIO_VAULT_KEY_VAULT_URL: keyVaultUrl };
  const secret = generateVaultKey();
  for (const [options, label] of [[{ tokenStatus: 403 }, "token refused"], [{ secretStatus: 404 }, "secret missing"], [{ secretStatus: 403 }, "secret forbidden"]]) {
    const { fetch } = keyVault({ ...options, token: "token-must-not-leak", value: secret });
    await assert.rejects(resolveVaultKey({ env, fetch, directory: "/unused/h2" }),
      error => error instanceof VaultKeyError && /managed identity/.test(error.message) && !error.message.includes("token-must-not-leak") && !error.message.includes(secret), label);
  }
  await assert.rejects(resolveVaultKey({ env, directory: "/unused/h2", fetch: async () => { throw new TypeError("network down"); } }),
    error => error instanceof VaultKeyError && error.cause?.message === "network down");
  await assert.rejects(resolveVaultKey({ env, directory: "/unused/h2", fetch: async () => Response.json({}) }), VaultKeyError);
  const weak = keyVault({ value: "weak-secret-value" });
  await assert.rejects(resolveVaultKey({ env, fetch: weak.fetch, directory: "/unused/h2" }),
    error => error instanceof VaultKeyError && /32 random bytes/.test(error.message) && !error.message.includes("weak-secret-value"));
});

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

const minimumBytes = 32;
const keyVaultHost = /^[a-z0-9-]{3,24}\.vault\.azure\.net$/i;
const tokenEndpoint = "http://169.254.169.254/metadata/identity/oauth2/token";
export const generatedKeyName = ".studio-vault.key";

export class VaultKeyError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "VaultKeyError";
  }
}

// Keys are 32+ random bytes in hex or base64. Passphrases are refused: this key protects every Studio secret.
export function parseVaultKey(text) {
  const value = String(text ?? "").trim();
  let bytes;
  if (/^(?:[0-9a-f]{2}){32,}$/i.test(value)) bytes = Buffer.from(value, "hex");
  // Hex digits that miss the hex length rule are a damaged hex key, not base64.
  else if (!/^[0-9a-f]+$/i.test(value) && /^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(value)) bytes = Buffer.from(value, "base64");
  if (!bytes || bytes.length < minimumBytes || new Set(bytes).size < 8)
    throw new VaultKeyError("The vault key must be at least 32 random bytes encoded as hex or base64. Generate one with: node scripts/studio-vault.mjs generate-key");
  return bytes;
}

export const generateVaultKey = () => randomBytes(minimumBytes).toString("base64url");

async function fromFile(path) {
  if (!isAbsolute(path)) throw new VaultKeyError("STUDIO_VAULT_KEY_FILE must be an absolute path.");
  let info;
  try { info = await stat(path); }
  catch (error) { throw new VaultKeyError("STUDIO_VAULT_KEY_FILE cannot be read.", { cause: error }); }
  if (!info.isFile() || info.size > 4096) throw new VaultKeyError("STUDIO_VAULT_KEY_FILE must be a small regular file.");
  return parseVaultKey(await readFile(path, "utf8"));
}

async function fromKeyVault(env, fetch) {
  let vault;
  try { vault = new URL(env.STUDIO_VAULT_KEY_VAULT_URL); }
  catch { throw new VaultKeyError("STUDIO_VAULT_KEY_VAULT_URL must be an https://<name>.vault.azure.net address."); }
  const secret = env.STUDIO_VAULT_KEY_SECRET || "studio-vault-key";
  if (vault.protocol !== "https:" || !keyVaultHost.test(vault.hostname) || vault.port || vault.username || vault.password
    || !/^\/?$/.test(vault.pathname) || vault.search || vault.hash)
    throw new VaultKeyError("STUDIO_VAULT_KEY_VAULT_URL must be an https://<name>.vault.azure.net address.");
  if (!/^[A-Za-z0-9-]{1,127}$/.test(secret)) throw new VaultKeyError("STUDIO_VAULT_KEY_SECRET is not a valid Key Vault secret name.");
  const client = env.STUDIO_VAULT_KEY_CLIENT_ID;
  if (client && !/^[0-9a-f-]{36}$/i.test(client)) throw new VaultKeyError("STUDIO_VAULT_KEY_CLIENT_ID must be a managed identity client id.");
  const reason = "Azure Key Vault could not provide the vault key. Check the VM managed identity and its Key Vault secret 'get' permission.";
  try {
    const query = `?api-version=2018-02-01&resource=${encodeURIComponent("https://vault.azure.net")}${client ? `&client_id=${client}` : ""}`;
    const issued = await fetch(tokenEndpoint + query, { headers: { Metadata: "true" }, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!issued.ok) throw new Error(`token ${issued.status}`);
    const { access_token: token } = await issued.json();
    if (typeof token !== "string" || !token) throw new Error("token missing");
    const response = await fetch(`${vault.origin}/secrets/${secret}?api-version=7.4`,
      { headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`secret ${response.status}`);
    const { value } = await response.json();
    return parseVaultKey(value);
  } catch (error) {
    if (error instanceof VaultKeyError) throw error;
    throw new VaultKeyError(reason, { cause: error });
  }
}

// Development fallback only: the key sits beside the data, so a copy of the state volume carries both.
async function generated(directory) {
  const path = join(dirname(directory), generatedKeyName);
  try {
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { await handle.writeFile(generateVaultKey() + "\n"); } finally { await handle.close(); }
  } catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077)))
    throw new VaultKeyError(`${generatedKeyName} must be a private regular file.`);
  return parseVaultKey(await readFile(path, "utf8"));
}

/**
 * Finds the vault key in order: STUDIO_VAULT_KEY, STUDIO_VAULT_KEY_FILE, Azure Key Vault (VM managed identity),
 * then a generated local file unless the operator requires a separately stored key.
 * `separated` is false only for the generated file, which cannot protect against a copy of the state volume.
 */
export async function resolveVaultKey({ env = process.env, fetch = globalThis.fetch, directory, required = false }) {
  if (env.STUDIO_VAULT_KEY) return { key: parseVaultKey(env.STUDIO_VAULT_KEY), source: "environment", separated: true };
  if (env.STUDIO_VAULT_KEY_FILE) return { key: await fromFile(env.STUDIO_VAULT_KEY_FILE), source: "file", separated: true };
  if (env.STUDIO_VAULT_KEY_VAULT_URL) return { key: await fromKeyVault(env, fetch), source: "azure-key-vault", separated: true };
  if (required) throw new VaultKeyError("STUDIO_VAULT_REQUIRED is set but no vault key was provided. Set STUDIO_VAULT_KEY, STUDIO_VAULT_KEY_FILE or STUDIO_VAULT_KEY_VAULT_URL.");
  return { key: await generated(directory), source: "generated-file", separated: false };
}

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const accountKeyPattern = /^[A-Za-z0-9+/]{86}==$/;
const keyError = message => Object.assign(new Error(message), { status: 400 });

// Validates a user-supplied storage credential without echoing it in errors.
export function storageCredential(kind, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw keyError("Provide the storage key fields.");
  if (kind === "azure") {
    if (Object.keys(value).some(name => name !== "key") || typeof value.key !== "string" || value.key.length > 8000)
      throw keyError("Paste a SAS token or storage account key.");
    // Phone copy/paste often adds spaces or line breaks; keys and SAS tokens never contain whitespace.
    let key = value.key.replace(/\s+/g, "");
    const field = name => key.split(";").find(part => part.toLowerCase().startsWith(name.toLowerCase() + "="))?.slice(name.length + 1);
    if (/AccountKey=|SharedAccessSignature=/i.test(key) && key.includes(";"))
      key = field("SharedAccessSignature") || field("AccountKey") || "";
    else if (/^https:\/\//i.test(key)) key = key.includes("?") ? key.slice(key.indexOf("?") + 1) : "";
    key = key.replace(/^\?/, "");
    if (!key) throw keyError("The key field is empty. Paste key1 or key2 from the storage account's Access keys page, or a SAS token.");
    if (key.length > 4000) throw keyError("Paste a SAS token or storage account key.");
    if (accountKeyPattern.test(key)) return { kind, accountKey: key };
    let params;
    try { params = new URLSearchParams(key); } catch { throw keyError("Paste a valid SAS token or storage account key."); }
    if (!params.get("sig") || !params.get("sp"))
      throw keyError("That isn't a complete storage account key (88 characters ending in ==) or SAS token (with sp= and sig=). Copy key1 or key2 again from Access keys.");
    if (!/r/.test(params.get("sp")) || !/l/.test(params.get("sp")))
      throw keyError("The SAS token needs read (r) and list (l) permissions.");
    return { kind, sasToken: key };
  }
  if (kind === "s3") {
    const accessKeyId = typeof value.accessKeyId === "string" ? value.accessKeyId.trim() : "";
    const secretAccessKey = typeof value.secretAccessKey === "string" ? value.secretAccessKey.trim() : "";
    if (Object.keys(value).some(name => !["accessKeyId", "secretAccessKey"].includes(name))
      || !/^[A-Z0-9]{16,128}$/.test(accessKeyId) || !secretAccessKey || secretAccessKey.length > 256 || /\s/.test(secretAccessKey))
      throw keyError("Enter the S3 access key ID and secret access key.");
    return { kind, accessKeyId, secretAccessKey };
  }
  throw keyError("Storage keys apply to Blob and S3 sources only.");
}

// Per-user storage keys, encrypted at rest with AES-256-GCM. Keys are write-only through the API.
export async function createStorageKeys(file = resolve(process.env.STUDIO_STORAGE_KEYS || ".studio-storage-keys.json")) {
  const keyFile = file.replace(/\.json$/, "") + ".key";
  let secret;
  try { secret = await readFile(keyFile); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    secret = randomBytes(32);
    await writeFile(keyFile, secret, { flag: "wx", mode: 0o600 });
  }
  if (secret.length !== 32) throw new Error("Storage key encryption file is invalid.");
  let entries = {};
  try { entries = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error("Storage key file could not be read."); }
  const id = (user, scope) => createHash("sha256").update(`${user}\n${scope}`).digest("hex");
  let writing = Promise.resolve();
  const persist = () => writing = writing.then(async () => {
    const temp = file + ".tmp";
    await writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, file);
  });
  return {
    get(user, scope) {
      const entry = entries[id(user, scope)];
      if (!entry) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(entry.iv, "base64"));
        decipher.setAAD(Buffer.from(id(user, scope)));
        decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
        return JSON.parse(Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]).toString("utf8"));
      } catch {
        throw Object.assign(new Error("The saved storage credential could not be decrypted. Ask the Studio administrator to check its persistent encryption key; the source and credential have not been removed."), { status: 500 });
      }
    },
    async set(user, scope, credential) {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret, iv);
      cipher.setAAD(Buffer.from(id(user, scope)));
      const data = Buffer.concat([cipher.update(JSON.stringify(credential), "utf8"), cipher.final()]);
      entries[id(user, scope)] = { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"), saved: Date.now() };
      await persist();
    },
    async remove(user, scope) {
      if (!entries[id(user, scope)]) return false;
      delete entries[id(user, scope)];
      await persist();
      return true;
    }
  };
}

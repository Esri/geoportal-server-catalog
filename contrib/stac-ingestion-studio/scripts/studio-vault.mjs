import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { generateVaultKey } from "../server/vault-key.mjs";

const usage = "Usage: node scripts/studio-vault.mjs generate-key [--file ABSOLUTE_PATH]";
const [action, flag, target, extra] = process.argv.slice(2);

try {
  if (action !== "generate-key" || (flag && (flag !== "--file" || !target || extra))) throw new Error(usage);
  const key = generateVaultKey();
  if (!flag) console.log(key);
  else {
    if (!isAbsolute(target)) throw new Error("--file must be an absolute path.");
    const file = await open(target, "wx", 0o600);
    try { await file.writeFile(`${key}\n`); } finally { await file.close(); }
    console.error(`Wrote a new vault key to ${target}. Keep it outside the Studio state volume and back it up: encrypted data cannot be read without it.`);
    if (process.platform === "win32") console.error("Restrict the file's permissions to the account that runs Studio.");
  }
} catch (error) {
  console.error(error.code === "EEXIST" ? "That file already exists and was not changed." : error.message);
  process.exitCode = 1;
}

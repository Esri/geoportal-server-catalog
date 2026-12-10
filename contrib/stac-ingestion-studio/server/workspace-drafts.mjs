import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, realpath, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWorkspace } from "../src/workspace.ts";

const helper = fileURLToPath(new URL("../scripts/WorkspaceDraft.java", import.meta.url));
const maxBytes = 8 * 1024 * 1024;
const failure = (status, message) => Object.assign(new Error(message), { status });
const secret = () => failure(400, "Remove credentials, signed links or inline data before saving an account draft.");
const sensitiveName = /password|passwd|secret|token$|authorization|apikey|privatekey|accountkey|accesskey|credential|signature|cookie|csrf|codeverifier|^(?:sas|sig)$/i;

function checkMetadata(value, depth = 0) {
  if (depth > 64) throw failure(400, "Account draft metadata is nested too deeply.");
  if (typeof value === "string") {
    if (/\bBearer\s+[a-z0-9+/_~.=-]{4,}|\bauthorization:\s*Basic\s+\S|\b(?:password|AccountKey|SharedAccessSignature|client_secret|access_token)\s*[:=]\s*\S|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(value)
      || /\b(?:data:[^,\s]{0,150},|blob:https?:\/\/)/i.test(value)) throw secret();
    for (const [url] of value.matchAll(/\b[a-z][a-z\d+.-]{0,20}:\/\/[^\s<>"|]+/gi)) {
      try {
        const parsed = new URL(url);
        if (parsed.username || parsed.password || [...parsed.searchParams.keys()].some(name =>
          sensitiveName.test(name.replace(/[^a-z]/gi, "")) || /^(?:key|sp|sv|se|x-amz-.+|x-goog-.+)$/i.test(name))) throw secret();
      } catch (error) { if (error.status) throw error; }
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) checkMetadata(entry, depth + 1);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (sensitiveName.test(key.replace(/[^a-z]/gi, ""))) throw secret();
      checkMetadata(entry, depth + 1);
    }
  }
}

async function readDraft(req) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw failure(415, "Send the workspace as application/json.");
  const tooLarge = () => failure(413, "Account draft exceeds the 8 MiB save limit.");
  if (Number(req.headers["content-length"]) > maxBytes) throw tooLarge();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (Object.keys(body).length !== 1 || !Object.hasOwn(body, "workspace")) throw new Error();
    checkMetadata(body.workspace);
    const checked = JSON.stringify(parseWorkspace(body.workspace));
    if (Buffer.byteLength(checked) > maxBytes) throw tooLarge();
    return checked;
  } catch (error) {
    if (error.status) throw error;
    throw failure(400, "Invalid workspace. Review its metadata, source details and stable asset URLs before saving.");
  }
}

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

async function privateDirectory(directory, publicDirectory) {
  if (!isAbsolute(directory) || /[;\r\n]/.test(directory) || process.platform === "win32") throw new Error();
  const parent = await realpath(dirname(directory));
  const path = join(parent, basename(directory)), root = await realpath(publicDirectory);
  if (inside(root, path) || inside(path, root) || /[;\r\n]/.test(path)) throw new Error();
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error();
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (!entry.isFile() || !/^workspace\.(?:mv\.db|lock\.db|temp\.db|tempFile|newFile)$/.test(entry.name)) throw new Error();
  return path;
}

function runH2(java, jar, directory, scope, method, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(java, ["-Xmx128m", "-XX:-UsePerfData", `-Djava.io.tmpdir=${directory}`,
      "--class-path", jar, helper, join(directory, "workspace"), scope, method],
    { timeout: 20000, killSignal: "SIGKILL", maxBuffer: maxBytes + 1, env: { PATH: process.env.PATH } }, (error, stdout) => {
      if (!error) resolve(stdout);
      else reject(failure(503, "H2 could not open the account draft store. Check the JDK, H2 driver, disk and exclusive database access."));
    });
    child.stdin.on("error", () => {}); // Failure is reported by the child completion callback.
    child.stdin.end(input);
  });
}

export function createWorkspaceDrafts({ identity, publicDirectory, env = process.env }) {
  let busy = false;
  return async (req, res, url) => {
    const reply = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      const session = await identity.authorize(req);
      if (!session?.signedIn || !req.studioAccount?.key || !session.portalUrl) throw failure(401, "Sign in to Studio first.");
      if (req.method !== "PUT" && req.method !== "GET") {
        res.setHeader("Allow", "GET, PUT");
        throw failure(405, "Use GET or PUT for an account draft.");
      }
      if (url.search) throw failure(400, "The account draft endpoint does not accept query parameters.");
      if (req.method === "PUT" && (!session.csrf || req.headers["x-studio-csrf"] !== session.csrf))
        throw failure(403, "Refresh your Studio sign-in before saving an account draft.");
      if (!env.STUDIO_H2_DIRECTORY) throw failure(503, "Account draft storage (H2) is not enabled. Browser Save remains available.");
      if (!env.STUDIO_H2_JAR || !isAbsolute(env.STUDIO_H2_JAR))
        throw failure(503, "Account draft storage requires an installed H2 driver.");
      if (busy) throw failure(503, "Account draft storage is busy. Try again shortly.");
      const input = req.method === "PUT" ? await readDraft(req) : "";
      if (busy) throw failure(503, "Account draft storage is busy. Try again shortly.");
      busy = true;
      try {
        let directory;
        try {
          await access(env.STUDIO_H2_JAR, constants.R_OK);
          directory = await privateDirectory(env.STUDIO_H2_DIRECTORY, publicDirectory);
        } catch { throw failure(503, "Account draft storage is unavailable. Check the driver and dedicated private H2 directory."); }
        const scope = createHash("sha256").update(JSON.stringify([session.portalUrl, req.studioAccount.key])).digest("hex");
        const result = await runH2(env.JAVA_HOME ? join(env.JAVA_HOME, "bin", "java") : "java", env.STUDIO_H2_JAR,
          directory, scope, req.method, input);
        if (req.method === "PUT") reply(200, { saved: true });
        else if (!result) throw failure(404, "No account draft has been saved for this Studio account.");
        else reply(200, { workspace: parseWorkspace(JSON.parse(result)) });
      } finally { busy = false; }
    } catch (error) { reply(error.status || 503, { error: error.status ? error.message : "Account draft storage is unavailable." }); }
  };
}

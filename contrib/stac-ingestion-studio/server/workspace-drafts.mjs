import { createHash } from "node:crypto";
import { parseWorkspace } from "../src/workspace.ts";
import { VaultError } from "./vault.mjs";

const namespace = "workspace_drafts";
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
    const checked = parseWorkspace(body.workspace);
    if (Buffer.byteLength(JSON.stringify(checked)) > maxBytes) throw tooLarge();
    return checked;
  } catch (error) {
    if (error.status) throw error;
    throw failure(400, "Invalid workspace. Review its metadata, source details and stable asset URLs before saving.");
  }
}

// Drafts are rows in Studio's encrypted vault, keyed by a hash of the portal and the verified Studio account.
// Without a vault the endpoint is off and the browser keeps its own save.
export function createWorkspaceDrafts({ identity, vault }) {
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
      if (!vault) throw failure(503, "Account draft storage (H2) is not enabled. Browser Save remains available.");
      const draft = req.method === "PUT" ? await readDraft(req) : undefined;
      const scope = createHash("sha256").update(JSON.stringify([session.portalUrl, req.studioAccount.key])).digest("hex");
      let saved;
      try {
        if (draft) await vault.put(namespace, scope, draft);
        else saved = await vault.get(namespace, scope);
      } catch (error) {
        if (error instanceof VaultError) throw failure(503, "Account draft storage could not be read. Ask the Studio operator to inspect its encrypted storage.");
        throw error;
      }
      if (draft) reply(200, { saved: true });
      else if (saved === undefined) throw failure(404, "No account draft has been saved for this Studio account.");
      else reply(200, { workspace: parseWorkspace(saved) });
    } catch (error) { reply(error.status || 503, { error: error.status ? error.message : "Account draft storage is unavailable." }); }
  };
}

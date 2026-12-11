import { isObject } from "../src/domain.ts";
import { JobError } from "./jobs.mjs";

const ROUTES = new Set(["poll", "result", "cancel", "dismiss"]);
const ID = /^[A-Za-z0-9-]{1,64}$/;
const SEEN_LIMIT = 100;
const BODY_LIMIT = 8192;

/** The browser's view of background work: poll for progress, read a finished result, cancel, or dismiss. */
export function createJobsApi({ identity, jobs }) {
  return async (req, res, url) => {
    const json = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      const route = url.pathname.slice("/api/jobs/".length);
      if (req.method !== "POST" || !ROUTES.has(route)) throw new JobError(405, "Use a supported background job operation.");
      const session = await identity.authorize(req);
      const owner = req.studioAccount?.key;
      if (typeof owner !== "string" || !owner) throw new JobError(401, "Sign in to Studio to see background work.");
      // A session token is always required: background work is a browser feature, never an automation credential's.
      if (typeof session?.csrf !== "string" || req.headers["x-studio-csrf"] !== session.csrf)
        throw new JobError(403, "Invalid Studio request token. Refresh your Studio sign-in.");
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new JobError(415, "Send application/json.");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > BODY_LIMIT) throw new JobError(413, "Background job requests are limited to 8 KiB.");
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw new JobError(400, "Invalid background job JSON."); }
      if (!isObject(input)) throw new JobError(400, "Invalid background job request.");
      if (route === "poll") {
        if (Object.keys(input).some(key => key !== "seen")) throw new JobError(400, "Invalid background job request.");
        const seen = input.seen ?? {};
        const entries = isObject(seen) ? Object.entries(seen) : null;
        if (!entries || entries.length > SEEN_LIMIT || entries.some(([id, seq]) => !ID.test(id) || !Number.isSafeInteger(seq) || seq < 0))
          throw new JobError(400, "Invalid background job request.");
        json(200, jobs.poll(owner, seen));
        return;
      }
      if (Object.keys(input).some(key => key !== "id") || typeof input.id !== "string" || !ID.test(input.id))
        throw new JobError(400, "Invalid background job request.");
      if (route === "result") json(200, await jobs.result(owner, input.id));
      else if (route === "cancel") json(200, jobs.cancel(owner, input.id));
      else { jobs.dismiss(owner, input.id); json(200, { dismissed: true }); }
    } catch (error) {
      const known = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
      if (!res.destroyed) json(known ? error.status : 500,
        { error: known ? error.message : "Studio could not complete that background job request." });
    }
  };
}

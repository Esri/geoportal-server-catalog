import { fromIni } from "@aws-sdk/credential-providers";
import { Sha256 } from "@smithy/core/checksum";
import { HttpRequest } from "@smithy/core/transport";
import { SignatureV4 } from "@smithy/signature-v4";
import { isObject } from "../src/domain.ts";
import { publicGet, readHarvestJson } from "./harvest-http.mjs";
import { SourceError } from "./sources.mjs";

const pageSize = 50;
const pageLimit = 10;
const assetIdentifier = /^asset-[a-fA-F\d]{32}$/;

function safeKey(key) {
  return typeof key === "string" && key.length > 0 && key.length <= 2048 && key.isWellFormed() && !/[\\?#%:\u0000-\u001f\u007f]/.test(key)
    && key.split("/").every(part => part && part !== "." && part !== "..");
}

function fileSummary(file, assetId, project) {
  if (!isObject(file) || file.assetId !== assetId || typeof file.fileId !== "string" || !/^file-[a-f\d]{32}$/i.test(file.fileId)
    || typeof file.path !== "string" || !safeKey(file.path.replace(/^\//, "")) || !Number.isSafeInteger(file.size) || file.size < 0)
    throw new SourceError(422, "Invalid or out-of-asset SDMA file.");
  const result = { fileId: file.fileId, path: file.path, name: file.path.split("/").at(-1), size: file.size };
  if (Number.isFinite(file.mtime)) result.mtime = file.mtime;
  const bucket = project.s3BucketName, key = file.objectKey;
  const prefix = typeof project.rootPrefix === "string" ? project.rootPrefix.replace(/\/$/, "") : null;
  if (typeof bucket === "string" && /^(?!\d+\.\d+\.\d+\.\d+$)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
    && safeKey(key) && Buffer.byteLength(key) <= 1024 && (prefix === "" || safeKey(prefix) && key.startsWith(prefix + "/"))) {
    result.s3Bucket = bucket; result.objectKey = key;
    result.s3Uri = `s3://${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  } else result.s3ReferenceNote = "No safe object key under the reported project bucket/prefix; no S3 reference generated.";
  return result;
}

function assetSummary(asset, source) {
  if (!isObject(asset) || typeof asset.assetId !== "string" || !assetIdentifier.test(asset.assetId)
    || asset.libraryId !== undefined && asset.libraryId !== source.libraryId || asset.projectId !== undefined && asset.projectId !== source.projectId)
    throw new SourceError(422, "Invalid or out-of-project SDMA asset.");
  const summary = { assetId: asset.assetId };
  for (const key of ["assetName", "assetState"]) if (typeof asset[key] === "string" && !/https?:\/\//i.test(asset[key])) summary[key] = asset[key];
  for (const key of ["createdAt", "updatedAt", "fileCount", "totalSize"]) if (Number.isFinite(asset[key])) summary[key] = asset[key];
  return summary;
}

function signWithinDeadline(signer, request, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    signer.sign(request).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createSdmaSource(settings, dependencies = {}) {
  if (!settings) return null;
  let entries;
  try { entries = JSON.parse(settings); } catch { throw new Error("Invalid SDMA source configuration JSON."); }
  if (!Array.isArray(entries) || !entries.length || entries.length > 50) throw new Error("Invalid SDMA source configuration.");
  const connections = new Map();
  for (const entry of entries) {
    if (!isObject(entry) || Object.keys(entry).some(k => !["id", "endpoint", "libraryId", "projectId", "accounts", "profile"].includes(k))
      || typeof entry.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(entry.id) || connections.has(entry.id)
      || typeof entry.profile !== "string" || !/^[\w.-]{1,128}$/.test(entry.profile)
      || typeof entry.libraryId !== "string" || !/^library-[a-f\d]{32}$/i.test(entry.libraryId)
      || typeof entry.projectId !== "string" || !/^project-[a-f\d]{32}(-[a-f\d]{32})?$/i.test(entry.projectId)
      || !Array.isArray(entry.accounts) || !entry.accounts.length || entry.accounts.length > 100
      || entry.accounts.some(a => typeof a !== "string" || !/^[^:*\s]{1,128}:[^:*\s]{1,200}$/.test(a)))
      throw new Error("Invalid SDMA source configuration.");
    // Only the documented standard API Gateway endpoint/stage. A custom
    // domain or a caller-provided base must never receive this signature.
    const region = typeof entry.endpoint === "string" && /^https:\/\/[a-z0-9]{10}\.execute-api\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com\/2025-04-18$/.exec(entry.endpoint)?.[1];
    if (!region) throw new Error("Expected a standard SDMA API Gateway 2025-04-18 endpoint.");
    connections.set(entry.id, { ...entry, region });
  }
  return {
    async harvest(id, account, assetId) {
      const source = connections.get(id);
      if (!source?.accounts.includes(account)) throw new SourceError(403, "No approved SDMA project for this Studio account and connection.");
      if (assetId !== undefined && (typeof assetId !== "string" || !assetIdentifier.test(assetId)))
        throw new SourceError(400, "Provide one SDMA asset ID from this project.");
      const signal = AbortSignal.timeout(30000);
      const profile = dependencies.credentials ? () => dependencies.credentials
        : fromIni({ profile: source.profile, clientConfig: { region: source.region, maxAttempts: 1 } });
      const signer = new SignatureV4({ region: source.region, service: "execute-api", sha256: Sha256,
        credentials: async () => {
          const credentials = await profile();
          if (!credentials?.sessionToken) throw new SourceError(503, "Configure an approved SDMA profile that issues temporary AWS credentials.");
          return credentials;
        } });
      const base = `${source.endpoint}/iam/libraries/${source.libraryId}/projects/${source.projectId}`;
      const records = [], ids = new Set(), tokens = new Set();
      const budget = { remaining: 8 * 1024 ** 2 };
      async function read(url) {
        try {
          const request = await signWithinDeadline(signer, new HttpRequest({ method: "GET", protocol: "https:", hostname: url.hostname,
            path: url.pathname, query: Object.fromEntries(url.searchParams), headers: { host: url.host, accept: "application/json" } }), signal);
          const response = await (dependencies.fetch || publicGet)(url.href, { method: "GET", signal, redirect: "manual", headers: request.headers });
          // A redirect is an error, never a request to forward signed headers.
          return await readHarvestJson(response, 2 * 1024 ** 2, budget);
        } catch (error) {
          if (error instanceof SourceError) throw error;
          throw new SourceError(502, "Cannot read the approved SDMA project. Check its endpoint, region and IAM profile.");
        }
      }
      const project = assetId && await read(new URL(base));
      if (assetId && (project?.projectId !== source.projectId || project?.libraryId !== source.libraryId))
        throw new SourceError(422, "GetProject returned a different SDMA project.");
      const field = assetId ? "files" : "assets";
      const url = new URL(base + "/assets" + (assetId ? `/${assetId}/files` : ""));
      url.searchParams.set("maxResults", String(pageSize));
      for (let pagesFetched = 1; pagesFetched <= pageLimit; pagesFetched++) {
        const page = await read(url);
        if (!Array.isArray(page?.[field]) || page[field].length > pageSize)
          throw new SourceError(422, `SDMA did not return a bounded ${assetId ? "ListFiles" : "ListAssets"} page.`);
        for (const record of page[field]) {
          const summary = assetId ? fileSummary(record, assetId, project) : assetSummary(record, source);
          const key = assetId ? summary.path : summary.assetId;
          if (ids.has(key)) throw new SourceError(422, "Duplicate record in SDMA inventory.");
          ids.add(key); records.push(summary);
        }
        const token = page.nextToken;
        if (token != null && (typeof token !== "string" || !token || token.length > 4096 || tokens.has(token)))
          throw new SourceError(422, "Invalid or repeated SDMA nextToken.");
        if (token == null || pagesFetched === pageLimit) return {
          libraryId: source.libraryId, projectId: source.projectId,
          ...(assetId ? { assetId, files: records, fileCount: records.length } : { assets: records, assetCount: records.length }),
          pagesFetched, truncated: token != null, ...(token != null ? { truncationReason: "Reached the SDMA page limit." } : {})
        };
        tokens.add(token); url.searchParams.set("nextToken", token);
      }
    }
  };
}

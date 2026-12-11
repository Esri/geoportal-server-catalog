import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, open, opendir, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { resolve, extname, join, dirname } from "node:path";
import { canonicalFolder, folderRelative, sameFolder } from "./source-paths.mjs";
import { createSourceWorker } from "./source-worker.mjs";
import { S3Client, ListObjectsV2Command, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { fromIni, fromNodeProviderChain, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import { ManagedIdentityCredential } from "@azure/identity";
import { AnonymousCredential, ContainerClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { storageCredential } from "./storage-keys.mjs";
import { extractedMetadata, isObject, validateUrl } from "../src/domain.ts";
import { assetUrl, safePath, sourceThumbnailPath } from "../src/workspace.ts";
import { parseBlobLocation } from "../src/blob-location.ts";
import { dataCategory, isGeneratedThumbnail, previewOwners } from "../src/formats.ts";

export class SourceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function workerBusy() {
  return Object.assign(new SourceError(429, "Another extraction is running. Wait for it to finish."), { code: "extraction_busy" });
}
const privateStorage = "This storage is private or the path does not exist. Add its read access key below to connect; Studio keeps it encrypted on the server and never shows it again.";
const keyRejected = "Storage did not accept that key for this path. Check that it allows read and list access, has not expired, and belongs to this account or bucket.";
const accessDenied = error => [401, 403, 404].includes(error?.statusCode ?? error?.$metadata?.httpStatusCode)
  || /NoAuthenticationInformation|AuthorizationFailure|AuthenticationFailed|PublicAccessNotPermitted|ResourceNotFound|ContainerNotFound|AccessDenied|NoSuchBucket/.test(`${error?.code || ""} ${error?.name || ""}`);
// Bounds the managed identity probe: hosts without one (for example Docker on a Mac) can otherwise stall for minutes.
export function boundedCredential(credential, ms = 8000) {
  return {
    async getToken(scopes, options = {}) {
      const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(options.abortSignal ? [options.abortSignal] : [])]);
      let stop;
      const aborted = new Promise((_, reject) => {
        stop = () => reject(Object.assign(new Error("Managed identity did not respond."), { name: "CredentialUnavailableError" }));
        signal.addEventListener("abort", stop, { once: true });
      });
      try { return await Promise.race([credential.getToken(scopes, { ...options, abortSignal: signal }), aborted]); }
      finally { signal.removeEventListener("abort", stop); aborted.catch(() => {}); }
    }
  };
}
// Tries public (anonymous) access first, then Studio's runtime identity.
export async function withStorageAccess(clients, operation, denied = clients.length > 1 ? privateStorage : null, context = null) {
  for (const [index, client] of clients.entries()) {
    try { return await operation(client); }
    catch (error) {
      const last = index === clients.length - 1;
      if (!last && accessDenied(error)) continue;
      const code = [error?.code, error?.name].find(value =>
          ["SignatureDoesNotMatch", "InvalidAccessKeyId", "ExpiredToken", "InvalidToken", "AccessDenied", "NoSuchBucket"].includes(value));
      if (code === "AccessDenied") {
        const detail = context
          ? `${context.operation} was denied during source thumbnail preparation. Check ${context.permission} for the applicable bucket or object path, including policy conditions and explicit denies. Catalog publication has not started from this attempt.`
          : "Storage denied the requested operation. Check the identity's permissions and applicable storage policies for this path.";
        throw Object.assign(new SourceError(403, `${detail} AccessDenied does not establish that the saved key is invalid. Storage response: AccessDenied.`),
          { needsKey: !context && denied === privateStorage });
      }
      if (context && (error?.statusCode ?? error?.$metadata?.httpStatusCode) === 404) throw error;
      if (denied && (accessDenied(error) || /Credential/.test(error?.name || ""))) {
        const detail = code ? ` Storage response: ${code}.` : "";
        throw Object.assign(new SourceError(403, denied + detail), { needsKey: true });
      }
      throw error;
    }
  }
}
// Maps a stored-object URL back to the connected location whose saved key can read it.
function storageObject(href) {
  let url;
  try { url = new URL(href); } catch { return null; }
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password || url.port) return null;
  const parts = url.pathname.split("/").slice(1);
  let decoded;
  try { decoded = parts.map(part => decodeURIComponent(part)); } catch { return null; }
  const azure = /^([a-z0-9]{3,24})\.blob\.core\.windows\.net$/.exec(url.hostname);
  const s3Virtual = /^([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\.s3(?:[.-]([a-z]{2}(?:-gov)?-[a-z]+-\d))?\.amazonaws\.com$/.exec(url.hostname);
  const s3Path = /^s3(?:[.-]([a-z]{2}(?:-gov)?-[a-z]+-\d))?\.amazonaws\.com$/.test(url.hostname);
  let kind, location, path;
  if (azure && decoded.length >= 2 && /^[a-z0-9-]{3,63}$/.test(decoded[0])) {
    kind = "azure"; location = `https://${url.hostname}/${decoded[0]}/`; path = decoded.slice(1).join("/");
  } else if (s3Virtual && decoded.length >= 1) {
    kind = "s3"; location = `s3://${s3Virtual[1]}/`; path = decoded.join("/");
  } else if (s3Path && decoded.length >= 2 && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(decoded[0])) {
    kind = "s3"; location = `s3://${decoded[0]}/`; path = decoded.slice(1).join("/");
  } else return null;
  return safePath(path) ? { kind, location, path } : null;
}
function byteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return false;
  let start, end;
  if (!match[1]) { const suffix = Number(match[2]); if (!suffix) return false; start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < size ? { start, end } : false;
}
// Stable HTTPS object URLs for connected buckets, matching Azure's container-URL links.
function s3ObjectBase(bucket, region) {
  const host = region && /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region) ? `s3.${region}.amazonaws.com` : "s3.amazonaws.com";
  return bucket.includes(".") ? `https://${host}/${bucket}/` : `https://${bucket}.${host}/`;
}
function s3Location(value) {
  const parsed = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(value);
  if (!parsed || (parsed[2] && !safePath(parsed[2].replace(/\/$/, ""))))
    throw new SourceError(400, "Use a bucket and safe folder prefix without credentials.");
  const prefix = parsed[2] ? parsed[2].replace(/\/$/, "") + "/" : "";
  return { bucket: parsed[1], prefix, location: `s3://${parsed[1]}/${prefix}` };
}
async function boundedBytes(stream, maximum = 409600) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maximum) throw new SourceError(413, "Stored thumbnail exceeds the bounded image size.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}
export function validateSourceConfig(value) {
  if (!isObject(value) || !Array.isArray(value.roots) || value.roots.length > 20
    || !/^[a-z0-9][a-z0-9./:_-]{1,180}$/.test(value.image || ""))
    throw new Error("Source extraction needs a local image name and up to 20 approved roots.");
  const maxBytes = value.maxBytes ?? 512 * 1024 ** 2;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 4 * 1024 ** 3)
    throw new Error("Extraction maxBytes must be between 1 KiB and 4 GiB.");
  const roots = value.roots.map(root => {
    if (!isObject(root) || !["s3", "azure", "server"].includes(root.kind)
      || typeof root.location !== "string" || !root.location || typeof root.targetId !== "string"
      || !Array.isArray(root.users) || !root.users.length || root.users.length > 100
      || root.users.some(user => typeof user !== "string" || !user || user.length > 200))
      throw new Error("Every source root needs kind, location, targetId and explicit authorized Geoportal usernames.");
    if (root.label !== undefined && (typeof root.label !== "string" || !root.label.trim() || root.label.length > 80))
      throw new Error("Source root labels must contain 1-80 characters.");
    if (root.assetBase && (validateUrl(root.assetBase) || new URL(root.assetBase).search))
      throw new Error("Source asset bases must be stable HTTPS URLs without query strings.");
    if (root.assetAccess !== undefined && (root.kind !== "azure" || root.assetAccess !== "managed-identity"))
      throw new Error("Only Azure roots can opt into managed-identity asset delivery.");
    const result = { ...root };
    if (root.kind === "server") {
      if (!canonicalFolder(root.location))
        throw new Error("Server roots must be canonical absolute paths on the Studio host.");
    } else if (root.kind === "azure") result.parsed = parseBlobLocation(root.location);
    else {
      result.parsed = s3Location(root.location);
      if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(root.region || "")
        || (root.auth !== undefined && root.auth !== "workload")
        || (root.auth === "workload" ? root.profile !== undefined : !/^[\w.@-]{1,100}$/.test(root.profile || "")))
        throw new Error("S3 roots require a region and either an explicit AWS profile or auth: workload.");
      if (root.roleArn !== undefined && !/^arn:aws(?:-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/.test(root.roleArn))
        throw new Error("S3 roleArn must identify an AWS IAM role.");
      if (root.externalId !== undefined && (typeof root.externalId !== "string" || !/^[\w+=,.@:/-]{2,1224}$/.test(root.externalId)))
        throw new Error("S3 externalId is invalid.");
    }
    return result;
  });
  const folders = value.folders ?? [];
  if (!Array.isArray(folders) || folders.length > 20 || new Set(folders.map(folder => folder?.id)).size !== folders.length)
    throw new Error("Configure up to 20 uniquely identified deployment-approved folders.");
  for (const folder of folders) {
    if (!isObject(folder) || !/^[a-z][a-z0-9-]{0,39}$/.test(folder.id || "")
      || typeof folder.label !== "string" || !folder.label.trim() || folder.label.length > 80
      || !canonicalFolder(folder.location) || typeof folder.assetBase !== "string" || !folder.assetBase
      || validateUrl(folder.assetBase) || new URL(folder.assetBase).search || new URL(folder.assetBase).hash)
      throw new Error("Each approved folder needs an ID, label, canonical runtime path and existing stable HTTPS asset base.");
  }
  return { image: value.image, maxBytes, roots, folders: folders.map(({ id, label, location, assetBase }) => ({ id, label, location, assetBase })) };
}
export async function loadSourceConfig(env = process.env) {
  return env.STUDIO_SOURCES_CONFIG ? validateSourceConfig(JSON.parse(await readFile(env.STUDIO_SOURCES_CONFIG, "utf8"))) : null;
}
export function sourceProblem(error) {
  if (error instanceof SourceError) return error;
  const status = error.statusCode || error.$metadata?.httpStatusCode;
  if (status === 412) return new SourceError(409, "Source version changed. Refresh the inventory.");
  if (status === 401 || status === 403) return new SourceError(403, "The Studio runtime was denied storage access. Check its scoped read permission and network access.");
  if (status === 404 || error.code === "ENOENT") return new SourceError(404, "Source file or location was not found.");
  if (/ENOTFOUND|EAI_AGAIN/.test(`${error.code || ""} ${error.message || ""}`))
    return new SourceError(404, "That storage account or bucket could not be found. Check the path.");
  if (error.name === "AbortError" || error.name === "TimeoutError") return new SourceError(504, "Source operation timed out. No catalog writes were made.");
  if (/Credential|AuthenticationRequired/.test(error.name || "")) return new SourceError(503, "Studio's cloud runtime identity is unavailable. Configure its Azure managed identity or AWS workload role.");
  console.error("Source extraction failed:", error.name || "Error");
  return new SourceError(503, "Source extraction failed. Check the configured runtime profile, storage connection and worker availability.");
}
function localVersion(stat) {
  return '"' + createHash("sha256").update([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":")).digest("hex") + '"';
}
const productFile = path => /\.(tiff?|jp2|img|jpe?g|png|mp4|mov|m4v|avi|las|laz|e57|gpkg|shp|dbf|shx|prj|cpg|qix|sbn|sbx|xml|json|txt|safe|gml|xsd|dim|imd|rpb|til|hdr|dat|bin|hdf|h5|nc|ntf|nitf|gdbtable|gdbtablx|gdbindexes|gdbindex|freelist|spx|atx)$/i.test(path);
export function productGroups(files) {
  const packages = [], used = new Set(), diagnostics = [];
  const anchors = new Map();
  for (const file of files) {
    if (!/\.gdb\//i.test(file.path)
      && /(?:^|\/)(?:MTD_MSIL1C\.xml|MTD_MSIL2A\.xml|[^/]+_MTL\.(json|xml|txt))$/i.test(file.path)) {
      const key = file.path.replace(/(_MTL)\.(?:json|xml|txt)$/i, "$1.json");
      anchors.set(key, { ...file, path: key });
    }
  }
  const add = (key, prefix, members) => {
    if (members.some(file => used.has(file.path))) throw new SourceError(422, "Overlapping product packages. Put each scene in its own folder.");
    for (const file of members) used.add(file.path);
    packages.push({ key, prefix, files: members.sort((a, b) => a.path.localeCompare(b.path)) });
  };
  const strongPrefixes = [...anchors.values()].map(file => file.path.slice(0, file.path.lastIndexOf("/") + 1));
  const xmlPrefixes = [...new Set(files.filter(file => /\.(xml|dim)$/i.test(file.path)
    && !/\.gdb\//i.test(file.path) && !/\.shp\.xml$/i.test(file.path))
    .map(file => file.path.slice(0, file.path.lastIndexOf("/") + 1)))]
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  const selectedPrefixes = [];
  for (const prefix of xmlPrefixes) {
    if (strongPrefixes.some(strong => prefix.startsWith(strong) || strong.startsWith(prefix))
      || selectedPrefixes.some(parent => prefix.startsWith(parent))) continue;
    selectedPrefixes.push(prefix);
    anchors.set(prefix + "__native_xml__", { path: prefix + "__native_xml__" });
  }
  for (const anchor of anchors.values()) {
    const prefix = anchor.path.slice(0, anchor.path.lastIndexOf("/") + 1);
    const members = files.filter(file => file.path.startsWith(prefix));
    add(anchor.path, prefix, members);
  }
  const gdbPrefixes = [...new Set(files.map(file => {
    const match = /^(.*?\/?[^/]+\.gdb)\//i.exec(file.path);
    return match ? match[1] + "/" : null;
  }).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  for (const prefix of gdbPrefixes) {
    const members = files.filter(file => file.path.startsWith(prefix));
    const datasetPath = prefix.slice(0, -1);
    const parent = datasetPath.slice(0, datasetPath.lastIndexOf("/") + 1);
    add(datasetPath, parent, members);
  }
  for (const file of files.filter(file => /\.gpkg$/i.test(file.path))) {
    if (used.has(file.path)) continue;
    const prefix = file.path.slice(0, file.path.lastIndexOf("/") + 1);
    add(file.path, prefix, [file]);
  }
  const shapefiles = files.filter(file => /\.shp$/i.test(file.path));
  for (const shape of shapefiles) {
    if (used.has(shape.path)) continue;
    const stem = shape.path.slice(0, -4);
    const members = files.filter(file => file.path === shape.path
      || file.path.startsWith(stem + ".") && /^(?:dbf|shx|prj|cpg|qix|sbn|sbx|shp\.xml)$/i.test(file.path.slice(stem.length + 1)));
    const prefix = shape.path.slice(0, shape.path.lastIndexOf("/") + 1);
    add(shape.path, prefix, members);
  }
  const standalone = /\.(?:tiff?|jp2|img|jpe?g|png|mp4|mov|m4v|avi|las|laz|e57|hdf|h5|nc|ntf|nitf)$/i;
  for (const file of files) {
    if (used.has(file.path) || !standalone.test(file.path)) continue;
    const prefix = file.path.slice(0, file.path.lastIndexOf("/") + 1);
    add(file.path, prefix, [file]);
  }
  const unrecognized = files.filter(file => !used.has(file.path));
  if (selectedPrefixes.length)
    diagnostics.push(`${selectedPrefixes.length} XML/DIM scene candidates require native schema validation. Filename discovery does not establish sensor support.`);
  if (unrecognized.length) diagnostics.push(`${unrecognized.length} files have no implemented product manifest reader. No per-band records were created.`);
  return { packages, diagnostics };
}
async function localFile(root, path) {
  if (!safePath(path)) throw new SourceError(400, "Select a safe relative source path.");
  if (!sameFolder(root, await realpath(root))) throw new SourceError(403, "Configured server root must not resolve through symlinks.");
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new SourceError(403, "Source symlinks are not followed.");
  }
  if (!folderRelative(root, await realpath(current))) throw new SourceError(403, "Source escaped its approved root.");
  return current;
}
export function createSources(config, dependencies = {}) {
  const directory = resolve(dependencies.directory || ".studio-extraction");
  const cursorSecret = randomBytes(32);
  const cursorSignature = value => createHmac("sha256", cursorSecret).update(value).digest();
  function encodeCursor(scope, token) {
    const value = Buffer.from(JSON.stringify({ scope, token, expires: Date.now() + 3600000 })).toString("base64url");
    return `${value}.${cursorSignature(value).toString("base64url")}`;
  }
  function decodeCursor(value, scope) {
    if (typeof value !== "string" || value.length > 16000 || !/^[\w-]+\.[\w-]+$/.test(value))
      throw new SourceError(400, "Invalid source page. Refresh the source.");
    const [body, signature] = value.split(".");
    const supplied = Buffer.from(signature, "base64url"), expected = cursorSignature(body);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      throw new SourceError(400, "Source page is no longer valid. Refresh the source.");
    let cursor;
    try { cursor = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); }
    catch { throw new SourceError(400, "Invalid source page. Refresh the source."); }
    if (cursor.scope !== scope || cursor.expires <= Date.now() || typeof cursor.token !== "string" || !cursor.token)
      throw new SourceError(400, "Source page expired or belongs to another connection. Refresh the source.");
    return cursor.token;
  }
  const s3Options = root => ({
    region: root.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
    followRegionRedirects: true, maxAttempts: 1
  });
  const s3Public = root => [
    new S3Client({ ...s3Options(root), credentials: { accessKeyId: "anonymous", secretAccessKey: "anonymous" },
      signer: { sign: async request => request } }),
    ...(root.profile || root.auth === "workload" || process.env.STUDIO_AWS_RUNTIME_CREDENTIALS === "true"
      ? [new S3Client({ ...s3Options(root), credentials: s3Credentials(root) })] : [])
  ];
  function s3Credentials(root) {
    const source = root.profile ? fromIni({ profile: root.profile }) : fromNodeProviderChain();
    return root.roleArn ? fromTemporaryCredentials({
      masterCredentials: source, clientConfig: { region: root.region },
      params: { RoleArn: root.roleArn, RoleSessionName: "stac-studio",
        ...(root.externalId ? { ExternalId: root.externalId } : {}) }
    }) : source;
  }
  const s3Keyed = (root, key) => new S3Client({ ...s3Options(root),
    credentials: { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey } });
  const azureOptions = { retryOptions: { maxTries: 1, tryTimeoutInMs: 30000 } };
  const azurePublic = url => [
    new ContainerClient(url, new AnonymousCredential(), azureOptions),
    ...(process.env.STUDIO_AZURE_MANAGED_IDENTITY === "true"
      ? [new ContainerClient(url, boundedCredential(new ManagedIdentityCredential()), azureOptions)] : [])
  ];
  const azureKeyed = (url, key) => key.sasToken
    ? new ContainerClient(`${url}?${key.sasToken}`, new AnonymousCredential(), azureOptions)
    : new ContainerClient(url, new StorageSharedKeyCredential(new URL(url).hostname.split(".")[0], key.accountKey), azureOptions);
  const keyScope = (kind, selected) => kind === "azure" ? selected.containerUrl : `s3://${selected.bucket}`;
  // Explicit and saved keys are tried alone; service roots retain their configured identity.
  function storageClients(kind, root, selected, user, key = null) {
    const service = kind === "s3" && (root.profile || root.auth === "workload");
    if (service && key) throw new SourceError(400, "This approved S3 connection uses a service role; do not supply access keys.");
    const saved = !service && !key ? dependencies.keys?.get(user, keyScope(kind, selected)) : null;
    if (!key && saved?.kind === kind) key = saved;
    const denied = saved?.kind === kind
      ? "Storage access using the saved credential failed. Your source registration is still saved."
      : key ? keyRejected : privateStorage;
    if (dependencies[kind]) return { clients: [dependencies[kind](kind === "azure" ? selected.containerUrl : root, key)],
      denied: service ? null : denied };
    const keyed = item => kind === "azure" ? azureKeyed(selected.containerUrl, item) : s3Keyed(root, item);
    if (key) return { clients: [keyed(key)], denied };
    // Approved S3 service roots never fall back to a user's broader saved key.
    if (service)
      return { clients: [new S3Client({ ...s3Options(root), credentials: s3Credentials(root) })],
        denied: null };
    const clients = kind === "azure" ? azurePublic(selected.containerUrl) : s3Public(root);
    return { clients, denied: privateStorage };
  }
  let active = false, packageActive = false, configuring = false;
  let configuredRoots = config?.roots || [];
  const dockerWorker = config ? createSourceWorker(config.image) : null;
  function authorize(kind, location, user, targetId, runtimeIdentity = false) {
    if (configuring) throw new SourceError(409, "Source access settings are being saved. Try again after setup finishes.");
    if (!config) throw new SourceError(503, "Source extraction is not configured.");
    if (!["s3", "azure", "server"].includes(kind) || typeof location !== "string" || location.length > 2000)
      throw new SourceError(400, "Select a supported source kind and location.");
    let selected = null;
    if (kind === "s3") selected = s3Location(location);
    if (kind === "azure") {
      try { selected = parseBlobLocation(location); }
      catch { throw new SourceError(400, "Use a valid Azure Blob container or folder URL without credentials."); }
    }
    if (kind === "server" && !canonicalFolder(location)) throw new SourceError(400, "Use a canonical absolute path on the Studio runtime, not the browser device.");
    let root = configuredRoots.filter(root => root.kind === kind
      && (Array.isArray(targetId) ? targetId.includes(root.targetId) : root.targetId === targetId) && root.users.includes(user) && (
      kind === "server" ? folderRelative(root.location, location) !== null
        : kind === "s3" ? selected.bucket === root.parsed.bucket && selected.prefix.startsWith(root.parsed.prefix)
          : selected.containerUrl === root.parsed.containerUrl && selected.prefix.startsWith(root.parsed.prefix)))
      .sort((a, b) => (b.parsed?.prefix.length || 0) - (a.parsed?.prefix.length || 0))[0];
    if (!root && kind === "s3" && configuredRoots.some(entry => entry.kind === "s3"
      && (entry.profile || entry.auth === "workload") && entry.parsed.bucket === selected.bucket))
      throw new SourceError(403, "This account, destination or prefix is not approved for that S3 service connection.");
    if (!root && runtimeIdentity && ["azure", "s3"].includes(kind)) {
      root = { kind, targetId, users: [user], assetBase: "", region: null, profile: null, connected: true,
        parsed: { prefix: selected.prefix } };
    }
    if (!root) throw new SourceError(403, "This account and destination are not approved for that source root.");
    if (kind === "server" && resolve(location) !== location) throw new SourceError(400, "Use a canonical server path.");
    return { root, selected };
  }
  async function list(input, user, targetId, options = {}) {
    const { kind, location } = input;
    const { root, selected } = authorize(kind, location, user, targetId, options.runtimeIdentity === true);
    const paged = options.paged === true && ["azure", "s3"].includes(kind) && !options.products;
    const hierarchy = input.folder !== undefined;
    if (hierarchy && (!paged || typeof input.folder !== "string" || input.folder !== "" && !safePath(input.folder)))
      throw new SourceError(400, "Choose a safe relative source folder.");
    const folder = hierarchy ? input.folder : "";
    const prefix = (selected?.prefix || "") + (folder ? folder + "/" : "");
    const rootVersion = createHash("sha256").update(JSON.stringify(root)).digest("hex");
    const scope = JSON.stringify([kind, selected?.location, user, targetId, rootVersion, ...(hierarchy ? [folder] : [])]);
    if (input.cursor !== undefined && (!paged || input.credential !== undefined))
      throw new SourceError(400, "Source pages cannot override connection credentials.");
    const continuation = input.cursor === undefined ? undefined : decodeCursor(input.cursor, scope);
    let nextToken;
    let key = null;
    if (input.credential !== undefined) {
      if (!["azure", "s3"].includes(kind) || !dependencies.keys) throw new SourceError(400, "Storage keys apply to Blob and S3 sources only.");
      try { key = storageCredential(kind, input.credential); }
      catch (error) { throw new SourceError(400, error.message); }
    }
    const access = ["azure", "s3"].includes(kind) ? storageClients(kind, root, selected, user, key) : null;
    let files = [];
    const folders = [], otherFiles = [];
    const skipped = [];
    let scanned = 0, skippedCount = 0;
    function add(path, size, modified, etag) {
      if (++scanned > 2000) throw new SourceError(422, "More than 2,000 source entries. Choose a smaller folder.");
      if (!safePath(path) || !(options.products ? productFile(path) : dataCategory(path))) {
        skippedCount++;
        if (hierarchy && safePath(path)) otherFiles.push(path);
        if (skipped.length < 20) skipped.push({ path, reason: "Unsupported format or relative path." });
        return;
      }
      if (files.length >= (options.products ? 1024 : 500))
        throw new SourceError(422, `More than ${options.products ? "1,024 product components" : "500 supported files"}. Choose a smaller folder.`);
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(modified) || !/^"[^"\r\n]{1,128}"$/.test(etag))
        throw new SourceError(502, "Storage returned incomplete inventory metadata.");
      files.push({ path, size, modified, etag });
    }
    function immediate(name, directory = false) {
      if (typeof name !== "string" || !name.startsWith(prefix))
        throw new SourceError(502, "Storage returned an out-of-scope folder entry.");
      const relative = name.slice(prefix.length);
      if (!relative && !directory) return null; // Object-storage folder markers are not imagery.
      const leaf = directory && relative.endsWith("/") ? relative.slice(0, -1) : relative;
      if (!leaf || leaf.includes("/") || !safePath(leaf) || directory && !relative.endsWith("/"))
        throw new SourceError(502, "Storage returned an invalid immediate child.");
      return (folder ? folder + "/" : "") + leaf;
    }
    function addFolder(name) {
      const path = immediate(name, true);
      if (folders.includes(path)) throw new SourceError(502, "Storage returned duplicate folders.");
      folders.push(path);
    }
    const signal = AbortSignal.timeout(60000);
    let region = null;
    if (kind === "server") {
      if (!sameFolder(location, await realpath(location)) || !(await lstat(location)).isDirectory())
        throw new SourceError(403, "Server source must be a real directory, not a symlink.");
      let entries = 0;
      async function walk(prefix, depth) {
        if (depth > 16) throw new SourceError(422, "Source nesting exceeds 16 levels.");
        const handle = await opendir(join(location, prefix));
        for await (const entry of handle) {
          signal.throwIfAborted();
          if (++entries > 2000) throw new SourceError(422, "Source scan exceeds 2,000 entries.");
          const path = prefix + entry.name;
          if (entry.isSymbolicLink()) throw new SourceError(403, "Source contains symlinks; choose a symlink-free folder.");
          if (entry.isDirectory()) await walk(path + "/", depth + 1);
          else if (entry.isFile()) {
            const stat = await lstat(await localFile(location, path));
            add(path, stat.size, stat.mtimeMs, localVersion(stat));
          } else throw new SourceError(403, "Source contains a non-regular file.");
        }
      }
      await walk("", 0);
    } else if (kind === "azure") {
      const entries = await withStorageAccess(access.clients, async client => {
        const found = [];
        const listing = hierarchy ? client.listBlobsByHierarchy("/", { prefix, abortSignal: signal })
          : client.listBlobsFlat({ prefix: selected.prefix, abortSignal: signal });
        for await (const page of listing
          .byPage({ maxPageSize: paged ? 500 : 100, ...(continuation ? { continuationToken: continuation } : {}) })) {
          if (hierarchy) {
            if ((page.segment.blobPrefixes?.length || 0) + page.segment.blobItems.length > 500)
              throw new SourceError(502, "Storage exceeded the source page size.");
            for (const entry of page.segment.blobPrefixes || []) addFolder(entry.name);
          }
          for (const file of page.segment.blobItems) {
            if (!file.name.startsWith(selected.prefix)) throw new SourceError(502, "Out-of-scope storage entry.");
            if (hierarchy && immediate(file.name) === null) continue;
            if (paged && found.length >= 500) throw new SourceError(502, "Storage exceeded the source page size.");
            if (!paged && found.length >= 2000) throw new SourceError(422, "More than 2,000 source entries. Choose a smaller folder.");
            found.push(file);
          }
          if (paged) { nextToken = page.continuationToken || undefined; break; }
        }
        return found;
      }, access.denied);
      for (const file of entries)
        add(file.name.slice(selected.prefix.length), file.properties.contentLength, file.properties.lastModified?.getTime(),
          // List Blobs returns unquoted ETags; downloads and If-Match use the quoted header form.
          /^[^"\r\n]{1,128}$/.test(file.properties.etag || "") ? `"${file.properties.etag}"` : file.properties.etag);
    } else {
      const entries = await withStorageAccess(access.clients, async client => {
        const found = [];
        region = null;
        try {
          let token = continuation;
          const seen = new Set();
          do {
            const page = await client.send(new ListObjectsV2Command({
              Bucket: selected.bucket, Prefix: hierarchy ? prefix : selected.prefix,
              ...(hierarchy ? { Delimiter: "/" } : {}),
              MaxKeys: paged ? 500 : 100, ContinuationToken: token
            }), { abortSignal: signal });
            if (hierarchy) {
              if ((page.CommonPrefixes?.length || 0) + (page.Contents?.length || 0) > 500)
                throw new SourceError(502, "Storage exceeded the source page size.");
              for (const entry of page.CommonPrefixes || []) addFolder(entry.Prefix);
            }
            for (const file of page.Contents || []) {
              if (!file.Key?.startsWith(selected.prefix)) throw new SourceError(502, "Out-of-scope S3 entry.");
              if (hierarchy && immediate(file.Key) === null) continue;
              if (paged && found.length >= 500) throw new SourceError(502, "Storage exceeded the source page size.");
              if (!paged && found.length >= 2000) throw new SourceError(422, "More than 2,000 source entries. Choose a smaller folder.");
              found.push(file);
            }
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
            if (page.IsTruncated && (!token || token === continuation || seen.has(token))) throw new SourceError(502, "S3 pagination did not advance.");
            seen.add(token);
            if (paged) { nextToken = token; break; }
          } while (token);
          if (!root.assetBase) {
            try { region = (await client.send(new HeadBucketCommand({ Bucket: selected.bucket }), { abortSignal: signal })).BucketRegion || null; }
            catch { region = null; }
          }
        } finally { client.destroy?.(); }
        return found;
      }, access.denied);
      for (const file of entries) add(file.Key.slice(selected.prefix.length), file.Size, file.LastModified?.getTime(), file.ETag);
    }
    const subfolder = kind === "server" ? folderRelative(root.location, location)
      : selected.prefix.slice(root.parsed.prefix.length).replace(/\/$/, "");
    const bucketBase = kind === "s3" && !root.assetBase ? s3ObjectBase(selected.bucket, region) : "";
    const base = root.assetBase || bucketBase;
    const assetPrefix = root.assetBase ? subfolder : kind === "s3" ? selected.prefix.replace(/\/$/, "") : "";
    if (nextToken && (typeof nextToken !== "string" || nextToken.length > 8192 || nextToken === continuation))
      throw new SourceError(502, "Storage pagination did not advance.");
    if (key) await dependencies.keys.set(user, keyScope(kind, selected), key);
    if (!options.products) {
      const owners = previewOwners(files.map(file => file.path));
      for (const [preview, owner] of owners) {
        const image = files.find(file => file.path === owner);
        image.previews = [...(image.previews || []), preview].sort();
      }
      files = files.filter(file => !owners.has(file.path) && !isGeneratedThumbnail(file.path));
    }
    return { location: selected?.location || location, files, skipped, skippedCount, scanned,
      ...(hierarchy ? { folder, folders, otherFiles } : {}),
      ...(paged ? { nextCursor: nextToken ? encodeCursor(scope, nextToken) : null } : {}),
      readVerified: false, assetBase: base && assetPrefix ? assetUrl(base, assetPrefix) + "/" : base, maxBytes: config.maxBytes };
  }
  async function worker(file, product = false, filename, filenameTimezone) {
    if (dependencies.worker) return dependencies.worker(file, product, filename, filenameTimezone);
    try { return await dockerWorker.extract(file, product, filename, filenameTimezone); }
    catch (error) {
      let result;
      try { result = JSON.parse(error.stdout || "{}"); } catch { /* Non-JSON Docker failures use the runtime error below. */ }
      if (typeof result?.error === "string") throw new SourceError(422, result.error.slice(0, 500));
      console.error("Docker source worker failed:", error.code || error.name);
      throw new SourceError(503, "Docker extraction failed or exceeded its budget. Check the installed Linux worker image and Docker access; container cleanup errors require administrator inspection.");
    }
  }
  async function extract(input, user, targetId, upload, consume, runtimeIdentity = false, account = undefined) {
    if (configuring) throw new SourceError(409, "Source access settings are being saved.");
    if (!config) throw new SourceError(503, "Extraction worker is not configured.");
    if (active || packageActive && !consume) throw workerBusy();
    if (!isObject(input) || typeof input.path !== "string" || !safePath(input.path)
      || !(consume ? productFile(input.path) : dataCategory(input.path) && !isGeneratedThumbnail(input.path)) || !Number.isSafeInteger(input.size)
      || input.size <= 0 || input.size > config.maxBytes)
      throw new SourceError(400, `Select a supported non-empty file within the ${config.maxBytes} byte extraction limit.`);
    if (input.filenameTimezone !== undefined && input.filenameTimezone !== "UTC")
      throw new SourceError(400, "Filename timezone must be UTC when configured.");
    if (upload && input.consent !== true) throw new SourceError(400, "Explicit temporary-upload consent is required.");
    const approved = upload ? null : authorize(input.kind, input.location, user, targetId, runtimeIdentity);
    if (!upload && !/^"[^"\r\n]{1,128}"$/.test(input.etag))
      throw new SourceError(400, "Refresh the inventory to obtain the source version.");
    active = true;
    let temp, clients = [], handle, local;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temp = await mkdtemp(join(directory, "read-"));
      const file = join(temp, "source" + extname(input.path).toLowerCase());
      let stream = upload;
      const signal = AbortSignal.timeout(120000);
      if (!upload && input.kind === "server") {
        local = await localFile(input.location, input.path);
        handle = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== input.size || localVersion(stat) !== input.etag)
          throw new SourceError(409, "Server file changed. Refresh the inventory.");
        stream = handle.createReadStream({ autoClose: false });
      } else if (!upload && input.kind === "s3") {
        const access = storageClients("s3", approved.root, approved.selected, user);
        clients = access.clients;
        const object = await withStorageAccess(clients, client => client.send(new GetObjectCommand({ Bucket: approved.selected.bucket,
          Key: approved.selected.prefix + input.path, IfMatch: input.etag }), { abortSignal: signal }), access.denied);
        if (object.ContentLength !== input.size || object.ETag !== input.etag) {
          object.Body?.destroy();
          throw new SourceError(409, "S3 version changed.");
        }
        stream = object.Body;
      } else if (!upload) {
        const access = storageClients("azure", approved.root, approved.selected, user);
        const object = await withStorageAccess(access.clients, client => client
          .getBlobClient(approved.selected.prefix + input.path)
          .download(0, undefined, { conditions: { ifMatch: input.etag }, abortSignal: signal }), access.denied);
        if (object.contentLength !== input.size || object.etag !== input.etag) {
          object.readableStreamBody?.destroy();
          throw new SourceError(409, "Blob version changed.");
        }
        stream = object.readableStreamBody;
      }
      const output = await open(file, "wx", 0o600);
      const timer = setTimeout(() => stream.destroy(new SourceError(504, "Source transfer timed out.")), 120000);
      let length = 0;
      try {
        for await (const chunk of stream) {
          signal.throwIfAborted();
          length += chunk.length;
          if (length > input.size) throw new SourceError(413, "Source exceeded its reviewed size.");
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
            if (!bytesWritten) throw new SourceError(500, "Temporary file write did not advance.");
            offset += bytesWritten;
          }
        }
      } finally { clearTimeout(timer); await output.close(); }
      if (length !== input.size) throw new SourceError(502, "Source transfer was incomplete.");
      if (handle && localVersion(await handle.stat()) !== input.etag) throw new SourceError(409, "Server file changed during extraction.");
      await chmod(file, 0o444);
      if (consume) return await consume(file);
      const result = await worker(file, false, input.path, input.filenameTimezone);
      if (!isObject(result) || result.version !== 1 || result.category !== dataCategory(input.path))
        throw new SourceError(502, "Extractor returned an unexpected metadata contract.");
      let metadata;
      try { metadata = extractedMetadata(result); }
      catch { throw new SourceError(502, "Extractor returned invalid metadata fields or geometry."); }
      if (metadata.thumbnail && dependencies.thumbnails)
        metadata.thumbnail = await dependencies.thumbnails.stage(metadata.thumbnail, user, targetId, account);
      return metadata;
    } finally {
      try { for (const client of clients) client.destroy?.(); await handle?.close(); }
      finally {
        try { if (temp) await rm(temp, { recursive: true }); }
        finally { active = false; }
      }
    }
  }
  async function writeThumbnail(input, user, targetId, runtimeIdentity = false, account = undefined) {
    if (!config || !dependencies.thumbnails) throw new SourceError(503, "Generated thumbnail storage is not configured.");
    if (!isObject(input) || !["azure", "s3", "server"].includes(input.kind)
      || typeof input.location !== "string" || !safePath(input.path)
      || !/^"[^"\r\n]{1,128}"$/.test(input.etag)
      || typeof input.thumbnailPath !== "string" || input.thumbnailPath !== sourceThumbnailPath(input.path)
      || typeof input.thumbnailHref !== "string" || validateUrl(input.thumbnailHref)
      || typeof input.expectedHref !== "string" || validateUrl(input.expectedHref))
      throw new SourceError(400, "Provide a valid source file and its generated thumbnail reference.");
    const { kind, location, path, etag, thumbnailPath } = input;
    const { root, selected } = authorize(kind, location, user, targetId, runtimeIdentity);
    const bytes = await dependencies.thumbnails.generatedBytes(input.thumbnailHref, user, targetId, account);
    if (kind === "server") {
      const sourceFile = await localFile(location, path);
      if (localVersion(await lstat(sourceFile)) !== etag)
        throw new SourceError(409, "Source file changed after extraction. Refresh and re-extract before importing.");
    }

    let assetBase = root.assetBase || "";
    if (assetBase) {
      const relative = kind === "server" ? folderRelative(root.location, location)
        : selected.prefix.slice(root.parsed.prefix.length).replace(/\/$/, "");
      if (relative) assetBase = assetUrl(assetBase, relative) + "/";
    } else if (kind === "azure") assetBase = selected.location.replace(/\/+$/, "") + "/";
    else if (kind === "s3") {
      const access = storageClients(kind, root, selected, user);
      try {
        const region = (await withStorageAccess(access.clients, client =>
          client.send(new HeadBucketCommand({ Bucket: selected.bucket }), { abortSignal: AbortSignal.timeout(30000) }), access.denied,
          { operation: "S3 HeadBucket (bucket region check)", permission: "s3:ListBucket on the bucket; a prefix-restricted listing grant may not allow HeadBucket" })).BucketRegion;
        assetBase = s3ObjectBase(selected.bucket, region);
        if (selected.prefix) assetBase = assetUrl(assetBase, selected.prefix.replace(/\/$/, "")) + "/";
      } finally { for (const client of access.clients) client.destroy?.(); }
    } else throw new SourceError(409, "This NAS source has no approved HTTPS asset hosting address.");
    const href = assetUrl(assetBase, thumbnailPath);
    if (href !== input.expectedHref)
      throw new SourceError(409, "The reviewed thumbnail URL does not match the approved source location. Refresh the source and review again.");

    const sameBytes = existing => {
      if (!existing.equals(bytes)) throw new SourceError(409, "A different thumbnail already exists at the source path. It was not overwritten.");
      return { href, existed: true };
    };
    if (kind === "server") {
      const parentPath = dirname(thumbnailPath);
      let folder = location;
      if (!sameFolder(folder, await realpath(folder))) throw new SourceError(403, "NAS source folder must not resolve through symlinks.");
      for (const part of parentPath.split("/")) {
        folder = join(folder, part);
        try { await mkdir(folder, { mode: 0o755 }); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
        const stat = await lstat(folder);
        if (!stat.isDirectory() || stat.isSymbolicLink() || folderRelative(location, await realpath(folder)) === null)
          throw new SourceError(403, "Thumbnail path escaped the approved NAS source folder.");
      }
      const destination = join(location, thumbnailPath);
      try {
        const stat = await lstat(destination);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new SourceError(409, "Existing thumbnail is not a regular file.");
        return sameBytes(await readFile(destination));
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      try {
        const file = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
        try { await file.writeFile(bytes); await file.sync(); }
        finally { await file.close(); }
        return { href, existed: false };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        return sameBytes(await readFile(destination));
      }
    }

    const access = storageClients(kind, root, selected, user);
    const signal = AbortSignal.timeout(60000);
    const key = selected.prefix + thumbnailPath;
    const s3Request = (client, command, operation, permission) =>
      withStorageAccess([client], current => current.send(command, { abortSignal: signal }), access.denied,
        { operation, permission });
    async function readExisting(client) {
      try {
        if (kind === "azure") {
          const blob = client.getBlobClient(key);
          const properties = await blob.getProperties({ abortSignal: signal });
          if (properties.contentLength > 409600) throw new SourceError(409, "Existing thumbnail exceeds the supported size.");
          const result = await blob.download(0, properties.contentLength, { conditions: { ifMatch: properties.etag }, abortSignal: signal });
          return await boundedBytes(result.readableStreamBody);
        }
        const properties = await s3Request(client, new HeadObjectCommand({ Bucket: selected.bucket, Key: key }),
          "S3 HeadObject (existing thumbnail check)", "s3:GetObject on the thumbnail; checking a missing object also needs s3:ListBucket to return 404 instead of 403");
        if (properties.ContentLength > 409600) throw new SourceError(409, "Existing thumbnail exceeds the supported size.");
        const result = await s3Request(client, new GetObjectCommand({ Bucket: selected.bucket, Key: key, IfMatch: properties.ETag }),
          "S3 GetObject (existing thumbnail verification)", "s3:GetObject on the thumbnail and any required KMS decryption permission");
        return await boundedBytes(result.Body);
      } catch (error) {
        const status = error.statusCode || error.$metadata?.httpStatusCode;
        if (status === 404 || /BlobNotFound|NoSuchKey|NotFound/.test(`${error.code || ""} ${error.name || ""}`)) return null;
        throw error;
      }
    }
    try {
      return await withStorageAccess(access.clients, async client => {
        if (kind === "azure") {
          const sourceProperties = await client.getBlobClient(selected.prefix + path).getProperties({ abortSignal: signal });
          if (sourceProperties.etag !== etag)
            throw new SourceError(409, "Blob changed after extraction. Refresh and re-extract before importing.");
        } else {
          const sourceProperties = await s3Request(client, new HeadObjectCommand({ Bucket: selected.bucket, Key: selected.prefix + path }),
            "S3 HeadObject (source version check)", "s3:GetObject on the source imagery");
          if (sourceProperties.ETag !== etag)
            throw new SourceError(409, "S3 object changed after extraction. Refresh and re-extract before importing.");
        }
        const existing = await readExisting(client);
        if (existing) return sameBytes(existing);
        try {
          if (kind === "azure") await client.getBlockBlobClient(key).uploadData(bytes, {
            blobHTTPHeaders: { blobContentType: "image/png" }, conditions: { ifNoneMatch: "*" }, abortSignal: signal
          });
          else await s3Request(client, new PutObjectCommand({
            Bucket: selected.bucket, Key: key, Body: bytes, ContentType: "image/png", IfNoneMatch: "*"
          }), "S3 PutObject (create-only thumbnail write)", "s3:PutObject on the thumbnail prefix and any required KMS encryption permissions");
          return { href, existed: false };
        } catch (error) {
          if ((error instanceof SourceError && error.status === 403) || accessDenied(error)) throw error;
          const current = await readExisting(client);
          if (current) return sameBytes(current);
          throw error;
        }
      }, access.denied);
    } finally { for (const client of access.clients) client.destroy?.(); }
  }
  async function productInventory(input, user, targetId, runtimeIdentity = false) {
    if (!isObject(input) || typeof input.kind !== "string" || typeof input.location !== "string"
      || typeof input.key !== "undefined" && (typeof input.key !== "string" || !safePath(input.key)))
      throw new SourceError(400, "Choose an approved source location.");
    const inventory = await list(input, user, targetId, { products: true, runtimeIdentity });
    if (!inventory.assetBase) throw new SourceError(409, "Configure stable HTTPS asset hosting for this source before importing datasets.");
    const grouped = productGroups(inventory.files);
    return { location: inventory.location, assetBase: inventory.assetBase,
      diagnostics: grouped.diagnostics,
      packages: grouped.packages.map(({ key, prefix, files }) => ({ key, prefix, files })) };
  }
  function mapProductAssets(result, group, inventory) {
    const inventoryPaths = new Set(inventory.files.map(file => file.path));
    const entries = Array.isArray(result.items) ? result.items
      : [{ item: result.item, assetPaths: result.facts?.assetPaths, facts: result.facts, warnings: result.warnings }];
    for (const entry of entries) {
      const sourcePaths = {};
      for (const [assetKey, asset] of Object.entries(entry.item.assets)) {
        const sourcePath = entry.assetPaths?.[assetKey] || result.facts?.assetPaths?.[assetKey];
        if (!isObject(asset) || typeof asset.href !== "string" || typeof sourcePath !== "string")
          throw new SourceError(422, "Product asset reference is missing.");
        const reference = sourcePath.startsWith("source:") ? sourcePath.slice("source:".length) : null;
        const candidates = reference === null
          ? [group.prefix + sourcePath]
          : [reference, group.prefix + reference];
        const path = candidates.find(candidate => safePath(candidate) && inventoryPaths.has(candidate)
          && (reference !== null || group.files.some(file => file.path === candidate)));
        if (!path) throw new SourceError(422, "Product asset reference is missing or outside the approved source inventory.");
        asset.href = assetUrl(inventory.assetBase, path);
        sourcePaths[assetKey] = path;
      }
      entry.sourcePaths = sourcePaths;
      entry.item.properties = { ...entry.item.properties,
        "studio:extraction_facts": entry.facts || result.facts || {},
        "studio:extraction_warnings": entry.warnings || result.warnings || [] };
    }
    return { ...result, items: entries };
  }
  async function extractProduct(input, user, targetId, runtimeIdentity = false, mapAssets = false) {
    if (active || packageActive) throw workerBusy();
    if (!isObject(input) || typeof input.kind !== "string" || typeof input.location !== "string"
      || typeof input.key !== "string" || !safePath(input.key)
      || input.files !== undefined && (!Array.isArray(input.files) || !input.files.length || input.files.length > 1024
        || input.files.some(file => !isObject(file) || !safePath(file.path) || typeof file.size !== "number"
          || !Number.isSafeInteger(file.size) || file.size <= 0 || !Number.isFinite(file.modified)
          || typeof file.etag !== "string" || !/^"[^"\r\n]{1,128}"$/.test(file.etag))))
      throw new SourceError(422, "Product package is invalid.");
    packageActive = true;
    let temp;
    try {
      const inventory = await list(input, user, targetId, { products: true, runtimeIdentity });
      if (mapAssets && !inventory.assetBase)
        throw new SourceError(409, "Configure stable HTTPS asset hosting for this source before importing datasets.");
      const group = productGroups(inventory.files).packages.find(candidate => candidate.key === input.key);
      if (!group) throw new SourceError(409, "Product package changed or is no longer available. Refresh the source.");
      if (input.files !== undefined) {
        const supplied = [...input.files].sort((a, b) => a.path.localeCompare(b.path));
        const current = [...group.files].sort((a, b) => a.path.localeCompare(b.path));
        if (JSON.stringify(supplied) !== JSON.stringify(current))
          throw new SourceError(409, "Product package changed. Refresh the source.");
      }
      const files = group.files;
      if (!files.length || files.length > 1024
        || files.reduce((sum, file) => sum + file.size, 0) > config.maxBytes)
        throw new SourceError(422, "Product package exceeds the configured component or total extraction limit.");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temp = await mkdtemp(join(directory, "product-"));
      await chmod(temp, 0o755);
      for (const file of files) {
        await extract({ kind: input.kind, location: input.location, ...file }, user, targetId, undefined, async staged => {
          const relative = file.path.slice(group.prefix.length);
          if (!safePath(relative)) throw new SourceError(422, "Invalid package-relative file path.");
          const destination = join(temp, relative);
          await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
          await copyFile(staged, destination);
          await chmod(destination, 0o444);
        }, runtimeIdentity);
      }
      const current = await list(input, user, targetId, { products: true, runtimeIdentity });
      const currentGroups = productGroups(current.files).packages;
      const currentGroup = currentGroups.find(group => group.key === input.key);
      if (!currentGroup) throw new SourceError(409, "Product package changed while staging. Wait for the next settled version.");
      const members = [...currentGroup.files].sort((a, b) => a.path.localeCompare(b.path));
      const original = [...files].sort((a, b) => a.path.localeCompare(b.path));
      if (JSON.stringify(members) !== JSON.stringify(original))
        throw new SourceError(409, "Product package changed while staging. Wait for the next settled version.");
      const result = await worker(temp, true);
      const validEntries = Array.isArray(result?.items) && result.items.length > 0 && result.items.length <= 5000
        && result.items.every(entry => isObject(entry) && isObject(entry.item)
          && isObject(entry.item.assets) && isObject(entry.assetPaths)
          && Array.isArray(entry.warnings));
      const validLegacy = isObject(result?.item) && isObject(result.facts) && Array.isArray(result.warnings);
      if (!isObject(result) || !isObject(result.facts) || !Array.isArray(result.warnings)
        || !validEntries && !validLegacy)
        throw new SourceError(502, "Product reader returned an invalid scene contract.");
      return mapAssets ? mapProductAssets(result, group, inventory) : result;
    } finally {
      try { if (temp) await rm(temp, { recursive: true }); } finally { packageActive = false; }
    }
  }
  function serviceObject(object, user, targetId) {
    if (object.kind === "azure") {
      if (process.env.STUDIO_AZURE_MANAGED_IDENTITY !== "true") return null;
      const selected = parseBlobLocation(object.location), key = selected.prefix + object.path;
      const root = configuredRoots.filter(root => root.kind === "azure" && root.assetAccess === "managed-identity"
        && root.targetId === targetId && root.users.includes(user) && root.parsed.containerUrl === selected.containerUrl
        && key.startsWith(root.parsed.prefix)).sort((a, b) => b.parsed.prefix.length - a.parsed.prefix.length)[0];
      return root ? { kind: "azure", location: root.parsed.location, path: key.slice(root.parsed.prefix.length), service: true } : null;
    }
    if (object.kind !== "s3") return null;
    const selected = s3Location(object.location);
    const key = selected.prefix + object.path;
    const root = configuredRoots.filter(root => root.kind === "s3" && (root.profile || root.auth === "workload")
      && root.targetId === targetId && root.users.includes(user) && root.parsed.bucket === selected.bucket
      && key.startsWith(root.parsed.prefix))
      .sort((a, b) => b.parsed.prefix.length - a.parsed.prefix.length)[0];
    return root ? { kind: "s3", location: root.parsed.location, path: key.slice(root.parsed.prefix.length), service: true } : null;
  }
  // Service-backed assets and saved-key assets both need protected viewer links.
  function privateAsset(href, user, targetId) {
    const object = storageObject(href);
    if (!object) return null;
    const service = serviceObject(object, user, targetId);
    if (service) return service;
    if (!dependencies.keys) return null;
    const selected = object.kind === "azure" ? parseBlobLocation(object.location) : s3Location(object.location);
    return dependencies.keys.get(user, keyScope(object.kind, selected))?.kind === object.kind ? object : null;
  }
  async function openAsset(object, user, targetId, rangeHeader, head = false) {
    if (!config) throw new SourceError(503, "Source access is not configured.");
    if (!isObject(object) || !["azure", "s3"].includes(object.kind) || typeof object.path !== "string" || !safePath(object.path))
      throw new SourceError(400, "Invalid imagery reference.");
    if (object.service && !serviceObject(object, user, targetId))
      throw new SourceError(403, "The approved storage service connection is no longer available to this publisher and destination.");
    const { root, selected } = authorize(object.kind, object.location, user, targetId, true);
    if (!object.service && dependencies.keys?.get(user, keyScope(object.kind, selected))?.kind !== object.kind)
      throw new SourceError(403, "The publisher's saved storage connection is no longer available.");
    const access = object.service && object.kind === "azure"
      ? { clients: [dependencies.azure ? dependencies.azure(selected.containerUrl, null) :
        new ContainerClient(selected.containerUrl, boundedCredential(new ManagedIdentityCredential()), azureOptions)], denied: null }
      : storageClients(object.kind, root, selected, user);
    const key = selected.prefix + object.path;
    const signal = AbortSignal.timeout(60000);
    return withStorageAccess(access.clients, async client => {
      if (object.kind === "azure") {
        const blob = client.getBlobClient(key);
        const properties = await blob.getProperties({ abortSignal: signal });
        const size = properties.contentLength, range = byteRange(rangeHeader, size);
        const meta = { size, range, etag: properties.etag, type: properties.contentType, modified: properties.lastModified };
        if (head || range === false) return meta;
        const offset = range ? range.start : 0, count = range ? range.end - range.start + 1 : undefined;
        const body = await blob.download(offset, count, { conditions: { ifMatch: properties.etag }, abortSignal: signal });
        return { ...meta, body: body.readableStreamBody };
      }
      const properties = await client.send(new HeadObjectCommand({ Bucket: selected.bucket, Key: key }), { abortSignal: signal });
      const size = properties.ContentLength, range = byteRange(rangeHeader, size);
      const meta = { size, range, etag: properties.ETag, type: properties.ContentType, modified: properties.LastModified };
      if (head || range === false) return meta;
      const body = await client.send(new GetObjectCommand({ Bucket: selected.bucket, Key: key, IfMatch: properties.ETag,
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }), { abortSignal: signal });
      return { ...meta, body: body.Body };
    }, access.denied);
  }
  return {
    enabled: !!config,
    privateAsset, openAsset,
    publicConfig: config ? { enabled: true, maxBytes: config.maxBytes } : { enabled: false },
    get busy() { return active || packageActive; },
    async forgetKey(input, user) {
      if (!dependencies.keys) return false;
      const selected = input.kind === "azure" ? parseBlobLocation(input.location) : s3Location(input.location);
      return dependencies.keys.remove(user, keyScope(input.kind, selected));
    },
    cloudTarget(input, user, targetId) {
      if (!["azure", "s3"].includes(input.kind)) throw new SourceError(400, "Choose Blob or S3 storage.");
      if (typeof input.location !== "string" || input.location.length > 2000)
        throw new SourceError(400, "Provide a valid storage path.");
      if (input.kind === "azure") {
        try { parseBlobLocation(input.location); }
        catch { throw new SourceError(400, "Use an unsigned Azure Blob container or folder URL."); }
      } else s3Location(input.location);
      if (typeof targetId !== "string" || !targetId)
        throw new SourceError(503, "Configure a default Studio destination before connecting cloud storage.");
      return targetId;
    },
    async configureRoots(roots, persist = async () => {}) {
      if (active || packageActive || configuring) throw new SourceError(409, "Wait for active extraction or setup to finish before changing source access.");
      configuring = true;
      try { await persist(); configuredRoots = roots; }
      finally { configuring = false; }
    },
    roots(user, targetId) {
      return { roots: configuredRoots.filter(root => root.targetId === targetId && root.users.includes(user))
        .map(root => ({ kind: root.kind, location: root.parsed?.location || root.location, assetBase: root.assetBase || "",
          ...(root.label ? { label: root.label } : {}) })) };
    },
    connections(user, targetId) {
      return { connections: configuredRoots.filter(root => root.kind === "s3" && (root.profile || root.auth === "workload")
        && root.targetId === targetId && root.users.includes(user))
        .map(root => ({ location: root.parsed.location, label: root.label || root.parsed.location })) };
    },
    list, extract, extractProduct, productInventory,
    extractProductForSource: (input, user, targetId, runtimeIdentity = false) =>
      extractProduct(input, user, targetId, runtimeIdentity, true),
    writeThumbnail, productGroups
  };
}

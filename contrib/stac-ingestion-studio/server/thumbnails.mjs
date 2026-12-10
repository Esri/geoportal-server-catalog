import { createHash } from "node:crypto";
import { link, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isObject, thumbnail } from "../src/domain.ts";

export class ThumbnailError extends Error {
  constructor(message) { super(message); this.status = 409; }
}
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const missing = error => error?.code === "ENOENT";

export function createThumbnails(origin, options = {}) {
  if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw new Error("Thumbnail hosting requires the configured HTTPS Studio origin.");
  const directory = resolve(options.directory || ".studio-thumbnails");
  const publicDirectory = join(directory, "published");
  const prefix = `${origin}/thumbnails/`;
  const scope = (user, target) => join(directory, "pending", hash(JSON.stringify([target, user])));
  // Interactive extractions are owned by the verified Studio account, independent of the later import destination.
  const accountScope = account => join(directory, "pending", hash(JSON.stringify(["studio-account", account])));
  function ids(items) {
    const result = new Set();
    for (const item of items) for (const asset of Object.values(item.assets || {})) {
      if (!isObject(asset) || typeof asset.href !== "string" || !asset.href.startsWith(prefix)) continue;
      const id = asset.href.slice(prefix.length);
      if (!/^[a-f0-9]{64}\.png$/.test(id)) throw new ThumbnailError("Invalid generated thumbnail reference.");
      result.add(id);
    }
    return [...result];
  }
  async function bytesAt(file, id) {
    const data = await readFile(file);
    if (hash(data) + ".png" !== id) throw new ThumbnailError("Generated thumbnail changed. Re-extract the source before importing.");
    return data;
  }
  async function available(id, user, target, account) {
    for (const folder of [scope(user, target), ...(account ? [accountScope(account)] : [])]) {
      const pending = join(folder, id);
      try { await bytesAt(pending, id); return pending; }
      catch (error) { if (!missing(error)) throw error; }
    }
    const published = join(publicDirectory, id);
    try { await bytesAt(published, id); return published; }
    catch (error) { if (!missing(error)) throw error; }
    throw new ThumbnailError("Generated preview is not available for this account and destination. Re-extract the source before importing.");
  }
  async function generatedBytes(href, user, target, account) {
    let url;
    try { url = new URL(href); } catch { throw new ThumbnailError("Invalid generated thumbnail reference."); }
    if (url.origin !== origin || url.search || url.hash || !url.pathname.startsWith("/thumbnails/"))
      throw new ThumbnailError("Invalid generated thumbnail reference.");
    const id = url.pathname.slice("/thumbnails/".length);
    if (!/^[a-f0-9]{64}\.png$/.test(id)) throw new ThumbnailError("Invalid generated thumbnail reference.");
    return bytesAt(await available(id, user, target, account), id);
  }
  return {
    async stage(value, user, target, account) {
      const image = thumbnail(value), data = Buffer.from(image.data, "base64");
      const id = hash(data) + ".png", folder = account ? accountScope(account) : scope(user, target);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      try { await writeFile(join(folder, id), data, { flag: "wx", mode: 0o600 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; await bytesAt(join(folder, id), id); }
      return { ...image, href: prefix + id };
    },
    async check(items, user, target, account) {
      const selected = ids(items);
      for (const id of selected) await available(id, user, target, account);
      return selected.map(id => prefix + id);
    },
    generatedBytes,
    async publish(items, user, target, account) {
      const published = [];
      for (const id of ids(items)) {
        const source = await available(id, user, target, account);
        await mkdir(publicDirectory, { recursive: true, mode: 0o700 });
        const destination = join(publicDirectory, id);
        if (source !== destination) {
          try { await link(source, destination); }
          catch (error) { if (error.code !== "EEXIST") throw error; }
        }
        await bytesAt(destination, id);
        published.push(prefix + id);
      }
      return published;
    },
    async handle(req, res, path) {
      if (!path.startsWith("/thumbnails/")) return false;
      if (!["GET", "HEAD"].includes(req.method)) {
        res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return true;
      }
      const id = path.slice("/thumbnails/".length);
      if (!/^[a-f0-9]{64}\.png$/.test(id)) { res.writeHead(404); res.end(); return true; }
      try {
        const data = await bytesAt(join(publicDirectory, id), id);
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": data.length,
          "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable" });
        res.end(req.method === "HEAD" ? undefined : data);
      } catch (error) {
        if (!missing(error)) console.error("Published thumbnail could not be read:", error.name);
        res.writeHead(missing(error) ? 404 : 500, { "Cache-Control": "no-store" }); res.end();
      }
      return true;
    }
  };
}

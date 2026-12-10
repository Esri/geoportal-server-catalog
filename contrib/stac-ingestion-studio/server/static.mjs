import { open, realpath } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { dataCategory } from "../src/formats.ts";

const types = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".xml": "application/xml", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".jp2": "image/jp2",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".avi": "video/x-msvideo"
};
const rangeHeaders = new Set(["range", "if-range"]);

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || "");
  // Unsupported units and multipart ranges may be ignored under HTTP semantics.
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end)
    return false;
  return { start, end };
}

export function createStaticHandler(root, origins = []) {
  root = resolve(root);
  const allowedOrigins = typeof origins === "function" ? origins : () => origins;
  return async (req, res, path) => {
    const file = resolve(root, "." + (path === "/" ? "/index.html" : path));
    if (!file.startsWith(root + sep)) { res.writeHead(403); res.end(); return; }
    const media = dataCategory(file) !== null || /\.(tiff?|jp2|img)\.aux\.xml$/i.test(file);
    const allowed = media && allowedOrigins().includes(req.headers.origin);
    if (media) res.setHeader("Vary", "Origin");
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length, Last-Modified");
    }
    if (req.method === "OPTIONS") {
      const method = req.headers["access-control-request-method"];
      const headers = (req.headers["access-control-request-headers"] || "").toLowerCase().split(",").map(value => value.trim()).filter(Boolean);
      if (!allowed || !["GET", "HEAD"].includes(method) || headers.some(header => !rangeHeaders.has(header))) {
        res.writeHead(403); res.end(); return;
      }
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "Range, If-Range" });
      res.end(); return;
    }
    if (!["GET", "HEAD"].includes(req.method)) { res.writeHead(405, { Allow: "GET, HEAD, OPTIONS" }); res.end(); return; }
    let handle;
    try {
      const [canonicalRoot, canonicalFile] = await Promise.all([realpath(root), realpath(file)]);
      if (!canonicalFile.startsWith(canonicalRoot + sep)) { res.writeHead(403); res.end(); return; }
      handle = await open(canonicalFile, "r");
      const stat = await handle.stat();
      if (!stat.isFile()) { res.writeHead(404); res.end("Not found"); return; }
      const modified = stat.mtime.toUTCString();
      const headers = {
        "Content-Type": types[extname(file).toLowerCase()] || "application/octet-stream",
        "Content-Length": stat.size, "Accept-Ranges": "bytes", "Last-Modified": modified
      };
      const ifRange = req.headers["if-range"];
      const range = req.method === "GET" && (!ifRange || ifRange === modified)
        ? byteRange(req.headers.range, stat.size) : null;
      if (range === false) {
        res.writeHead(416, { ...headers, "Content-Length": 0, "Content-Range": `bytes */${stat.size}` });
        res.end(); return;
      }
      if (range) {
        headers["Content-Length"] = range.end - range.start + 1;
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
      }
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === "HEAD" || stat.size === 0) { res.end(); return; }
      await pipeline(handle.createReadStream({ ...(range || {}), autoClose: false }), res);
    } catch (error) {
      if (req.destroyed && error.code === "ERR_STREAM_PREMATURE_CLOSE") return;
      if (res.headersSent) { console.error("Static file stream failed:", error.code); res.destroy(); return; }
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) { res.writeHead(404); res.end("Not found"); return; }
      console.error("Static file read failed:", error.code);
      res.writeHead(500); res.end("File unavailable");
    } finally { await handle?.close(); }
  };
}

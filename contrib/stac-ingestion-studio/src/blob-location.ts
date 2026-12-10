export interface BlobLocation {
  containerUrl: string;
  prefix: string;
  location: string;
}

export function parseBlobLocation(value: string): BlobLocation {
  const match = /^https:\/\/([a-z0-9]{3,24}\.blob\.core\.windows\.net)(\/[^?#\\]*)$/.exec(value);
  if (!match || value.length > 2000) throw new Error("Use an unsigned Azure HTTPS container/folder URL, without credentials or query parameters.");
  let parts: string[];
  try { parts = match[2].split("/").slice(1).map(decodeURIComponent); }
  catch { throw new Error("The Blob URL contains invalid encoding."); }
  if (parts.at(-1) === "") parts.pop();
  const container = parts.shift() || "";
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(container) || container.includes("--")
    || parts.some(part => !part || part === "." || part === ".." || /[\\/\u0000-\u001f\u007f]/.test(part)))
    throw new Error("Use a valid container and folder path, without traversal or empty segments.");
  const containerUrl = `https://${match[1]}/${container}`;
  const prefix = parts.length ? parts.join("/") + "/" : "";
  return { containerUrl, prefix, location: containerUrl + (parts.length ? "/" + parts.map(encodeURIComponent).join("/") : "") };
}

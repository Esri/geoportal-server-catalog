import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { SourceError } from "./sources.mjs";

const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], ["168.63.129.16", 32]
]) blocked.addSubnet(address, bits, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]])
  blocked.addSubnet(address, bits, "ipv6");

export function publicLookup(resolve = lookup) {
  // Validate the actual addresses used by the socket, not a preliminary lookup
  // followed by a second DNS resolution at connection time.
  return (hostname, options, callback) => {
    resolve(hostname + ".", { all: true }).then(records => {
      if (!records.length || records.some(({ address, family }) => {
        return isIP(address) !== family || (family === 4 ? blocked.check(address, "ipv4")
          : family !== 6 || !globalV6.check(address, "ipv6") || blocked.check(address, "ipv6"));
      })) throw new SourceError(422, "Harvesting requires a publicly routed source.");
      return options.all ? callback(null, records) : callback(null, records[0].address, records[0].family);
    }).catch(error => callback(error));
  };
}

export function publicHostname(hostname) {
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(hostname) && !isIP(hostname)
    && !/\.(localhost|local|internal|localdomain|home\.arpa)$/i.test(hostname);
}

export async function publicGet(url, { signal, headers }) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !publicHostname(parsed.hostname) || parsed.port || parsed.username || parsed.password)
    throw new SourceError(422, "Harvesting requires a public HTTPS hostname on the default port.");
  return new Promise((resolve, reject) => {
    get(parsed, { signal, headers: { "accept-encoding": "identity", ...headers }, agent: false,
      lookup: publicLookup(), maxHeaderSize: 16384 }, response => {
      const { statusCode, headers } = response;
      resolve({ ok: statusCode >= 200 && statusCode < 300, status: statusCode, headers: new Headers(headers),
        body: Readable.toWeb(response) });
    }).once("error", reject);
  });
}

export async function readHarvestJson(response, maxBytes, budget) {
  if (!response.ok || !/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    if (!response.ok) throw new SourceError(502, `The source returned HTTP ${response.status}.`);
    throw new SourceError(422, "Expected a JSON response from the source.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SourceError(502, "The source returned an empty body.");
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      budget.remaining -= value.length;
      if (length > maxBytes || budget.remaining < 0) {
        await reader.cancel();
        throw new SourceError(422, "The source exceeds the harvest byte limit. Use a narrower source or smaller page.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new SourceError(422, "The source did not return valid JSON."); }
}

import { isObject } from "./domain.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";

export interface StaticStacCrawl {
  items: Record<string, unknown>[];
  itemCount: number;
  documentsFetched: number;
  truncated: boolean;
  truncationReason?: string;
}

// Crawls public STAC catalog links and API item pages server-side (bounded depth/items/time) and
// returns review-ready STAC Items. This never persists or re-crawls automatically: the caller is
// responsible for feeding the returned items into importItems() and the normal review/publish flow.
export async function crawlStaticStacCatalog(url: string): Promise<StaticStacCrawl> {
  const session = studioSession();
  if (!session.signedIn || !session.csrf) throw new Error("Sign in to Studio to discover a STAC catalog.");
  let response: Response;
  try {
    response = await studioFetch("/api/sources/stac-crawl", {
      method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(100000),
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": session.csrf }, body: JSON.stringify({ url, consent: true })
    });
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "TimeoutError"
      ? "The catalog did not respond in time. Try a narrower catalog or collection URL."
      : "Studio could not be reached while crawling the catalog. Check your network connection and try again.");
  }
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(isObject(result) && typeof result.error === "string" ? result.error : `Catalog discovery failed (${response.status}).`);
  if (!isObject(result) || !Array.isArray(result.items) || typeof result.itemCount !== "number"
    || !Number.isSafeInteger(result.itemCount) || result.itemCount !== result.items.length
    || typeof result.documentsFetched !== "number" || !Number.isSafeInteger(result.documentsFetched)
    || typeof result.truncated !== "boolean"
    || (result.truncationReason !== undefined && typeof result.truncationReason !== "string")
    || !result.items.every(item => isObject(item)))
    throw new Error("Catalog discovery returned an invalid result.");
  return {
    items: result.items as Record<string, unknown>[], itemCount: result.itemCount, documentsFetched: result.documentsFetched,
    truncated: result.truncated, ...(typeof result.truncationReason === "string" ? { truncationReason: result.truncationReason } : {})
  };
}

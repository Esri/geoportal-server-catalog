import { isObject } from "./domain.ts";
import { dismissJob, followJob, jobResult, releaseJob, trackJob, type BackgroundJob } from "./jobs.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";

export interface StaticStacCrawl {
  items: Record<string, unknown>[];
  itemCount: number;
  documentsFetched: number;
  truncated: boolean;
  truncationReason?: string;
}

export type CatalogRead = { crawl: StaticStacCrawl } | { released: BackgroundJob };

const INLINE_WAIT_MS = 20000;

async function startCatalogRead(url: string, name: string | undefined): Promise<BackgroundJob> {
  const session = studioSession();
  if (!session.signedIn || !session.csrf) throw new Error("Sign in to Studio to discover a STAC catalog.");
  let response: Response;
  try {
    response = await studioFetch("/api/sources/stac-crawl", {
      method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": session.csrf },
      body: JSON.stringify({ url, consent: true, background: true, ...(name ? { name } : {}) })
    });
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "TimeoutError"
      ? "Studio did not start reading the catalog in time. Try again."
      : "Studio could not be reached while reading the catalog. Check your network connection and try again.");
  }
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(isObject(result) && typeof result.error === "string" ? result.error : `Catalog discovery failed (${response.status}).`);
  const job = isObject(result) ? trackJob(result.job, true) : null;
  if (!job) throw new Error("Catalog discovery returned an invalid result.");
  return job;
}

export function parseStaticStacCrawl(result: unknown): StaticStacCrawl {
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

export const catalogResult = async (jobId: string): Promise<StaticStacCrawl> => parseStaticStacCrawl(await jobResult(jobId));

/**
 * Reads a public STAC catalog as server-side work that keeps going if this page closes, and returns review-ready STAC
 * Items. The page waits a short while so a small catalog feels immediate; after that the read continues in the
 * background, reports to the Log, and the caller is told it was released. Nothing is persisted or re-crawled
 * automatically: the caller feeds the items into importItems() and the normal review/publish flow.
 */
export async function readStaticStacCatalog(url: string,
  options: { name?: string; waitMs?: number; onProgress?: (job: BackgroundJob) => void } = {}): Promise<CatalogRead> {
  const started = await startCatalogRead(url, options.name);
  try {
    const finished = await followJob(started.id, options.waitMs ?? INLINE_WAIT_MS, options.onProgress);
    if (!finished) return { released: started };
    if (finished.state === "completed" && finished.hasResult) {
      const crawl = await catalogResult(finished.id);
      await dismissJob(finished.id).catch(() => undefined);
      return { crawl };
    }
    await dismissJob(finished.id).catch(() => undefined);
    throw new Error(finished.state === "cancelled" ? "The catalog read was cancelled." : finished.outcome || "The catalog could not be read.");
  } finally {
    releaseJob(started.id);
  }
}

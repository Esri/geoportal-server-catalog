export class WorkerBusy extends Error {}
export class ExtractionFailure extends Error {}

export function extractionHttpError(status: number, busy: boolean): Error {
  if (status === 429 && busy) return new WorkerBusy("The extraction worker is busy.");
  const reason = status === 401 || status === 403 ? "Sign in and verify access to this source."
    : status === 404 || status === 409 ? "The source or its version changed. Refresh the inventory."
    : status === 422 ? "The source could not be decoded or is unsupported. Check its format and original bytes."
    : status === 413 ? "This source exceeds the extraction size limit."
    : "Check the storage connection and worker, then try again.";
  return new ExtractionFailure(`Extraction failed (${status}). ${reason}`);
}

export function extractionLabel(path: string, index: number) {
  // Logs need a recognizable entry, not a URL, query string or authorization value.
  const plainName = /^[\p{L}\p{N} /._():-]+$/u.test(path)
    && !/(?:basic|bearer|password|token|secret|accountkey|signature)[:\s]|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|eyJ[\w-]+\./i.test(path);
  return plainName ? path : `Entry ${index + 1}`;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export interface BatchProgress {
  index: number;
  state: "reading" | "waiting" | "done" | "failed" | "skipped";
  detail: string;
}

// Keep the queue in the browser: the server never retains a job after replying "busy".
export async function extractSequentially<T, D>(items: readonly T[], signal: AbortSignal, sameScope: () => boolean,
  read: (item: T, beforeSend: () => void, draftCount: number) => Promise<D[]>, progress: (event: BatchProgress) => void) {
  const drafts: D[] = [];
  let completed = 0, failed = 0, stopped = "";
  const check = () => {
    if (!sameScope()) stopped = "Source or account changed.";
    else if (signal.aborted) stopped = "Cancelled.";
    if (stopped) throw new Error(stopped);
  };
  for (let index = 0; index < items.length; index++) {
    for (let retry = 0; ; retry++) {
      try {
        check();
        progress({ index, state: "reading", detail: "Extracting" });
        const incoming = await read(items[index], check, drafts.length);
        // A cancel request lets a dispatched read finish, but identity changes invalidate the result.
        if (!sameScope()) { stopped = "Source or account changed."; break; }
        if (!incoming.length) throw new ExtractionFailure("The worker returned no drafts.");
        drafts.push(...incoming);
        completed++;
        progress({ index, state: "done", detail: `${incoming.length} draft${incoming.length === 1 ? "" : "s"} created` });
      } catch (error) {
        if (stopped) break;
        if (error instanceof WorkerBusy) {
          if (signal.aborted) { stopped = "Cancelled."; break; }
          if (retry >= 16) { stopped = "Worker still busy. Retry the remaining selection later."; break; }
          progress({ index, state: "waiting", detail: "Waiting for the extraction worker" });
          await pause(Math.min(7500, 1000 * 2 ** retry) + Math.floor(Math.random() * 500), signal);
          continue;
        }
        failed++;
        progress({ index, state: "failed", detail: error instanceof ExtractionFailure
          ? error.message : "No usable metadata was returned. Check the source, sign-in and worker." });
      }
      break;
    }
    if (stopped) break;
  }
  const skipped = items.length - completed - failed;
  for (let index = items.length - skipped; index < items.length; index++)
    progress({ index, state: "skipped", detail: stopped === "Source or account changed." ? "Not added (access changed)" : "Not started" });
  return { drafts, completed, failed, skipped, stopped: stopped || (signal.aborted ? "Cancelled." : "") };
}

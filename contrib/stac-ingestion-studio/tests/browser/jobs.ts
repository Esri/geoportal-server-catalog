import type { Page, Route } from "@playwright/test";

type Level = "info" | "success" | "warning" | "error";
type State = "running" | "completed" | "attention" | "failed" | "cancelled" | "interrupted";
interface Note { seq: number; at: string; level: Level; message: string }
export interface FakeJob {
  id: string; kind: string; title: string; meta: Record<string, unknown>; link?: { receipt: string };
  state: State; createdAt: string; finishedAt?: string; progress: { done: number; total?: number; unit?: string; note?: string };
  outcome?: string; result?: unknown; cancellable: boolean; notes: Note[]; onPoll?: () => void;
}
export interface CatalogRead { items: unknown[]; documents?: number; truncated?: boolean }
export type CatalogPlan = CatalogRead | { refuse: { status: number; error: string } } | { fail: string };

const levelOf = (state: State): Level => state === "completed" ? "success" : state === "failed" ? "error" : "warning";

/**
 * Stands in for the Studio server's background work: it answers /api/jobs/* from an in-memory list that a test can
 * drive, and turns the catalog crawl request into a job the way the real route does.
 */
export async function fakeJobs(page: Page) {
  const jobs = new Map<string, FakeJob>();
  const held: (() => void)[] = [];
  const calls = { crawl: [] as { url: string; name?: string; consent?: boolean; background?: boolean }[], result: [] as string[], cancel: [] as string[], dismiss: [] as string[], poll: 0 };
  // Every distinct request token the page sent to the fake server; a correct page sends exactly one.
  const tokens = new Set<string>();
  let counter = 0;

  const summary = (job: FakeJob) => ({
    id: job.id, kind: job.kind, title: job.title, meta: job.meta, ...(job.link ? { link: job.link } : {}),
    state: job.state, createdAt: job.createdAt, updatedAt: job.finishedAt ?? job.createdAt, ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    progress: job.progress, ...(job.outcome ? { outcome: job.outcome } : {}),
    hasResult: job.result !== undefined, cancellable: job.state === "running" && job.cancellable, lastSeq: job.notes.at(-1)?.seq ?? 0
  });
  const idOf = (route: Route) => (route.request().postDataJSON() as { id: string }).id;
  const problem = (route: Route, status: number, error: string) => route.fulfill({ status, json: { error } });
  const track = (route: Route) => { tokens.add(route.request().headers()["x-studio-csrf"] ?? "missing"); };

  function note(job: FakeJob, message: string, level: Level = "info") {
    job.notes.push({ seq: job.notes.length + 1, at: new Date().toISOString(), level, message });
  }
  function add(init: Pick<FakeJob, "kind" | "title"> & Partial<FakeJob>): FakeJob {
    const job: FakeJob = { id: `job-${++counter}`, meta: {}, state: "running", createdAt: new Date().toISOString(), progress: { done: 0 }, cancellable: false, notes: [], ...init };
    jobs.set(job.id, job);
    return job;
  }
  function finish(job: FakeJob, state: Exclude<State, "running">, outcome: string, result?: unknown) {
    Object.assign(job, { state, outcome, finishedAt: new Date().toISOString(), ...(result === undefined ? {} : { result }) });
    note(job, outcome, levelOf(state));
  }

  await page.route("**/api/jobs/poll", route => {
    track(route);
    calls.poll++;
    for (const job of jobs.values()) { const run = job.onPoll; job.onPoll = undefined; run?.(); }
    const { seen = {} } = route.request().postDataJSON() as { seen?: Record<string, number> };
    return route.fulfill({ json: { jobs: [...jobs.values()].map(job => ({
      ...summary(job),
      events: job.notes.filter(entry => entry.seq > (seen[job.id] ?? 0)).slice(seen[job.id] === undefined ? -20 : 0)
    })) } });
  });
  await page.route("**/api/jobs/result", route => {
    track(route);
    const id = idOf(route);
    calls.result.push(id);
    const job = jobs.get(id);
    if (!job) return problem(route, 404, "That background job was not found.");
    if (job.state === "running" || job.result === undefined) return problem(route, 409, "That background job has no result to read.");
    return route.fulfill({ json: job.result });
  });
  await page.route("**/api/jobs/cancel", route => {
    track(route);
    const id = idOf(route);
    calls.cancel.push(id);
    const job = jobs.get(id);
    if (!job || job.state !== "running" || !job.cancellable) return problem(route, 409, "That background job cannot be cancelled.");
    finish(job, "cancelled", "Cancelled.");
    return route.fulfill({ json: summary(job) });
  });
  await page.route("**/api/jobs/dismiss", route => {
    track(route);
    const id = idOf(route);
    calls.dismiss.push(id);
    const job = jobs.get(id);
    if (job?.state === "running") return problem(route, 409, "Wait for that background job to finish first.");
    jobs.delete(id);
    return route.fulfill({ json: { dismissed: true } });
  });

  /** Answers catalog reads with jobs. A job finishes at the next poll, or only when `release()` runs when `hold` is set. */
  async function crawls(plan: (request: { url: string; name?: string }) => CatalogPlan, options: { hold?: boolean } = {}) {
    await page.route("**/api/sources/stac-crawl", route => {
      track(route);
      const request = route.request().postDataJSON() as (typeof calls.crawl)[number];
      calls.crawl.push(request);
      const decided = plan(request);
      if ("refuse" in decided) return problem(route, decided.refuse.status, decided.refuse.error);
      const job = add({
        kind: "harvest", title: `Read STAC catalog "${request.name || new URL(request.url).hostname}"`, cancellable: true,
        meta: { url: request.url, ...(request.name ? { name: request.name } : {}) }
      });
      note(job, "Reading the catalog…");
      const settle = () => {
        if ("fail" in decided) { finish(job, "failed", decided.fail); return; }
        const documents = decided.documents ?? 2;
        finish(job, "completed", `Found ${decided.items.length} item(s) in ${documents} document(s).`,
          { itemCount: decided.items.length, documentsFetched: documents, truncated: decided.truncated ?? false, items: decided.items });
      };
      if (options.hold) held.push(settle); else job.onPoll = settle;
      return route.fulfill({ status: 202, json: { job: summary(job) } });
    });
  }

  return { jobs, calls, tokens, add, note, finish, crawls, release: () => held.splice(0).forEach(settle => settle()) };
}

import { logActivity, type ActivityLevel } from "./activity-log.ts";
import { isObject } from "./domain.ts";
import { studioApiPath, studioFetch } from "./studio-api.ts";
import type { StudioSession } from "./studio-identity.ts";
import { sidebarLogVisible } from "./studio-sidebar.ts";

export type JobState = "running" | "completed" | "attention" | "failed" | "cancelled" | "interrupted";
export interface JobProgress { done: number; total?: number; unit?: string; note?: string }
export interface BackgroundJob {
  id: string; kind: string; title: string; meta: Record<string, unknown>; link?: { receipt?: string };
  state: JobState; createdAt: number; finishedAt?: number; progress: JobProgress; outcome?: string;
  hasResult: boolean; cancellable: boolean; lastSeq: number;
}
export interface JobLine { level: ActivityLevel; message: string; at: number }
interface JobEvent { seq: number; at: number; level: ActivityLevel; message: string }
export interface JobFeed { jobs: BackgroundJob[]; lines: JobLine[]; finishedNow: BackgroundJob[]; seen: Record<string, number> }

const STATES: readonly string[] = ["running", "completed", "attention", "failed", "cancelled", "interrupted"];
const LEVELS: readonly string[] = ["info", "success", "warning", "error"];
const SEEN_KEY = "stac-studio.jobs-seen.v1";

const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function instant(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

// The server is ours, but anything that is not shaped like a job is dropped rather than trusted.
export function parseJob(value: unknown): { job: BackgroundJob; events: JobEvent[] } | null {
  if (!isObject(value) || typeof value.id !== "string" || !value.id || typeof value.kind !== "string" || typeof value.title !== "string"
    || typeof value.state !== "string" || !STATES.includes(value.state) || !natural(value.lastSeq)
    || !isObject(value.progress) || !natural(value.progress.done)) return null;
  const progress: JobProgress = { done: value.progress.done };
  if (natural(value.progress.total)) progress.total = value.progress.total;
  if (typeof value.progress.unit === "string" && value.progress.unit) progress.unit = value.progress.unit;
  if (typeof value.progress.note === "string" && value.progress.note) progress.note = value.progress.note;
  const events = (Array.isArray(value.events) ? value.events : []).flatMap((event): JobEvent[] =>
    isObject(event) && natural(event.seq) && typeof event.message === "string" && typeof event.level === "string" && LEVELS.includes(event.level)
      ? [{ seq: event.seq, at: instant(event.at) ?? Date.now(), level: event.level as ActivityLevel, message: event.message }] : []);
  const finishedAt = instant(value.finishedAt);
  return {
    job: {
      id: value.id, kind: value.kind, title: value.title, meta: isObject(value.meta) ? value.meta : {},
      ...(isObject(value.link) && typeof value.link.receipt === "string" ? { link: { receipt: value.link.receipt } } : {}),
      state: value.state as JobState, createdAt: instant(value.createdAt) ?? Date.now(), ...(finishedAt !== undefined ? { finishedAt } : {}),
      progress, ...(typeof value.outcome === "string" ? { outcome: value.outcome } : {}),
      hasResult: value.hasResult === true, cancellable: value.cancellable === true, lastSeq: value.lastSeq
    },
    events
  };
}

/**
 * Turns one poll into what the page should do. Steps this tab has not recorded yet go to the Log under their real time.
 * A job that already finished before this tab first saw it is summarised by its outcome alone, so opening Studio in a
 * new tab does not replay a day of history. A job this tab is waiting on inline is not recorded: the inline path
 * reports it, and recording it twice would only repeat itself.
 */
export function reconcile(previous: readonly BackgroundJob[], polled: readonly unknown[], seen: Record<string, number>,
  foreground: ReadonlySet<string>): JobFeed {
  const before = new Map(previous.map(job => [job.id, job]));
  const feed: JobFeed = { jobs: [], lines: [], finishedNow: [], seen: {} };
  for (const entry of polled) {
    const parsed = parseJob(entry);
    if (!parsed) continue;
    const { job, events } = parsed;
    feed.jobs.push(job);
    if (foreground.has(job.id)) continue;
    const known = seen[job.id];
    const fresh = events.filter(event => event.seq > (known ?? 0));
    for (const event of known === undefined && job.state !== "running" ? fresh.slice(-1) : fresh)
      feed.lines.push({ level: event.level, at: event.at, message: `${job.title}: ${event.message}` });
    feed.seen[job.id] = Math.max(known ?? 0, job.lastSeq);
    if (before.get(job.id)?.state === "running" && job.state !== "running") feed.finishedNow.push(job);
  }
  return feed;
}

export function progressText(progress: JobProgress): string {
  const noun = (amount: number) => progress.unit && amount === 1 && progress.unit.endsWith("s") ? progress.unit.slice(0, -1) : progress.unit;
  const counted = (amount: number) => [amount.toLocaleString(), noun(amount)].filter(Boolean).join(" ");
  const main = progress.total !== undefined
    ? `${progress.done.toLocaleString()} of ${counted(progress.total)}`
    : progress.done > 0 ? counted(progress.done) : "";
  return [main, progress.note].filter(Boolean).join(" · ");
}

let session: () => StudioSession = () => ({ configured: false, signedIn: false });
let owner = "", generation = 0, failures = 0, denied = false;
let jobs: BackgroundJob[] = [];
let seen: Record<string, number> = {};
let timer: ReturnType<typeof setTimeout> | undefined;
let inflight: Promise<void> | null = null;
const foreground = new Set<string>();
const listeners = new Set<() => void>();

function announce() {
  for (const listener of listeners) {
    try { listener(); } catch { /* one broken listener must not stop the others */ }
  }
}

export const backgroundJobs = (): BackgroundJob[] => jobs.slice();

export function onBackgroundJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function readSeen(name: string): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(SEEN_KEY) || "null");
    if (isObject(saved) && saved.owner === name && isObject(saved.seen))
      return Object.fromEntries(Object.entries(saved.seen).filter((pair): pair is [string, number] => natural(pair[1])));
  } catch { /* an unreadable record starts this tab's history again */ }
  return {};
}

function writeSeen() {
  try { sessionStorage.setItem(SEEN_KEY, JSON.stringify({ owner, seen })); }
  catch { /* the Log keeps working without browser storage */ }
}

// Work belongs to one account: a different person, or a sign-out, starts this tab's view of it over.
function bindOwner() {
  const current = session();
  const next = current.signedIn ? (current.username || "").trim().toLowerCase() || "studio" : "";
  if (next === owner) return;
  owner = next;
  generation++; failures = 0; denied = false;
  jobs = []; foreground.clear();
  seen = next ? readSeen(next) : {};
  writeSeen();
  if (timer) { clearTimeout(timer); timer = undefined; }
  announce();
}

async function poll(): Promise<void> {
  bindOwner();
  const current = session();
  if (!current.signedIn || !current.csrf) return;
  const run = generation;
  let received: unknown;
  try {
    // Not studioFetch: a background check that finds the session gone must stay quiet and never sign the page out.
    const response = await fetch(studioApiPath("/api/jobs/poll"), {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": current.csrf }, body: JSON.stringify({ seen })
    });
    if (response.status === 401 || response.status === 403 || response.status === 503) { denied = true; return; }
    if (!response.ok) { failures++; return; }
    received = await response.json();
  } catch { failures++; return; }
  if (run !== generation || !isObject(received) || !Array.isArray(received.jobs)) return;
  failures = 0;
  const feed = reconcile(jobs, received.jobs, seen, foreground);
  jobs = feed.jobs;
  seen = feed.seen;
  writeSeen();
  for (const line of feed.lines) logActivity(line.level, "Background", line.message, line.at);
  announce();
  for (const job of feed.finishedNow) document.dispatchEvent(new CustomEvent("studioJobFinished", { detail: job }));
}

// Checks happen when something changes (sign-in, returning to the tab, opening the Log, starting work) and, only while
// something is running, every few seconds. Nothing polls when no work is running or the tab is hidden.
function schedule() {
  if (timer) { clearTimeout(timer); timer = undefined; }
  if (denied || document.hidden || !jobs.some(job => job.state === "running")) return;
  const wait = failures ? Math.min(30000, 3000 * 2 ** failures) : foreground.size ? 1000 : 3000;
  timer = setTimeout(() => { timer = undefined; void refreshJobs(); }, wait);
}

export function refreshJobs(): Promise<void> {
  denied = false;
  inflight ??= poll().catch(() => undefined).finally(() => { inflight = null; schedule(); });
  return inflight;
}

export function setupBackgroundJobs(source: () => StudioSession) {
  session = source;
  document.addEventListener("studioIdentityChanged", () => { void refreshJobs(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) schedule(); else void refreshJobs(); });
  document.addEventListener("studioSidebarChanged", () => { if (sidebarLogVisible()) void refreshJobs(); });
  void refreshJobs();
}

/** Adds work this tab just started to the list at once; `inline` keeps it out of the Log while the caller waits on it. */
export function trackJob(value: unknown, inline: boolean): BackgroundJob | null {
  const parsed = parseJob(value);
  if (!parsed) return null;
  if (inline) foreground.add(parsed.job.id);
  jobs = [parsed.job, ...jobs.filter(job => job.id !== parsed.job.id)];
  announce();
  void (inflight ?? Promise.resolve()).then(() => refreshJobs());
  return parsed.job;
}

/** Resolves with the finished job, or with null once `waitMs` passes and the job is still running. */
export function followJob(id: string, waitMs: number, onProgress?: (job: BackgroundJob) => void): Promise<BackgroundJob | null> {
  return new Promise(resolve => {
    let limit: ReturnType<typeof setTimeout> | undefined;
    const stop = onBackgroundJobs(() => check());
    const done = (job: BackgroundJob | null) => { clearTimeout(limit); stop(); resolve(job); };
    function check() {
      const job = jobs.find(entry => entry.id === id);
      if (!job) return;
      onProgress?.(job);
      if (job.state !== "running") done(job);
    }
    limit = setTimeout(() => done(null), waitMs);
    check();
  });
}

/** From now on the Log records this job's steps, including the recent ones the server still holds. */
export function releaseJob(id: string) {
  if (foreground.delete(id)) void refreshJobs();
}

async function ask(action: "result" | "cancel" | "dismiss", id: string, timeoutMs = 30000): Promise<unknown> {
  const current = session();
  if (!current.signedIn || !current.csrf) throw new Error("Sign in to Studio to manage background work.");
  let response: Response;
  try {
    response = await studioFetch(`/api/jobs/${action}`, {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(timeoutMs),
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": current.csrf }, body: JSON.stringify({ id })
    });
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "TimeoutError"
      ? "Studio did not answer in time. Try again."
      : "Studio could not be reached. Check your network connection and try again.");
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isObject(body) && typeof body.error === "string" ? body.error : `Background work request failed (${response.status}).`);
  return body;
}

export async function cancelJob(id: string): Promise<void> {
  await ask("cancel", id);
  await refreshJobs();
}

export async function dismissJob(id: string): Promise<void> {
  await ask("dismiss", id);
  await inflight; // a check that started before the dismissal may still list it
  jobs = jobs.filter(job => job.id !== id);
  delete seen[id];
  writeSeen();
  announce();
}

export const jobResult = (id: string): Promise<unknown> => ask("result", id, 100000);

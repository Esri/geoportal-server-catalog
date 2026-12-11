export type ActivityLevel = "info" | "success" | "warning" | "error";
export interface ActivityEntry { seq: number; at: number; level: ActivityLevel; area: string; message: string }

const STORAGE_KEY = "stac-studio.activity.v1";
const MAX_ENTRIES = 200;
const MAX_MESSAGE = 480;
const LEVELS: readonly string[] = ["info", "success", "warning", "error"];

interface Stored { owner: string; seq: number; seen: number; entries: ActivityEntry[] }

let state: Stored | null = null;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try { return (globalThis as { sessionStorage?: Storage }).sessionStorage || null; }
  catch { return null; }
}

function bounded(text: unknown, limit: number): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function validEntry(value: unknown): value is ActivityEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return Number.isSafeInteger(entry.seq) && Number.isFinite(entry.at) && typeof entry.level === "string" && LEVELS.includes(entry.level)
    && typeof entry.area === "string" && typeof entry.message === "string";
}

function load(): Stored {
  if (state) return state;
  state = { owner: "", seq: 0, seen: 0, entries: [] };
  try {
    const parsed = JSON.parse(storage()?.getItem(STORAGE_KEY) || "null") as Partial<Stored> | null;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) {
      const entries = parsed.entries.filter(validEntry).slice(-MAX_ENTRIES)
        .map(entry => ({ ...entry, area: bounded(entry.area, 40), message: bounded(entry.message, MAX_MESSAGE) }));
      const seq = Math.max(0, ...entries.map(entry => entry.seq), Number.isSafeInteger(parsed.seq) ? Number(parsed.seq) : 0);
      state = { owner: typeof parsed.owner === "string" ? parsed.owner : "", seq,
        seen: Math.min(seq, Number.isSafeInteger(parsed.seen) ? Math.max(0, Number(parsed.seen)) : 0), entries };
    }
  } catch { /* an unreadable saved log starts empty */ }
  return state;
}

function save() {
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(load())); }
  catch { /* the log keeps working in memory when browser storage is unavailable */ }
}

function changed() {
  for (const listener of listeners) {
    try { listener(); } catch { /* one broken listener must not stop logging */ }
  }
}

// Messages can quote URLs, headers or form values. Keep what explains the step, never what grants access.
export function redact(text: string): string {
  return String(text ?? "")
    .replace(/https?:\/\/[^\s<>"'`)\]]+/gi, raw => {
      const tail = /[.,;:!?]+$/.exec(raw)?.[0] || "";
      const link = tail ? raw.slice(0, -tail.length) : raw;
      try {
        const url = new URL(link);
        if (!url.username && !url.password && !url.search && !url.hash) return raw;
        url.username = ""; url.password = ""; url.search = ""; url.hash = "";
        return `${url.toString()}${tail}`;
      } catch { return `${link.split(/[?#]/)[0]}${tail}`; }
    })
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|account[_-]?key|signature|sig)\b("?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1$2[redacted]");
}

export function logActivity(level: ActivityLevel, area: string, message: string, at?: number): void {
  const text = bounded(redact(message), MAX_MESSAGE);
  if (!text) return;
  const current = load();
  const label = bounded(area, 40) || "Studio";
  // A step reported later, such as a background job's own history, keeps the time it really happened.
  const now = Date.now();
  const reported = typeof at === "number" && Number.isFinite(at) ? Math.min(at, now) : undefined;
  const time = reported ?? now;
  let index = current.entries.length;
  while (reported !== undefined && index > 0 && current.entries[index - 1].at > time) index--;
  const previous = current.entries[index - 1];
  if (previous && previous.level === level && previous.area === label && previous.message === text) return;
  current.seq += 1;
  current.entries.splice(index, 0, { seq: current.seq, at: time, level, area: label, message: text });
  if (current.entries.length > MAX_ENTRIES) current.entries.splice(0, current.entries.length - MAX_ENTRIES);
  save();
  changed();
}

export function activityEntries(): ActivityEntry[] {
  return load().entries.slice();
}

export function activitySummary(): { total: number; unseen: number; unseenProblems: number } {
  const current = load();
  const unseen = current.entries.filter(entry => entry.seq > current.seen);
  return { total: current.entries.length, unseen: unseen.length,
    unseenProblems: unseen.filter(entry => entry.level === "warning" || entry.level === "error").length };
}

export function markActivitySeen(): void {
  const current = load();
  if (current.seen === current.seq) return;
  current.seen = current.seq;
  save();
  changed();
}

export function clearActivity(): void {
  const current = load();
  current.entries = [];
  current.seen = current.seq;
  save();
  changed();
}

// Entries recorded before sign-in stay with the person who then signs in; a different person or a sign-out starts clean.
export function bindActivityOwner(username: string): void {
  const current = load();
  const next = String(username || "").trim().toLowerCase();
  if (next === current.owner) return;
  if (current.owner || !next) { current.entries = []; current.seen = current.seq; }
  current.owner = next;
  save();
  changed();
}

export function onActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function activityText(): string {
  const lines = load().entries.map(entry => `${new Date(entry.at).toISOString()} [${entry.level}] ${entry.area}: ${entry.message}`);
  return ["STAC Ingestion Studio activity log (this browser tab; links shown without query strings; no credentials)", ...lines, ""].join("\n");
}

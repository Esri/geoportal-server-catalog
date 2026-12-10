import { activityEntries, activitySummary, activityText, bindActivityOwner, clearActivity, markActivitySeen, onActivity, type ActivityEntry, type ActivityLevel } from "./activity-log.ts";
import type { StudioSession } from "./studio-identity.ts";
import { sidebarLogVisible } from "./studio-sidebar.ts";

const levelWord: Record<ActivityLevel, string> = { info: "Info", success: "Done", warning: "Warning", error: "Error" };

function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing activity log element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}

function row(entry: ActivityEntry): HTMLLIElement {
  const item = document.createElement("li");
  item.dataset.level = entry.level;
  const meta = document.createElement("div");
  meta.className = "activity-meta";
  const when = new Date(entry.at);
  const time = document.createElement("time");
  time.dateTime = when.toISOString();
  time.title = when.toLocaleString();
  time.textContent = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const area = document.createElement("span");
  area.className = "activity-area";
  area.textContent = entry.area;
  const level = document.createElement("span");
  level.className = "activity-level";
  level.textContent = levelWord[entry.level];
  meta.append(time, area, level);
  const message = document.createElement("p");
  message.className = "activity-message";
  message.textContent = entry.message;
  item.append(meta, message);
  return item;
}

export function setupActivityPanel(session: () => StudioSession) {
  const open = element("activity-log-open", "button");
  const count = element("activity-log-count", "span");
  const dialog = element("studio-connections", "calcite-dialog");
  const problems = element("activity-log-problems", "calcite-checkbox");
  const list = element("activity-log-list", "ol");
  const empty = element("activity-log-empty", "p");
  const clear = element("activity-log-clear", "calcite-button");
  const copy = element("activity-log-copy", "calcite-button");
  const download = element("activity-log-download", "calcite-button");
  const status = element("activity-log-status", "p");
  let downloadUrl = "";

  function releaseDownload() {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = "";
    download.removeAttribute("href");
    download.removeAttribute("download");
  }

  function renderCount() {
    const { unseen, unseenProblems } = activitySummary();
    count.hidden = unseen === 0;
    count.textContent = unseen > 99 ? "99+" : String(unseen);
    count.dataset.problems = String(unseenProblems > 0);
    open.setAttribute("aria-label", unseen ? `Log, ${unseen} new${unseenProblems ? `, ${unseenProblems} of them problems` : ""}` : "Log");
  }

  function renderList() {
    const all = activityEntries().reverse();
    const shown = problems.checked ? all.filter(entry => entry.level === "warning" || entry.level === "error") : all;
    list.replaceChildren(...shown.map(row));
    empty.hidden = shown.length > 0;
    empty.textContent = all.length && !shown.length
      ? "No problems recorded."
      : "Nothing yet. Connecting sources, extracting, reviewing and publishing are recorded here.";
    copy.disabled = download.disabled = clear.disabled = all.length === 0;
    releaseDownload();
    if (all.length) {
      downloadUrl = URL.createObjectURL(new Blob([activityText()], { type: "text/plain;charset=utf-8" }));
      download.href = downloadUrl;
      download.download = `studio-activity-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
    }
  }

  function refresh() {
    if (sidebarLogVisible()) { markActivitySeen(); renderList(); }
    renderCount();
  }

  bindActivityOwner(session().username || "");
  document.addEventListener("studioIdentityChanged", () => bindActivityOwner(session().username || ""));
  onActivity(refresh);
  document.addEventListener("studioSidebarChanged", refresh);
  dialog.addEventListener("calciteDialogClose", () => { releaseDownload(); status.textContent = ""; });
  problems.addEventListener("calciteCheckboxChange", renderList);
  clear.addEventListener("click", () => { clearActivity(); status.textContent = "Log cleared."; });
  copy.addEventListener("click", () => {
    status.textContent = "";
    if (!navigator.clipboard) { status.textContent = "Clipboard unavailable. Use Download instead."; return; }
    navigator.clipboard.writeText(activityText())
      .then(() => { status.textContent = "Copied to the clipboard."; })
      .catch(() => { status.textContent = "Clipboard access was denied. Use Download instead."; });
  });
  renderCount();
}

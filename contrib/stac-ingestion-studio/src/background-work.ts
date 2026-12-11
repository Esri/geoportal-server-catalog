import { backgroundJobs, cancelJob, dismissJob, onBackgroundJobs, progressText, type BackgroundJob, type JobState } from "./jobs.ts";
import { closeSidebar } from "./studio-sidebar.ts";

type Action = "cancel" | "review" | "history" | "dismiss";

// Finished work stays until it is dismissed, so the list is capped to keep the Log itself within reach.
const SHOWN = 5;
const stateWord: Record<JobState, string> = {
  running: "Running", completed: "Done", attention: "Needs attention", failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted"
};
const actionLabel: Record<Action, string> = { cancel: "Cancel", review: "Review results", history: "Open import history", dismiss: "Dismiss" };
const isAction = (value: string | undefined): value is Action => value !== undefined && Object.hasOwn(actionLabel, value);

function actionsFor(job: BackgroundJob): Action[] {
  const actions: Action[] = [];
  if (job.cancellable) actions.push("cancel");
  if (job.kind === "harvest" && job.state === "completed" && job.hasResult) actions.push("review");
  if (job.kind === "publish") actions.push("history");
  if (job.state !== "running") actions.push("dismiss");
  return actions;
}

function part<T extends HTMLElement>(row: HTMLElement, selector: string): T {
  const node = row.querySelector<T>(selector);
  if (!node) throw new Error(`Missing background work part: ${selector}`);
  return node;
}

function create(job: BackgroundJob): HTMLLIElement {
  const row = document.createElement("li");
  row.dataset.id = job.id;
  const head = document.createElement("div");
  head.className = "job-head";
  const title = document.createElement("strong");
  title.className = "job-title";
  const state = document.createElement("span");
  state.className = "job-state";
  head.append(title, state);
  const detail = document.createElement("p");
  detail.className = "job-detail";
  const actions = document.createElement("div");
  actions.className = "job-actions";
  row.append(head, detail, actions);
  return row;
}

function control(action: Action, job: BackgroundJob): HTMLCalciteButtonElement {
  const button = document.createElement("calcite-button");
  button.dataset.action = action;
  button.setAttribute("scale", "s");
  button.setAttribute("label", `${actionLabel[action]}: ${job.title}`);
  if (action !== "review") { button.setAttribute("appearance", "outline"); button.setAttribute("kind", "neutral"); }
  button.textContent = actionLabel[action];
  return button;
}

// Rows are updated in place so a keyboard user's focus survives the progress ticks.
function update(row: HTMLLIElement, job: BackgroundJob) {
  row.dataset.state = job.state;
  row.dataset.kind = job.kind;
  part(row, ".job-title").textContent = job.title;
  part(row, ".job-state").textContent = stateWord[job.state];
  const detail = part(row, ".job-detail");
  detail.textContent = job.state === "running" ? progressText(job.progress) || "Starting…" : job.outcome || stateWord[job.state];
  let meter = row.querySelector("progress");
  if (job.state === "running") {
    if (!meter) { meter = document.createElement("progress"); detail.after(meter); }
    meter.setAttribute("aria-label", `${job.title} progress`);
    if (job.progress.total) { meter.max = job.progress.total; meter.value = Math.min(job.progress.done, job.progress.total); }
    else { meter.removeAttribute("value"); meter.removeAttribute("max"); }
  } else meter?.remove();
  const wanted = actionsFor(job);
  const actions = part(row, ".job-actions");
  if (actions.dataset.set !== wanted.join()) {
    actions.dataset.set = wanted.join();
    actions.replaceChildren(...wanted.map(action => control(action, job)));
  }
  actions.hidden = wanted.length === 0;
}

export function setupBackgroundWork() {
  const lookup = <T extends HTMLElement>(id: string) => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`Missing background work element: ${id}`);
    return node as T;
  };
  const section = lookup("background-work");
  const list = lookup<HTMLUListElement>("background-jobs");
  const more = lookup("background-work-more");
  const status = lookup("background-work-status");

  function render() {
    const all = backgroundJobs().sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || b.createdAt - a.createdAt);
    const shown = all.slice(0, SHOWN);
    section.hidden = all.length === 0;
    more.hidden = all.length <= SHOWN;
    more.textContent = `${all.length - SHOWN} more not shown. Dismiss finished work to see it.`;
    const rows = new Map(Array.from(list.children, row => [(row as HTMLLIElement).dataset.id, row as HTMLLIElement]));
    const keep = new Set(shown.map(job => job.id));
    for (const [id, row] of rows) if (!id || !keep.has(id)) row.remove();
    let cursor = list.firstElementChild;
    for (const job of shown) {
      const row = rows.get(job.id) ?? create(job);
      update(row, job);
      if (row === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(row, cursor);
    }
  }

  async function run(action: Action, job: BackgroundJob, button: HTMLCalciteButtonElement) {
    status.textContent = "";
    if (action === "review" || action === "history") {
      await closeSidebar();
      document.dispatchEvent(action === "review"
        ? new CustomEvent("studioReviewHarvest", { detail: { id: job.id } })
        : new Event("studioOpenImportHistory"));
      return;
    }
    button.disabled = true;
    try {
      if (action === "cancel") await cancelJob(job.id); else await dismissJob(job.id);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "That did not work. Try again.";
      button.disabled = false;
    }
  }

  list.addEventListener("click", event => {
    const button = event.target instanceof Element ? event.target.closest<HTMLCalciteButtonElement>("calcite-button[data-action]") : null;
    const action = button?.dataset.action;
    const id = button?.closest<HTMLLIElement>("li")?.dataset.id;
    const job = backgroundJobs().find(entry => entry.id === id);
    if (button && isAction(action) && job) void run(action, job, button);
  });
  lookup("studio-connections").addEventListener("calciteDialogClose", () => { status.textContent = ""; });
  onBackgroundJobs(render);
  render();
}

import "@esri/calcite-components/components/calcite-button";
import "@esri/calcite-components/components/calcite-chip";
import "@esri/calcite-components/components/calcite-icon";
import "@esri/calcite-components/components/calcite-label";
import "@esri/calcite-components/components/calcite-link";
import "@esri/calcite-components/components/calcite-input";
import "@esri/calcite-components/components/calcite-input-text";
import "@esri/calcite-components/components/calcite-text-area";
import "@esri/calcite-components/components/calcite-checkbox";
import "@esri/calcite-components/components/calcite-popover";
import "@esri/calcite-components/components/calcite-block";
import "@esri/calcite-components/components/calcite-shell";
import "@esri/calcite-components/components/calcite-panel";
import "@esri/calcite-components/components/calcite-card";
import "@esri/calcite-components/components/calcite-dialog";
import "@esri/calcite-components/components/calcite-notice";
import "@esri/calcite-components/components/calcite-combobox";
import "@esri/calcite-components/components/calcite-combobox-item";
import "@esri/calcite-components/components/calcite-tree";
import "@esri/calcite-components/components/calcite-tree-item";
import { setAssetPath } from "@esri/calcite-components";
import "./styles.css";
import { MAX_COLLECTION_ITEMS, boundsFromInput, exportBatch, exportCollection, exportStaticCatalog, issues, isObject, lockedGeometry, manualDraft, samples, stacFilename, validateUrl, type Draft } from "./domain.ts";
import { copyResourceUrl } from "./resource-links.ts";
import { proAccessHandoff } from "./collection-access.ts";
import { strToU8, zipSync } from "fflate";
import { readFile } from "./ingest.ts";
import { setupWorkflows, type BatchChoice, type ReviewTarget } from "./workflows.ts";
import { setupPublisher } from "./publisher.ts";
import { isoMetadata } from "./iso-metadata.ts";
import { initializeStudioIdentity, studioSession } from "./studio-identity.ts";
import { initializeMcpAuthorization } from "./mcp-authorization.ts";
import { singleNotice } from "./notices.ts";
import { logActivity } from "./activity-log.ts";
import { setupActivityPanel } from "./activity-panel.ts";
import { setupBackgroundWork } from "./background-work.ts";
import { setupBackgroundJobs } from "./jobs.ts";
import { setupSidebar } from "./studio-sidebar.ts";
import { setupStudioSettings } from "./studio-settings.ts";
import { setupAssetAccess, setupAssetViewer } from "./asset-access.ts";
import { assetUrl, sourceThumbnailPath } from "./workspace.ts";
import { registrationAccount } from "./source-registry.ts";
import type { SourceThumbnailWrite } from "./source-client.ts";
import { applyAcquisitionTime, draftCapabilities, draftReviewItem, reviewIssues, reviewItems, type ReviewFilter } from "./review.ts";
import { descriptiveMetadata, metadataGaps, reviewedProperties } from "./descriptive-metadata.ts";

setAssetPath("/assets/calcite/");
setupStudioSettings();
await initializeStudioIdentity();
initializeMcpAuthorization();
if (new URLSearchParams(location.search).has("asset")) {
  setupAssetViewer();
} else {
type ValueControl = HTMLElement & { value: string; disabled: boolean };
type Button = HTMLElement & { disabled: boolean };
type Checkbox = HTMLElement & { checked: boolean };
type FileControl = ValueControl & { files: FileList | undefined };
function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing application element: ${id}`);
  return element as T;
}
setupSidebar();
setupBackgroundJobs(studioSession);
setupActivityPanel(studioSession);
setupBackgroundWork();
const controls = {
  id: el<ValueControl>("item-id"), title: el<ValueControl>("item-title"),
  datetime: el<ValueControl>("datetime"), href: el<ValueControl>("href")
};
const bounds = ["west", "south", "east", "north"].map(id => el<ValueControl>(id));
const collectionInput = el<ValueControl>("collection");
const catalogInput = el<ValueControl>("catalog");
let drafts: Draft[] = [];
let selected = "";
const removalSelection = new Set<string>();
let selectionMode = false;
let pendingRemoval = new Set<string>();
let removedDrafts: { draft: Draft; index: number }[] = [];
const descriptiveControls = Object.fromEntries(["description", "license", "keywords", "platform", "instruments", "providers"]
  .map(field => [field, el<ValueControl>(`item-${field}`)]));
let busy = false;
let reviewFilter: ReviewFilter = "all";
let downloadedUrl: string | null = null;
let catalogTouched = false;
let reviewMap: Awaited<ReturnType<typeof import("./spatial-review.ts").createSpatialReview>> | undefined;
let mapLoading = false;
const current = () => drafts.find(d => d.key === selected);
const collection = () => collectionInput.value.trim();
const catalog = () => catalogInput.value.trim();
const allErrors = () => drafts.reduce((sum, d) => sum + issues(d, collection(), drafts).length, 0);
const readyForPublication = () => drafts.some(draft => !reviewIssues(draft, collection(), drafts).length);
const shownDrafts = () => reviewItems(drafts, collection(), reviewFilter, el<ValueControl>("review-search").value);
const destinationChanged = () => {
  assetAccess.restore([]);
  document.dispatchEvent(new Event("studioDestinationChanged"));
};
const changed = () => {
  el<Checkbox>("ack").checked = false;
  document.dispatchEvent(new Event("studioDraftChanged"));
};
const assetAccess = setupAssetAccess(() => { changed(); renderStatus(); });

function message(text = "", success = false) {
  el("message").replaceChildren();
  if (!text) return;
  logActivity(success ? "success" : "warning", "Review", text);
  const box = document.createElement("calcite-notice");
  box.open = true; box.kind = success ? "success" : "warning"; box.width = "full";
  const content = document.createElement("span");
  content.slot = "message"; content.textContent = text;
  box.append(content);
  el("message").append(box);
  requestAnimationFrame(() => {
    if (box.isConnected && !el("stac-workspace").hidden)
      box.scrollIntoView({ block: "start", behavior: "instant" });
  });
}

function renderWorkspace(focus = false) {
  el("review-panel").hidden = !drafts.length;
  el("stac-empty-state").hidden = !!drafts.length;
  if (drafts.length) renderEditor();
  else {
    el("extraction-result").hidden = true;
    renderStatus();
  }
  if (focus) {
    const target = el(drafts.length ? "review-heading" : "stac-heading");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: "instant", block: "start" });
  }
}

function renderStatus() {
  const privateViewing = el<Checkbox>("browser-assets").checked;
  el("private-asset-options").hidden = !privateViewing;
  const groups = assetAccess.selected().length;
  const accessSummary = privateViewing
    ? `Assets: private viewing · publisher${groups ? ` + ${groups} group${groups === 1 ? "" : "s"}` : " only"}`
    : el<Checkbox>("canonical-assets").checked
      ? "Assets: ArcGIS Pro storage URLs"
      : "Assets: original links";
  el("asset-access-summary").textContent = accessSummary;
  el("asset-access-confirmation").textContent = accessSummary;
  el("batch-count").textContent = String(drafts.length);
  for (const key of removalSelection) if (!drafts.some(draft => draft.key === key)) removalSelection.delete(key);
  renderRemovalSelection();
  const list = el("item-list");
  list.replaceChildren();
  const complete = drafts.filter(draft => !reviewIssues(draft, collection(), drafts).length).length;
  const visible = new Set(shownDrafts().map(draft => draft.key));
  el("review-filter-status").textContent = `${visible.size} shown · ${complete} ready · ${drafts.length - complete} need attention`;
  el("review-no-results").hidden = visible.size > 0;
  el<HTMLCalciteComboboxElement>("review-filter").disabled = busy;
  el<ValueControl>("review-search").disabled = busy;
  drafts.forEach((draft, i) => {
    const errors = reviewIssues(draft, collection(), drafts);
    if (!visible.has(draft.key)) return;
    const button = document.createElement("calcite-button");
    button.disabled = busy;
    button.setAttribute("appearance", "transparent");
    button.setAttribute("width", "full");
    button.setAttribute("icon-start", errors.length ? "exclamation-mark-triangle" : "check-circle");
    button.setAttribute("aria-pressed", String(selected === draft.key));
    button.setAttribute("aria-label", `Review item ${i + 1}: ${draft.title || draft.filename}`);
    button.className = `item-button ${errors.length ? "needs-review" : ""} ${selected === draft.key ? "active" : ""}`;
    const label = document.createElement("span");
    label.className = "item-label";
    const title = document.createElement("strong");
    title.textContent = draft.title || draft.filename;
    const status = document.createElement("small");
    status.textContent = errors.length ? `${errors.length} issue${errors.length === 1 ? "" : "s"} to review` : "Ready for review";
    label.append(title, status); button.append(label);
    if (draft.metadata?.thumbnail) {
      const thumbnail = document.createElement("img");
      thumbnail.className = "review-thumbnail";
      thumbnail.src = `data:image/png;base64,${draft.metadata.thumbnail.data}`;
      thumbnail.alt = "";
      thumbnail.loading = "lazy";
      button.prepend(thumbnail);
    }
    button.addEventListener("click", () => { if (!busy) { selected = draft.key; message(); renderEditor(); } });
    const row = document.createElement("div");
    row.className = `batch-item-row${selectionMode ? " selecting" : ""}`;
    const checkbox = document.createElement("calcite-checkbox");
    checkbox.scale = "l";
    checkbox.hidden = !selectionMode;
    checkbox.disabled = busy;
    checkbox.checked = removalSelection.has(draft.key);
    checkbox.label = `Select item ${i + 1}: ${draft.title || draft.filename}`;
    checkbox.addEventListener("calciteCheckboxChange", () => {
      if (busy) return;
      if (checkbox.checked) removalSelection.add(draft.key);
      else removalSelection.delete(draft.key);
      renderRemovalSelection();
    });
    row.append(checkbox, button);
    list.append(row);
  });
  const draft = current();
  el("batch-undo-remove").hidden = !removedDrafts.length;
  el<Button>("batch-undo-remove").disabled = busy;
  const errors = draft ? reviewIssues(draft, collection(), drafts) : [];
  if (draft) {
    const capability = draftCapabilities(draft);
    el("spatial-summary").textContent = `${capability.label}. ${capability.imageryDisplay.eligible
      ? "A COG map-layer candidate is available; viewer access is not verified."
      : "Review map shows metadata geometry only, not imagery pixels."}`;
  }
  const box = el("item-errors");
  box.replaceChildren();
  box.hidden = !errors.length;
  box.classList.toggle("valid", !errors.length);
  const title = document.createElement("strong");
  title.textContent = errors.length ? "Needs your attention" : "Core fields complete";
  box.append(title);
  if (errors.length) {
    const list = document.createElement("ul");
    errors.forEach(error => { const li = document.createElement("li"); li.textContent = error; list.append(li); });
    box.append(list);
  }
  el("readiness").textContent = `${complete} of ${drafts.length} items ready for publication review`;
  el("delivery-review-help").hidden = !drafts.length || complete === drafts.length;
  const href = draft?.href.trim() || "";
  const validLink = !!href && !validateUrl(href);
  const link = el<HTMLCalciteLinkElement>("asset-open");
  link.hidden = !validLink;
  if (validLink) link.href = href; else link.removeAttribute("href");
  el<HTMLCalciteButtonElement>("asset-copy").disabled = busy || !validLink;
  el("asset-source-guidance").hidden = !!href;
  updateReviewMap();
  renderDownload();
}

function updateReviewMap() {
  if (!reviewMap || el("review-map-panel").hidden) return;
  try {
    reviewMap.update(shownDrafts().map(draft => ({ key: draft.key, item: draftReviewItem(draft) })), selected);
    const status = el("review-map-status");
    const text = "Select a location on the map or an item in the list to review it.";
    if (status.textContent !== text) status.textContent = text;
  } catch (error) {
    el("review-map-status").textContent = `Map review could not update: ${error instanceof Error ? error.message : "Unknown map error"}. Your metadata drafts are unchanged.`;
  }
}

el("review-map-toggle").addEventListener("click", async () => {
  if (busy) return;
  const panel = el("review-map-panel");
  const toggle = el<HTMLCalciteButtonElement>("review-map-toggle");
  panel.hidden = !panel.hidden;
  toggle.textContent = panel.hidden ? "Show review map" : "Hide review map";
  toggle.setAttribute("aria-expanded", String(!panel.hidden));
  if (panel.hidden || mapLoading) return;
  panel.scrollIntoView({ block: "nearest", behavior: "instant" });
  if (!reviewMap) {
    mapLoading = true;
    toggle.loading = true;
    el("review-map-status").textContent = "Loading spatial review. Your source images stay in place.";
    try {
      const { createSpatialReview } = await import("./spatial-review.ts");
      reviewMap = await createSpatialReview(el("review-map"), key => {
        if (busy || !shownDrafts().some(draft => draft.key === key)) return;
        selected = key;
        renderEditor();
      });
      el("review-map-status").textContent = "Select a location on the map or an item in the list to review it.";
    } catch (error) {
      el("review-map-status").textContent = `Spatial review unavailable: ${error instanceof Error ? error.message : "Map initialization failed"}. You can still review metadata in the list. If a module download failed, save your workspace and reload before trying again.`;
    } finally {
      mapLoading = false;
      toggle.loading = false;
    }
  }
  updateReviewMap();
});

function renderEditor() {
  const draft = current();
  if (!draft) return;
  el("editor-title").textContent = draft.title || "Untitled item";
  el("source-badge").textContent = `${draft.source === "sample" ? "Illustrative sample" : draft.source + " source"} / ${draft.filename}`;
  const preview = el<HTMLImageElement>("image-preview");
  preview.hidden = !draft.metadata?.thumbnail;
  if (draft.metadata?.thumbnail) {
    preview.src = "data:image/png;base64," + draft.metadata.thumbnail.data;
    preview.alt = `${draft.title}: ${draft.metadata.thumbnail.method}`;
    preview.title = draft.metadata.thumbnail.method;
  } else preview.removeAttribute("src");
  el("facts").replaceChildren(...draft.facts.map(fact => {
    const span = document.createElement("span"); span.textContent = fact; return span;
  }));
  for (const key of Object.keys(controls) as (keyof typeof controls)[]) controls[key].value = draft[key];
  const props = reviewedProperties(draft);
  const candidate = props["studio:filename_datetime_candidate"];
  const timeHint = el("filename-time-hint");
  timeHint.hidden = typeof candidate !== "string" || !candidate;
  timeHint.textContent = timeHint.hidden ? "" : `Filename candidate: ${candidate}. Verify the capture time and time zone before entering UTC.`;
  for (const [field, control] of Object.entries(descriptiveControls)) {
    const value = props[field];
    control.value = field === "providers" && Array.isArray(value)
      ? value.filter(isObject).map(provider => provider.name).join(", ")
      : Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : "";
    control.disabled = busy;
  }
  const gaps = metadataGaps(props);
  el("metadata-gaps").textContent = gaps.length ? `Not supplied: ${gaps.join(", ")}. No values are inferred.` : "Descriptive metadata supplied; verify rights and source accuracy.";
  bounds.forEach((input, i) => {
    input.value = !lockedGeometry(draft) && draft.boundsInput ? draft.boundsInput[i] : draft.bbox ? String(draft.bbox[i]) : "";
    input.disabled = busy || lockedGeometry(draft);
  });
  el("coverage-note").textContent = lockedGeometry(draft)
    ? "Source geometry and bounds are preserved. A camera point is not an image footprint. Geometry editing is not included."
    : "Export uses this rectangular envelope, not a cloud mask or valid-data footprint.";
  el("asset-label").textContent = `Asset URL (${draft.assetKey})`;
  el<HTMLCalciteBlockElement>("asset-details").expanded = !draft.origin || !draft.href;
  el("asset-link-status").textContent = draft.origin && draft.href ? "From your source's hosting address. Data access may require sign-in." : "";
  el<HTMLCalciteBlockElement>("technical-details").expanded = !draft.bbox;
  el("warnings").replaceChildren(...draft.warnings.map(warning => {
    const li = document.createElement("li"); li.textContent = warning; return li;
  }));
  renderStatus();
}

function readEditor() {
  const draft = current();
  if (busy || !draft) return;
  for (const key of Object.keys(controls) as (keyof typeof controls)[]) draft[key] = controls[key].value;
  el("asset-link-status").textContent = "";
  if (!lockedGeometry(draft)) {
    draft.boundsInput = [bounds[0].value, bounds[1].value, bounds[2].value, bounds[3].value];
    draft.bbox = boundsFromInput(draft.boundsInput);
  }

  el<Checkbox>("ack").checked = false;
  renderStatus();
  changed();
}

function renderDownload() {
  const valid = !!drafts.length && allErrors() === 0;
  const preview = el<HTMLCalciteBlockElement>("preview-block");
  preview.disabled = busy || !valid;
  if (!valid) preview.expanded = false;
  el("json-preview").textContent = valid && preview.expanded ? JSON.stringify(exportBatch(drafts, collection()), null, 2) : "";
  el("collection-preview").textContent = valid && preview.expanded ? JSON.stringify(exportCollection(drafts, collection()), null, 2) : "";
  el("sample-warning").hidden = !drafts.some(d => d.source === "sample");
  el<Checkbox>("ack").toggleAttribute("disabled", busy || !valid);
  el<HTMLCalciteCheckboxElement>("canonical-assets").disabled = busy;
  el<HTMLCalciteCheckboxElement>("browser-assets").disabled = busy;
  assetAccess.setBusy(busy);
  el<Button>("download-catalog").disabled = busy || !valid || !el<Checkbox>("ack").checked;
  el<Button>("publish-open").disabled = busy || !readyForPublication();
}

const runDialog = el<HTMLCalciteDialogElement>("review-run-choice");
let runChoice: ReviewTarget | null = null;
runDialog.addEventListener("calciteDialogOpen", () => void el<HTMLCalciteButtonElement>("review-run-cancel").setFocus());
for (const [id, target] of [["review-run-new", "new"], ["review-run-add", "add"], ["review-run-cancel", null]] as const) {
  el(id).addEventListener("click", () => {
    if (!runDialog.open || el<Button>(id).disabled) return;
    runChoice = target;
    runDialog.open = false;
  });
}
let identityVersion = 0;
document.addEventListener("studioIdentityChanged", () => {
  identityVersion++;
  runChoice = null; runDialog.open = false;
});
function chooseReview(count: number, { addCount = count, addNote = "", batchNote = "" }: BatchChoice = {}): Promise<ReviewTarget | null> {
  if (!drafts.length && !removedDrafts.length) return Promise.resolve("new");
  const capacity = MAX_COLLECTION_ITEMS - drafts.length;
  el("review-run-summary").textContent = `Incoming batch: ${count} item${count === 1 ? "" : "s"}. ${batchNote ? batchNote + " " : ""}Current review: ${collection() || "unnamed collection"} · ${drafts.length} item${drafts.length === 1 ? "" : "s"}.${removedDrafts.length ? " Starting a new review also clears Undo last removal." : ""}`;
  el<Button>("review-run-add").disabled = !addCount || addCount > capacity;
  const note = el("review-run-add-note");
  note.textContent = addCount > capacity ? `Only ${capacity} more items fit in the current review.` : addNote;
  note.hidden = !note.textContent;
  runChoice = null;
  return new Promise(resolve => {
    runDialog.addEventListener("calciteDialogClose", () => resolve(runChoice), { once: true });
    runDialog.open = true;
  });
}
function resetReviewControls() {
  removedDrafts = []; pendingRemoval.clear(); removalSelection.clear(); selectionMode = false;
  reviewFilter = "all"; el<HTMLCalciteComboboxElement>("review-filter").value = "all";
  el<ValueControl>("review-search").value = "";
  el<ValueControl>("batch-datetime").value = "";
  el("batch-edit-status").textContent = "";
  el<HTMLDetailsElement>("asset-access").open = false;
  el<HTMLCalciteBlockElement>("pro-asset-options").expanded = false;
  el<HTMLCalciteBlockElement>("preview-block").expanded = false;
  el("extraction-result").hidden = true;
  message();
}
function acceptDrafts(incoming: Draft[], target: ReviewTarget) {
  if (!incoming.length) throw new Error("No metadata items were produced.");
  if (incoming.length + (target === "add" ? drafts.length : 0) > MAX_COLLECTION_ITEMS)
    throw new Error(`This collection is limited to ${MAX_COLLECTION_ITEMS} items. Remove items before adding more.`);
  if (target === "new") {
    if (drafts.length || removedDrafts.length) collectionInput.value = "";
    resetReviewControls();
    el<Checkbox>("browser-assets").checked = false;
    el<Checkbox>("canonical-assets").checked = false;
    assetAccess.restore([]);
    drafts = [];
  }
  drafts.push(...incoming);
  selected = incoming[0].key;
  changed();
}

async function loadAndReview(incoming: Draft[], manual = false) {
  if (busy) return;
  const version = identityVersion;
  setBusy(true);
  try {
    const target = manual && drafts.length ? "add" : await chooseReview(incoming.length);
    if (!target || version !== identityVersion) return;
    acceptDrafts(incoming, target); message();
    el<HTMLCalciteBlockElement>("source-panel").expanded = false;
    renderWorkspace(true);
  }
  catch (error) { message(error instanceof Error ? error.message : "Could not add items."); }
  finally { setBusy(false); }
}

function setBusy(value: boolean, notifyWorkspace = true) {
  busy = value;
  for (const id of ["load-sample", "manual", "remove", "batch-clear"])
    el<Button>(id).disabled = value;
  for (const control of [...Object.values(controls), collectionInput, catalogInput]) control.disabled = value;
  for (const control of Object.values(descriptiveControls)) control.disabled = value;
  bounds.forEach(control => { const draft = current(); control.disabled = value || !!draft && lockedGeometry(draft); });
  el<HTMLCalciteBlockElement>("source-panel").disabled = value;
  el<FileControl>("files").disabled = value;
  el("stac-workspace").setAttribute("aria-busy", String(value));
  renderStatus();
  if (notifyWorkspace) document.dispatchEvent(new CustomEvent("studioEditorBusy", { detail: value }));
}
document.addEventListener("studioWorkflowBusy", event => {
  if (event instanceof CustomEvent && typeof event.detail === "boolean") setBusy(event.detail, false);
});

el("asset-copy").addEventListener("click", async () => {
  if (busy) return;
  try { await copyResourceUrl(controls.href.value.trim()); el("asset-link-status").textContent = "Data URL copied."; }
  catch (error) { el("asset-link-status").textContent = error instanceof Error ? error.message : "Data URL could not be copied."; }
});
el("load-sample").addEventListener("click", () => void loadAndReview(samples()));
el("manual").addEventListener("click", () => void loadAndReview([manualDraft()], true));
el("files").addEventListener("calciteInputInput", async () => {
  if (busy) return;
  const picker = el<FileControl>("files");
  const files = Array.from(picker.files || []);
  if (!files.length) return;
  setBusy(true);
  message("Reading local metadata. Your files are not being uploaded.");
  const failures: string[] = [];
  const incoming: Draft[] = [];
  const version = identityVersion;
  try {
    for (const file of files) {
      try {
        const items = await readFile(file);
        if (version !== identityVersion) return;
        if (incoming.length + items.length > MAX_COLLECTION_ITEMS)
          throw new Error(`This batch is limited to ${MAX_COLLECTION_ITEMS} items.`);
        incoming.push(...items);
      } catch (error) { failures.push(`${file.name}: ${error instanceof Error ? error.message : "Metadata could not be read."}`); }
    }
    if (version !== identityVersion) return;
    if (incoming.length) {
      const target = await chooseReview(incoming.length, { batchNote: failures.length ? `${failures.length} file(s) could not be added.` : "" });
      if (!target || version !== identityVersion) { message(); return; }
      acceptDrafts(incoming, target);
    }
  } finally {
    picker.value = "";
    setBusy(false);
  }
  if (incoming.length) {
    el<HTMLCalciteBlockElement>("source-panel").expanded = false;
    renderWorkspace(true);
  } else renderWorkspace();
  message(failures.length ? `${incoming.length} items added. ${failures.join(" ")}` : `${incoming.length} items read locally. Review the missing metadata.`, !failures.length);
});
el("remove").addEventListener("click", () => {
  if (!busy && current()) requestRemoval(new Set([selected]));
});
el("batch-clear").addEventListener("click", () => {
  if (!busy && drafts.length) requestRemoval(new Set(drafts.map(draft => draft.key)));
});
function requestRemoval(keys: Set<string>) {
  pendingRemoval = new Set(keys);
  const names = drafts.filter(draft => keys.has(draft.key)).map(draft => draft.title || draft.id);
  const dialog = el<HTMLCalciteDialogElement>("draft-removal");
  dialog.heading = names.length === drafts.length ? "Clear all draft items?" : "Remove browser drafts?";
  el("draft-removal-summary").textContent = `${names.length} draft${names.length === 1 ? "" : "s"}: ${names.slice(0, 5).join("; ")}${names.length > 5 ? `; and ${names.length - 5} more` : ""}.`;
  dialog.open = true;
}
el("draft-removal-cancel").addEventListener("click", () => {
  pendingRemoval.clear();
  el<HTMLCalciteDialogElement>("draft-removal").open = false;
});
el("draft-removal-confirm").addEventListener("click", () => {
  if (busy || !pendingRemoval.size) return;
  removedDrafts = drafts.flatMap((draft, index) => pendingRemoval.has(draft.key) ? [{ draft, index }] : []);
  const count = removedDrafts.length;
  drafts = drafts.filter(draft => !pendingRemoval.has(draft.key));
  pendingRemoval.clear(); removalSelection.clear();
  if (!drafts.length) {
    selectionMode = false;
    reviewFilter = "all";
    el<HTMLCalciteComboboxElement>("review-filter").value = "all";
    el<ValueControl>("review-search").value = "";
  }
  el<HTMLCalciteDialogElement>("draft-removal").open = false;
  if (!drafts.some(draft => draft.key === selected)) selected = shownDrafts()[0]?.key || drafts[0]?.key || "";
  changed();
  renderWorkspace(true);
  message(`${count} item${count === 1 ? "" : "s"} removed from this browser draft only. Source images and published records are unchanged. Save the workspace to keep these changes.`, true);
});
el("batch-undo-remove").addEventListener("click", () => {
  if (busy || !removedDrafts.length) return;
  if (drafts.length + removedDrafts.length > MAX_COLLECTION_ITEMS) {
    message(`Undo would exceed the ${MAX_COLLECTION_ITEMS}-item limit. Remove newly added items first.`);
    return;
  }
  for (const { draft, index } of removedDrafts) if (!drafts.some(existing => existing.key === draft.key))
    drafts.splice(Math.min(index, drafts.length), 0, draft);
  selected = removedDrafts[0].draft.key;
  removedDrafts = [];
  changed(); renderWorkspace(true); message("Last removal undone. Save the workspace to retain the restored drafts.", true);
});
el("batch-select-mode").addEventListener("click", () => {
  if (busy) return;
  selectionMode = !selectionMode;
  if (!selectionMode) removalSelection.clear();
  renderStatus();
});
function renderRemovalSelection() {
  const all = el<HTMLCalciteCheckboxElement>("batch-select-all");
  const visible = shownDrafts();
  const count = visible.filter(draft => removalSelection.has(draft.key)).length;
  all.disabled = busy || !visible.length;
  all.checked = visible.length > 0 && count === visible.length;
  all.indeterminate = count > 0 && count < visible.length;
  el("batch-selection-tools").hidden = !selectionMode;
  el<Button>("batch-select-mode").disabled = busy;
  el("batch-select-mode").textContent = selectionMode ? "Done selecting" : "Select items";
  el("batch-selection-summary").textContent = `${removalSelection.size} selected${removalSelection.size - count ? ` (${removalSelection.size - count} hidden by search/filter)` : ""}`;
  const remove = el<HTMLCalciteButtonElement>("batch-remove-selected");
  remove.disabled = busy || !removalSelection.size;
  remove.textContent = removalSelection.size ? `Remove selected (${removalSelection.size})` : "Remove selected";
  el<Button>("batch-apply").disabled = busy || !removalSelection.size;
  el<ValueControl>("batch-datetime").disabled = busy;
  el<Button>("review-map-toggle").disabled = busy;
  el("batch-edit-summary").textContent = `${removalSelection.size} selected across all filters.`;
}
el("batch-select-all").addEventListener("calciteCheckboxChange", () => {
  if (busy) return;
  const checked = el<HTMLCalciteCheckboxElement>("batch-select-all").checked;
  for (const draft of shownDrafts()) {
    if (checked) removalSelection.add(draft.key);
    else removalSelection.delete(draft.key);
  }
  renderStatus();
});
el("review-filter").addEventListener("calciteComboboxChange", () => {
  if (busy) return;
  const value = el<HTMLCalciteComboboxElement>("review-filter").value;
  if (value !== "all" && value !== "attention" && value !== "ready") {
    message("Choose All items, Needs attention, or Ready.");
    return;
  }
  reviewFilter = value;
  const shown = shownDrafts();
  if (shown.length && !shown.some(draft => draft.key === selected)) selected = shown[0].key;
  if (current()) renderEditor(); else renderStatus();
});
el("batch-apply").addEventListener("click", () => {
  if (busy) return;
  try {
    const count = applyAcquisitionTime(drafts, removalSelection, el<ValueControl>("batch-datetime").value.trim());
    changed();
    renderEditor();
    el("batch-edit-status").textContent = `Acquisition time updated for ${count} item${count === 1 ? "" : "s"}. Nothing was published.`;
  } catch (error) {
    el("batch-edit-status").textContent = error instanceof Error ? error.message : "Shared metadata could not be applied.";
  }
});
el("batch-remove-selected").addEventListener("click", () => {
  if (busy || !removalSelection.size) return;
  requestRemoval(removalSelection);
});
el("review-search").addEventListener("calciteInputTextInput", () => {
  const shown = shownDrafts();
  if (shown.length && !shown.some(draft => draft.key === selected)) selected = shown[0].key;
  if (current()) renderEditor(); else renderStatus();
});
document.addEventListener("calciteInputTextInput", event => {
  if (busy) return;
  if (event.target === catalogInput) { catalogTouched = true; destinationChanged(); }
  else if (event.target === collectionInput) { el<Checkbox>("ack").checked = false; renderStatus(); changed(); }
  else if ([...Object.values(controls), ...bounds].some(control => event.target === control)) readEditor();
  else {
    const field = Object.keys(descriptiveControls).find(key => event.target === descriptiveControls[key]);
    const draft = current();
    if (!field || !draft) return;
    const text = descriptiveControls[field].value.trim();
    const list = text.split(",").map(value => value.trim()).filter(Boolean);
    try {
      draft.descriptive = descriptiveMetadata({ ...draft.descriptive, [field]: field === "providers"
        ? list.map(name => ({ name, roles: ["producer"] })) : ["keywords", "instruments"].includes(field) ? list : text });
      const gaps = metadataGaps(reviewedProperties(draft));
      el("metadata-gaps").textContent = gaps.length ? `Not supplied: ${gaps.join(", ")}. No values are inferred.` : "Descriptive metadata supplied; verify rights and source accuracy.";
      changed(); renderStatus();
    } catch (error) { message(error instanceof Error ? error.message : "Descriptive metadata could not be updated."); }
  }
});
el("ack").addEventListener("calciteCheckboxChange", () => {
  renderDownload();
});
el("canonical-assets").addEventListener("calciteCheckboxChange", () => {
  if (el<Checkbox>("canonical-assets").checked) el<Checkbox>("browser-assets").checked = false;
  changed();
  renderStatus();
});
el("browser-assets").addEventListener("calciteCheckboxChange", () => {
  if (el<Checkbox>("browser-assets").checked) el<Checkbox>("canonical-assets").checked = false;
  changed(); renderStatus();
});
el("preview-block").addEventListener("calciteBlockExpand", renderDownload);
el("preview-block").addEventListener("calciteBlockCollapse", renderDownload);
function downloadStac() {
  if (busy) return;
  if (!drafts.length || allErrors()) {
    const invalid = drafts.find(draft => issues(draft, collection(), drafts).length);
    if (invalid) selected = invalid.key;
    renderWorkspace(true);
    message("Complete the highlighted metadata before downloading.");
    return;
  }
  if (!el<Checkbox>("ack").checked) { message("Confirm the review acknowledgement before downloading."); return; }
  try {
    const files = exportStaticCatalog(drafts, collection());
    const archive: Record<string, Uint8Array> = {};
    archive["arcgis-pro-access.json"] = strToU8(JSON.stringify(proAccessHandoff(drafts, collection()), null, 2) + "\n");
    drafts.forEach((draft, index) => {
      const preview = draft.metadata?.thumbnail;
      if (!preview) return;
      const name = String(index + 1).padStart(6, "0");
      const item = files[`items/${name}.json`];
      if (!isObject(item.assets)) throw new Error("Catalog item assets are missing.");
      item.assets = { ...item.assets, thumbnail: {
        href: `../thumbnails/${name}.png`, type: "image/png", roles: ["thumbnail"], title: preview.method
      } };
      archive[`thumbnails/${name}.png`] = Uint8Array.from(atob(preview.data), c => c.charCodeAt(0));
    });
    for (const [path, value] of Object.entries(files)) {
      if (value.type === "Feature") {
        const xmlPath = path.replace(/\.json$/, ".xml");
        archive[xmlPath] = strToU8(isoMetadata(value));
        value.links = [...(Array.isArray(value.links) ? value.links : []),
          { rel: "describedby", href: "./" + xmlPath.split("/").at(-1), type: "application/xml", title: "ISO 19139 metadata" }];
      }
      archive[path] = strToU8(JSON.stringify(value, null, 2) + "\n");
    }
    const bytes = zipSync(archive, { level: 6 });
    const blob = new Blob([new Uint8Array(bytes)], { type: "application/zip" });
    const filename = stacFilename(drafts, collection(), "collection").replace("-collection.json", "-catalog.zip");
    if (downloadedUrl) URL.revokeObjectURL(downloadedUrl);
    downloadedUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = downloadedUrl;
    link.download = filename;
    link.click();
    message("Catalog ZIP downloaded. Nothing was published or hosted.", true);
  } catch (error) { message(error instanceof Error ? error.message : "Export failed."); }
}
el("download-catalog").addEventListener("click", () => downloadStac());
window.addEventListener("beforeunload", () => {
  if (downloadedUrl) URL.revokeObjectURL(downloadedUrl);
});
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  reviewMap?.destroy();
});
renderWorkspace();
setupPublisher({
  snapshot: () => {
    const reviewed = drafts.map(draft => ({ draft, problems: reviewIssues(draft, collection(), drafts) }));
    const eligible = reviewed.filter(row => !row.problems.length).map(row => row.draft);
    const excluded = reviewed.filter(row => row.problems.length).map(({ draft, problems }) => ({
      id: draft.id || draft.title || "Unnamed draft", error: problems.join(" ")
    }));
    const items = exportBatch(eligible, collection()).features;
    const sourceItems: string[] = [];
    const sourceThumbnailWrites: SourceThumbnailWrite[] = [];
    eligible.forEach((draft, index) => {
      const origin = draft.origin;
      if (!origin?.sourceKind) return;
      sourceItems.push(draft.id);
      if (origin.sourceThumbnailPath) return;
      if (!draft.metadata?.thumbnail) return;
      if (!origin.sourceLocation || !origin.sourceAssetBase || !origin.sourceTargetId || !origin.sourceUsername || !origin.etag)
        throw new Error(`Source details are incomplete for ${draft.title}. Refresh the source and re-extract this item.`);
      const path = sourceThumbnailPath(origin.path);
      const href = assetUrl(origin.sourceAssetBase, path);
      const item = items[index];
      if (!isObject(item.assets) || !isObject(item.assets.thumbnail))
        throw new Error(`Generated thumbnail is missing for ${draft.title}.`);
      item.assets.thumbnail = { ...item.assets.thumbnail, href };
      sourceThumbnailWrites.push({
        itemId: draft.id, kind: origin.sourceKind, location: origin.sourceLocation, path: origin.path, etag: origin.etag,
        thumbnailPath: path, thumbnailHref: draft.metadata.thumbnail.href || "", expectedHref: href,
        targetId: origin.sourceTargetId, username: origin.sourceUsername
      });
    });
    return { collectionId: collection(), items, excluded, sourceItems, sourceThumbnailWrites,
      canonicalAssets: el<Checkbox>("canonical-assets").checked,
      browserAssets: el<Checkbox>("browser-assets").checked,
      assetGroups: el<Checkbox>("browser-assets").checked ? assetAccess.selected() : [] };
  },
  catalog,
  initializeCatalog: value => {
    if (!catalogTouched && !catalog()) { catalogInput.value = value; renderStatus(); }
  },
  selectCatalog: value => { catalogTouched = true; catalogInput.value = value; destinationChanged(); },
  ready: readyForPublication,
  setBusy,
  disablePrivateViewing: () => {
    const checkbox = el<Checkbox>("browser-assets");
    if (!checkbox.checked) return false;
    checkbox.checked = false;
    changed(); renderStatus();
    logActivity("info", "Review", "Private viewing is off for this batch. Assets keep their original links.");
    return true;
  }
});
setupWorkflows({
  snapshot: () => ({ drafts, collection: collection(), catalog: catalog(),
    canonicalAssets: el<Checkbox>("canonical-assets").checked,
    browserAssets: el<Checkbox>("browser-assets").checked, assetGroups: assetAccess.selected(),
    assetGroupAccount: registrationAccount() }),
  replaceDrafts: remaining => {
    removedDrafts = []; pendingRemoval.clear();
    drafts = remaining;
    if (!drafts.some(draft => draft.key === selected)) selected = drafts[0]?.key || "";
    changed();
    el("extraction-result").hidden = true;
    renderWorkspace();
  },
  restore: workspace => {
    resetReviewControls();
    drafts = workspace.drafts;
    selected = drafts[0]?.key || "";
    collectionInput.value = workspace.collection;
    catalogInput.value = workspace.catalog;
    el<Checkbox>("canonical-assets").checked = workspace.canonicalAssets === true;
    // Private viewing only applies to Blob/S3 imagery; a stale setting must not follow static STAC or other public items.
    el<Checkbox>("browser-assets").checked = workspace.browserAssets === true
      && drafts.some(draft => draft.origin?.sourceKind === "azure" || draft.origin?.sourceKind === "s3");
    assetAccess.restore(workspace.assetGroupAccount === registrationAccount() ? workspace.assetGroups : []);
    catalogTouched = !!workspace.catalog.trim();
    el<Checkbox>("ack").checked = false;
    changed();
    renderWorkspace();
  },
  chooseReview,
  accept: (incoming, target, report, failed) => {
    acceptDrafts(incoming, target); message();
    const result = el("extraction-result");
    result.hidden = false; result.setAttribute("kind", failed ? "warning" : "success");
    el("extraction-result-text").textContent = report;
    el<HTMLCalciteBlockElement>("source-panel").expanded = false;
    renderWorkspace(true);
  }
});
singleNotice(["workspace-message", "publisher-status", "extraction-result"], el("message"));
}

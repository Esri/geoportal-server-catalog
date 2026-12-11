import { groupedFailures } from "./notices.ts";
import { studioFetch } from "./studio-api.ts";
import { openSidebar } from "./studio-sidebar.ts";
import { logActivity } from "./activity-log.ts";
import { extractSequentially, ExtractionFailure, extractionLabel } from "./extraction-batch.ts";
import { parseBlobLocation } from "./blob-location.ts";
import { SourceConnection, StorageKeyRequired, type ProductInventory, type ProductPackage, type StorageKey } from "./source-client.ts";
import { isGeneratedThumbnail } from "./formats.ts";
import { studioSession } from "./studio-identity.ts";
import { registeredSources, registrationAccount } from "./source-registry.ts";
import { backgroundJobs, dismissJob, progressText, type BackgroundJob } from "./jobs.ts";
import { catalogResult, readStaticStacCatalog, type StaticStacCrawl } from "./stac-catalog-client.ts";
import { importItems, isObject, MAX_COLLECTION_ITEMS, type Draft } from "./domain.ts";
import {
  WORKSPACE_KEY, MAX_CLOUD_INVENTORY, assetUrl, inventoryState, parseWorkspace,
  saveWorkspace, sourceKind, validateSource, removeSourceAndDrafts, type InventoryFile, type Source, type Workspace
} from "./workspace.ts";

export type ReviewTarget = "new" | "add";
export type BatchChoice = { addCount?: number; addNote?: string; batchNote?: string };
interface Editor {
  snapshot(): Pick<Workspace, "drafts" | "collection" | "catalog" | "canonicalAssets" | "browserAssets" | "assetGroups" | "assetGroupAccount">;
  restore(workspace: Workspace): void;
  replaceDrafts(drafts: Draft[]): void;
  chooseReview(count: number, options?: BatchChoice): Promise<ReviewTarget | null>;
  accept(drafts: Draft[], target: ReviewTarget, report: string, failed: boolean): void;
}
const labels = { device: "Device source", azure: "Azure Blob", s3: "S3", server: "Server / NAS", stac: "STAC catalog or API" };
type SourceStepAction = "connections" | "account" | "folder-access" | "none";
interface CloudBranch {
  folders: string[];
  otherFiles: string[];
  loaded: boolean;
  expanded: boolean;
  loading: boolean;
  next: string | null;
  error: string;
  seen: Set<string>;
}
const cloudBranch = (): CloudBranch => ({
  folders: [], otherFiles: [], loaded: false, expanded: false, loading: false, next: null, error: "", seen: new Set()
});

export function sourceTypeGuidance(kind: Source["kind"], _workerEnabled: boolean): string {
  if (kind === "device") return "Device sources are retired. Saved drafts remain editable; use a server folder or cloud source for new imagery.";
  if (kind === "server") return "Read from a folder mounted on the Studio server.";
  if (kind === "azure") return "Connect an Azure Blob container or folder.";
  if (kind === "stac") return "Read items from a public STAC catalog or API. Assets stay with the provider.";
  return "Connect an approved S3 bucket or folder.";
}

export function sourceNextStep(
  kind: Source["kind"], workerEnabled: boolean, signedIn: boolean, isOwner: boolean
): { label: string; action: SourceStepAction } {
  if (kind === "stac") return { label: "Crawl catalog", action: "none" };
  if (!workerEnabled) return kind === "s3"
    ? { label: "S3 runtime setup required", action: "none" }
    : { label: "Open Connections", action: "connections" };
  if (!signedIn) return { label: "Sign in to Geoportal", action: "account" };
  if (isOwner && kind === "server") return { label: "Manage folder access", action: "folder-access" };
  return { label: "View connection", action: "connections" };
}

export function setupWorkflows(editor: Editor) {
  function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
    const value = document.getElementById(id);
    if (!value || value.localName !== tag) throw new Error(`Missing ${tag}: ${id}`);
    return value as HTMLElementTagNameMap[K];
  }
  const button = (id: string) => element(id, "calcite-button");
  const text = (id: string) => element(id, "calcite-input-text");
  const combo = (id: string) => element(id, "calcite-combobox");
  const node = (id: string) => {
    const value = document.getElementById(id);
    if (!value) throw new Error(`Missing workspace element: ${id}`);
    return value;
  };
  let sources: Source[] = [];
  let selected = "";
  let extractionMode: "files" | "products" = "files";
  let automaticLocation = "", automaticName = "";
  let busy = false, dirty = false, restoreFailed = false;
  let folderSelection: { cancelled: boolean } | undefined;
  let extraction: AbortController | undefined;
  let extractionEvidence: { source: string; owner: string; url: string; report: string } | undefined;
  const backend = new SourceConnection();
  const isCloud = (kind: Source["kind"]) => kind === "azure" || kind === "s3";
  const usesWorker = (_source: Source) => backend.enabled;
  const sourceAccount = (source: Source) => isCloud(source.kind) ? studioSession().username : backend.username;
  function clearSharedInventories() {
    productInventories.clear(); productSelections.clear(); productErrors.clear();
    for (const source of sources) if (!isCloud(source.kind)) {
      remote.delete(source.id); selections.delete(source.id);
    }
  }
  const remote = new Map<string, boolean>();
  const cloudTrees = new Map<string, Map<string, CloudBranch>>();
  const selections = new Map<string, Set<string>>();
  const productInventories = new Map<string, ProductInventory>();
  const productSelections = new Map<string, Set<string>>();
  const productErrors = new Map<string, string>();
  const productLoading = new Set<string>();
  const failures = new Map<string, string>();
  const connectionErrors = new Map<string, string>();
  const active = () => sources.find(source => source.id === selected);
  const draftsFrom = (source: Source) => editor.snapshot().drafts.filter(draft => draft.origin?.sourceId === source.id);
  const repeatImagery = element("repeat-imagery", "calcite-checkbox");
  const inventoryDrafts = () => repeatImagery.checked ? [] : editor.snapshot().drafts;
  let reviewToResume = "", identityVersion = 0;
  function renderResume() {
    const snapshot = editor.snapshot();
    node("resume-collection").hidden = !snapshot.drafts.length;
    node("resume-collection-summary").textContent = `${reviewToResume || "Current review"}: ${snapshot.collection || "unnamed collection"} · ${snapshot.drafts.length} item${snapshot.drafts.length === 1 ? "" : "s"}.`;
    node("review-nav-label").textContent = reviewToResume && snapshot.drafts.length ? "Resume review" : "Review & publish";
  }
  const keyInput = (id: string) => element(id, "calcite-input");
  function showKeyFields(show: boolean, kind = sourceKind(selection("source-kind"))) {
    const cloud = isCloud(kind);
    const location = text("source-location").value.trim().replace(/\/?$/, "/");
    const service = kind === "s3" && backend.s3Connections.some(connection => location.startsWith(connection.location));
    if (service) show = false;
    node("source-key-fields").hidden = !cloud || !show;
    node("source-key-toggle").hidden = !cloud || show || service;
    node("source-azure-key-label").hidden = kind !== "azure";
    for (const id of ["source-s3-key-id-label", "source-s3-secret-label"]) node(id).hidden = kind !== "s3";
    if (!show) { keyInput("source-azure-key").value = ""; text("source-s3-key-id").value = ""; keyInput("source-s3-secret").value = ""; }
  }
  function focusKeyFields(kind: Source["kind"]) {
    node("source-key-fields").scrollIntoView({ block: "nearest" });
    void (kind === "azure" ? keyInput("source-azure-key").setFocus() : text("source-s3-key-id").setFocus());
  }
  function enteredKey(kind: Source["kind"]): StorageKey | undefined {
    if (node("source-key-fields").hidden) return undefined;
    if (kind === "azure") {
      const key = keyInput("source-azure-key").value.trim();
      return key ? { key } : undefined;
    }
    const accessKeyId = text("source-s3-key-id").value.trim(), secretAccessKey = keyInput("source-s3-secret").value.trim();
    if (!accessKeyId && !secretAccessKey) return undefined;
    if (!accessKeyId || !secretAccessKey) throw new Error("Enter both the S3 access key ID and secret access key.");
    return { accessKeyId, secretAccessKey };
  }
  button("source-key-toggle").addEventListener("click", () => {
    const kind = sourceKind(selection("source-kind"));
    showKeyFields(true, kind); focusKeyFields(kind);
  });
  text("source-location").addEventListener("calciteInputTextInput", () => {
    showKeyFields(!node("source-key-fields").hidden);
  });
  const deleteDialog = element("delete-source-dialog", "calcite-dialog");
  let deletingSource = "";
  let deleteTrigger: HTMLCalciteButtonElement | null = null;
  deleteDialog.addEventListener("calciteDialogOpen", () => { void button("delete-source-cancel").setFocus(); });
  deleteDialog.addEventListener("calciteDialogClose", () => {
    deletingSource = "";
    if (deleteTrigger?.isConnected) void deleteTrigger.setFocus();
    else node("sources-heading").focus();
    deleteTrigger = null;
  });
  button("delete-source-cancel").addEventListener("click", () => { deleteDialog.open = false; });
  button("delete-source-confirm").addEventListener("click", async () => {
    if (busy || !deletingSource) return;
    setBusy(true);
    try {
      const source = sources.find(item => item.id === deletingSource);
      if (!source) throw new Error("This source is no longer available.");
      if (source.registeredAccount) await registeredSources("delete", source);
      const before = editor.snapshot();
      const remaining = removeSourceAndDrafts({ version: 1, sources, ...before }, source.id);
      sources = remaining.sources;
      if (selected === source.id) selected = sources[0]?.id || "";
      for (const cache of [remote, cloudTrees, selections, connectionErrors]) cache.delete(source.id);
      for (const key of failures.keys()) if (key.startsWith(`${source.id}/`)) failures.delete(key);
      editor.replaceDrafts(remaining.drafts);
      markDirty(); renderSources(); renderInventory();
      deleteDialog.open = false;
      notify(`Deleted source "${source.name}"${source.registeredAccount ? " from your account" : " from this browser"} and ${before.drafts.length - remaining.drafts.length} linked drafts from this workspace. Save the workspace to keep local changes.`, false, true);
    } catch (error) { notify(errorText(error), true); }
    finally { setBusy(false); }
  });
  const errorText = (error: unknown) => error instanceof Error ? error.message : "The operation failed.";
  const isPlan = (source: Source) => !backend.enabled && source.kind !== "device" && source.kind !== "stac";
  document.addEventListener("studioSourceAccessChanged", () => {
    sourceSessionRefresh = sourceSessionRefresh.then(async () => {
      try { await backend.initialize(); clearSharedInventories(); applyBackendMode(); kindChanged(); renderSources(); renderInventory(); }
      catch (error) { notify(errorText(error), true); }
    });
  });
  document.addEventListener("studioConfigurationRestored", () => {
    sourceSessionRefresh = sourceSessionRefresh.then(async () => {
      try {
        await backend.initialize(); clearSharedInventories(); applyBackendMode(); kindChanged(); renderSources(); renderInventory();
        document.dispatchEvent(new Event("studioSourceConfigurationRestored"));
      }
      catch (error) { notify(errorText(error), true); }
    });
  });
  function renderExtraction() {
    node("source-extraction-status").textContent = backend.username
      ? `Signed in as ${backend.username}. Up to ${(backend.maxBytes / 1024 ** 2).toLocaleString()} MiB per file; one extraction at a time. No catalog writes.`
      : "Open Connections to sign in once for source access and import.";
    const kind = sourceKind(selection("source-kind"));
    node("source-type-guidance").textContent = sourceTypeGuidance(kind, backend.enabled);
    if (kind === "stac") {
      node("source-extraction").hidden = true;
      node("approved-source-roots").hidden = true;
      node("source-access-step").hidden = true;
      return;
    }
    const cloud = isCloud(kind);
    node("source-name-label").textContent = "Source name (optional)";
    node("source-extraction").hidden = !backend.enabled || cloud;
    const roots = kind === "s3" ? backend.s3Connections.map(connection => ({ ...connection, kind: "s3", assetBase: "" }))
      : [...new Map(backend.roots.filter(root => !cloud && root.kind === kind).map(root => [root.location, root])).values()];
    const picker = combo("source-root");
    picker.labelText = kind === "server" ? "Server / NAS folders"
      : kind === "azure" ? "Azure Blob locations" : kind === "s3" ? "Approved S3 service connections" : "Available locations";
    picker.label = picker.labelText;
    const previous = typeof picker.value === "string" ? picker.value : picker.value[0];
    let chosen = roots.find(root => root.location === text("source-location").value)
      || roots.find(root => root.location === previous);
    if (!cloud && !chosen && backend.username && text("source-location").value === automaticLocation) {
      text("source-location").value = "";
      if (text("source-name").value === automaticName) text("source-name").value = "";
    }
    if (!chosen && roots.length === 1 && (!text("source-location").value || text("source-location").value === automaticLocation)) {
      chosen = roots[0]; useRoot(chosen);
    } else if (chosen && !text("source-location").value) useRoot(chosen);
    node("approved-source-roots").hidden = !backend.enabled || kind === "device" || !roots.length;
    picker.replaceChildren(...roots.map(root => {
      const option = document.createElement("calcite-combobox-item");
      option.value = root.location; option.heading = root.label || root.location;
      option.description = root.label ? root.location : "";
      option.selected = root === chosen; return option;
    }));
    picker.value = chosen?.location || "";
    picker.disabled = busy || !roots.length;
    node("source-root-status").textContent = kind === "s3" ? "Uses Studio's configured AWS identity. No personal key or AWS sign-in is needed. You can limit the path to a subfolder."
      : !backend.username ? "Sign in to see approved storage."
      : chosen?.assetBase ? "Data URLs will be filled from this location's hosting address."
      : roots.length ? "Choose a location."
        : "No approved locations.";
    const remoteKind = kind !== "device";
    const needsHelp = !cloud && remoteKind && (!backend.enabled || !backend.username || !roots.length);
    node("source-access-step").hidden = !needsHelp;
    const destination = backend.targets.find(target => target.id === backend.targetId);
    node("source-access-message").textContent = !backend.enabled
      ? kind === "s3"
        ? "S3 access requires the deployment operator to configure the extraction worker, AWS role, region, and bucket access. Source folder settings do not configure S3."
        : "Server / NAS access needs a configured extraction worker and mounted folder. Folder access is managed from Sources after deployment setup."
      : !backend.username ? `Sign in to ${destination?.label || "Geoportal"} to see locations available to your account.`
      : kind === "server"
        ? `No server / NAS folders are shared with ${backend.username} for ${destination?.label || "this destination"}. ${studioSession().isOwner ? "Manage folder access to grant access to an approved folder." : "Ask the Studio operator for folder access."}`
        : `No ${labels[kind]} locations are shared with ${backend.username} for ${destination?.label || "this destination"}. Your deployment administrator must configure approved ${kind === "azure" ? "Azure Blob" : "S3"} locations and runtime read permissions; folder access settings cannot configure these.`;
    const nextStep = sourceNextStep(kind, !!backend.enabled, !!backend.username, !!studioSession().isOwner);
    button("source-next-step").textContent = nextStep.label;
    button("source-next-step").disabled = busy || nextStep.action === "none";
    node("source-location-settings").hidden = !cloud && backend.enabled && remoteKind && (!backend.username || !roots.length);
    button("create-source").disabled = busy || (!cloud && backend.enabled && remoteKind && (!backend.username || !roots.length));
  }
  function useRoot(root: SourceConnection["roots"][number]) {
    const name = root.label || root.location.replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || labels[sourceKind(root.kind)];
    if (!text("source-name").value || text("source-name").value === automaticName) text("source-name").value = name;
    automaticName = name;
    automaticLocation = root.location;
    text("source-location").value = root.location;
    text("source-asset-base").value = "";
    if (root.kind === "s3") showKeyFields(false, "s3");
    element("source-location-settings", "calcite-block").expanded = false;
  }
  combo("source-root").addEventListener("calciteComboboxChange", () => {
    const value = combo("source-root").value;
    const location = typeof value === "string" ? value : value[0];
    const root = selection("source-kind") === "s3"
      ? backend.s3Connections.map(connection => ({ ...connection, kind: "s3", assetBase: "" })).find(root => root.location === location)
      : backend.roots.find(root => root.location === location && root.kind === selection("source-kind"));
    if (root) {
      useRoot(root);
      showKeyFields(false);
      node("source-root-status").textContent = root.kind === "s3" ? "Uses the approved Studio service role. No access key is needed."
        : root.assetBase
        ? "Data URLs will be filled from this location's hosting address."
        : "This location needs a hosting address before data links can be created.";
    }
  });
  button("source-next-step").addEventListener("click", () => {
    if (busy) return;
    const kind = sourceKind(selection("source-kind"));
    const nextStep = sourceNextStep(kind, !!backend.enabled, !!backend.username, !!studioSession().isOwner);
    if (nextStep.action === "none") return;
    if (nextStep.action === "connections") openSidebar("connections", button("source-next-step"));
    else if (nextStep.action === "account") button("account-menu").click();
    else button("source-setup-open").click();
  });
  let sourceSessionRefresh = Promise.resolve(), sessionGeneration = 0, lastSession = "";
  document.addEventListener("studioGeoportalSessionChanged", event => {
    const { targetId, signedIn } = (event as CustomEvent<{ targetId: string; signedIn?: boolean }>).detail;
    const sessionKey = `${targetId}:${signedIn === true}`;
    if (signedIn === true && sessionKey === lastSession) return;
    lastSession = sessionKey;
    const generation = ++sessionGeneration;
    backend.targetId = targetId;
    backend.username = ""; backend.roots = []; clearSharedInventories();
    renderExtraction();
    if (!targetId || signedIn === false) return;
    sourceSessionRefresh = sourceSessionRefresh.then(async () => {
      if (targetId !== backend.targetId || generation !== sessionGeneration) return;
      try {
        if (backend.targets.some(target => target.id === targetId)) await backend.refresh();
        else await backend.initialize();
      }
      catch (error) { lastSession = ""; notify(errorText(error), true); }
      finally { applyBackendMode(); renderExtraction(); renderSources(); renderInventory(); }
    });
  });

  let currentView: "sources" | "imagery" | "stac" = "sources";
  const viewArea = () => currentView === "stac" ? "Review" : currentView === "imagery" ? "Imagery" : "Sources";
  function notify(message: string, error = false, success = false, record = true) {
    if (record) logActivity(error ? "error" : success ? "success" : "info", viewArea(), message);
    const notice = element("workspace-message", "calcite-notice");
    notice.hidden = false; notice.kind = error ? "warning" : success ? "success" : "info";
    node("workspace-message-text").textContent = message;
    notice.scrollIntoView({ block: "nearest" });
  }
  function markDirty() { dirty = true; node("save-status").textContent = "Unsaved metadata"; }
  document.addEventListener("studioDraftChanged", markDirty);
  document.addEventListener("studioDestinationChanged", markDirty);
  const loadConsent = element("account-draft-consent", "calcite-checkbox");
  loadConsent.addEventListener("calciteCheckboxChange", () => { button("account-draft-load").disabled = busy || !loadConsent.checked; });
  document.addEventListener("studioIdentityChanged", () => {
    loadConsent.checked = false; button("account-draft-load").disabled = true; node("account-draft-status").textContent = "";
  });
  async function accountDraft(load: boolean) {
    if (busy || (load && !loadConsent.checked)) return;
    const account = registrationAccount(), csrf = studioSession().csrf, status = node("account-draft-status");
    if (!account || !csrf) { status.textContent = "Sign in to Studio first."; return; }
    setBusy(true); status.textContent = load ? "Loading account workspace..." : "Saving account workspace...";
    try {
      const workspace = load ? undefined : parseWorkspace({ version: 1, sources, ...editor.snapshot() });
      const result = await studioFetch("/api/workspace/draft", { method: load ? "GET" : "PUT", cache: "no-store",
        headers: load ? {} : { "X-Studio-CSRF": csrf, "Content-Type": "application/json" },
        body: load ? undefined : JSON.stringify({ workspace }), signal: AbortSignal.timeout(60000) });
      const response = await result.json();
      if (account !== registrationAccount()) return;
      if (!result.ok) throw new Error(response.error || `Account storage returned HTTP ${result.status}.`);
      if (load) {
        const saved = parseWorkspace(response.workspace);
        for (const cache of [cloudTrees, remote, selections, productInventories, productSelections, productErrors, productLoading, failures, connectionErrors]) cache.clear();
        sources = saved.sources; selected = sources[0]?.id || "";
        clearExtractionEvidence(); repeatImagery.checked = false;
        reviewToResume = "Loaded from your account";
        editor.restore(saved); document.dispatchEvent(new Event("studioDestinationChanged"));
        renderSources(); renderInventory(); markDirty();
        status.textContent = `Loaded ${saved.drafts.length} draft(s). Reconnect sources to read imagery. Device copy unchanged.`;
      } else {
        if (response.saved !== true) throw new Error("Account storage did not confirm the save.");
        status.textContent = "Account workspace saved. Device copy unchanged.";
      }
    } catch (error) {
      if (account === registrationAccount()) status.textContent = `Account workspace not ${load ? "loaded" : "confirmed saved"}: ${errorText(error)}`;
    } finally { loadConsent.checked = false; setBusy(false); }
  }
  button("account-draft-save").addEventListener("click", () => void accountDraft(false));
  button("account-draft-load").addEventListener("click", () => void accountDraft(true));
  button("save-workspace").addEventListener("click", () => {
    if (restoreFailed) {
      notify("The existing saved workspace could not be read. It has not been overwritten. Recover it before saving a new workspace.", true);
      return;
    }
    try {
      saveWorkspace(localStorage, { version: 1, sources, ...editor.snapshot() });
      dirty = false;
      node("save-status").textContent = "Workspace saved";
      notify("Workspace saved.", false, true);
    } catch (error) { markDirty(); notify(`Workspace was not saved: ${errorText(error)}`, true); }
  });
  window.addEventListener("beforeunload", event => {
    if (dirty) { event.preventDefault(); event.returnValue = ""; }
  });
  function navigate(view: "sources" | "imagery" | "stac", focus = true) {
    currentView = view;
    if (view === "stac") reviewToResume = "";
    renderResume();
    for (const name of ["sources", "imagery", "stac"] as const) {
      node(`${name}-workspace`).hidden = view !== name;
      if (view === name) button(`workspace-${name}`).setAttribute("aria-current", "page");
      else button(`workspace-${name}`).removeAttribute("aria-current");
    }
    renderInventory();
    if (focus) {
      node(`${view}-heading`).focus({ preventScroll: true });
      node(`${view}-workspace`).scrollIntoView({ block: "start" });
    }
  }
  for (const view of ["sources", "imagery", "stac"] as const)
    button(`workspace-${view}`).addEventListener("click", () => { if (!busy) navigate(view); });
  button("stac-connect-sources").addEventListener("click", () => { if (!busy) navigate("sources"); });
  button("stac-open-imagery").addEventListener("click", () => { if (!busy) navigate("imagery"); });
  button("resume-review").addEventListener("click", () => { if (!busy) navigate("stac"); });
  button("asset-choose-source").addEventListener("click", () => {
    if (busy) return;
    navigate("sources"); combo("source-kind").value = "server"; kindChanged();
    void combo("source-kind").setFocus();
  });
  function selection(id: string): string {
    const value = combo(id).value;
    if (typeof value === "string") return value;
    if (value.length === 1) return value[0];
    throw new Error("Choose exactly one source.");
  }
  function kindChanged() {
    try {
      const kind = sourceKind(selection("source-kind"));
      const stac = kind === "stac";
      const cloud = isCloud(kind);
      document.dispatchEvent(new Event("studioSourceTypeChanged"));
      node("source-name-field").hidden = stac;
      node("remote-source-controls").hidden = stac;
      node("stac-catalog-panel").hidden = !stac;
      button("create-source").hidden = stac;
      node("source-asset-settings").hidden = stac || cloud || (backend.enabled && kind !== "device");
      if (!stac) {
        element("source-location-settings", "calcite-block").heading = kind === "server" ? "Folder path (advanced)" : "Storage URL (advanced)";
        if (!backend.enabled || cloud) element("source-location-settings", "calcite-block").expanded = true;
        if (cloud) element("source-location-settings", "calcite-block").heading = kind === "azure" ? "Blob container or folder URL" : "S3 bucket or folder path";
        text("source-location").placeholder = kind === "azure" ? "https://account.blob.core.windows.net/container/folder"
          : kind === "s3" ? "s3://bucket/prefix" : "/mnt/imagery or \\\\server\\share";
        showKeyFields(false, kind);
        node("remote-source-warning").textContent = cloud ? "Paste the path only, without keys or signed URLs. S3 service connections use their configured role; other private storage needs an access key."
          : backend.enabled ? "Approved storage only. No keys, passwords or signed URLs."
          : "Backend setup required. Ask the deployment administrator to configure storage access; this form cannot connect until then.";
        button("create-source").textContent = cloud ? "Connect" : "Connect and load imagery";
      }
      renderExtraction();
    } catch (error) { notify(errorText(error), true); }
  }
  combo("source-kind").addEventListener("calciteComboboxChange", kindChanged);
  function sourceStatus(source: Source | undefined) {
    if (!source) return "Choose a source first.";
    if (source.kind === "device") return sourceTypeGuidance("device", backend.enabled);
    if (source.kind === "stac") {
      const count = draftsFrom(source).length;
      return `${count} item(s) in review from this catalog. Assets stay on the original host.`;
    }
    if (isPlan(source)) return `${labels[source.kind]} is not connected. Backend setup is required; this saved plan has not granted folder access.`;
    if (usesWorker(source)) return !sourceAccount(source) ? "Sign in and refresh this source."
      : connectionErrors.get(source.id)
      || (remote.has(source.id) ? "Inventory listed. File reads happen during extraction."
        : "Sign in and refresh this source to verify access.");
    if (isCloud(source.kind)) return connectionErrors.get(source.id) || "Refresh this source to verify Studio's storage access.";
    return "Refresh this source to verify Studio's storage access.";
  }
  function renderSources() {
    button("source-registry-refresh").disabled = busy;
    node("sources-empty").hidden = sources.length > 0;
    const library = node("source-library");
    library.replaceChildren();
    for (const source of sources) {
      const card = document.createElement("calcite-card");
      const title = document.createElement("strong"); title.slot = "heading"; title.textContent = source.name;
      const description = document.createElement("p"); description.slot = "description";
      description.textContent = source.kind === "stac"
        ? `${labels.stac} · ${draftsFrom(source).length} item(s) in review · ${source.registeredAccount ? "Account" : "Browser"}`
        : `${labels[source.kind]} · ${source.inventory.length} files · ${source.registeredAccount ? "Account" : "Browser"}`;
      const details = document.createElement("calcite-block"); details.heading = "Location"; details.expandable = true;
      const location = document.createElement("p"); location.textContent = source.location; details.append(location);
      const state = document.createElement("p"); state.textContent = sourceStatus(source);
      const use = document.createElement("calcite-button");
      use.slot = "footer-end"; use.appearance = "outline"; use.textContent = isPlan(source) ? "View plan" : "Use source"; use.disabled = busy;
      use.addEventListener("click", () => {
        selected = source.id; renderSelectors(); navigate("imagery");
        if (extractionMode === "products" && !productInventories.has(source.id)) void loadProductInventory(source);
      });
      const remove = document.createElement("calcite-button");
      remove.slot = "footer-start"; remove.appearance = "transparent"; remove.kind = "danger";
      remove.iconStart = "trash"; remove.textContent = "Delete source"; remove.disabled = busy;
      remove.addEventListener("click", () => {
        if (busy) return;
        deletingSource = source.id; deleteTrigger = remove;
        const count = editor.snapshot().drafts.filter(draft => draft.origin?.sourceId === source.id).length;
        node("delete-source-summary").textContent = `Delete "${source.name}" (${labels[source.kind]}) and its ${count} linked STAC drafts from this workspace?`;
        deleteDialog.open = true;
      });
      card.append(title, description, state, details, remove, use); library.append(card);
    }
    renderSelectors();
  }
  function renderSelectors() {
    const picker = combo("imagery-source");
    picker.replaceChildren(...sources.map(source => {
      const item = document.createElement("calcite-combobox-item");
      item.value = source.id; item.heading = source.name; item.description = labels[source.kind]; item.selected = source.id === selected;
      return item;
    }));
    picker.disabled = !sources.length || busy; picker.value = selected;
  }
  combo("imagery-source").addEventListener("calciteComboboxChange", () => {
    try {
      const value = selection("imagery-source");
      if (!sources.some(source => source.id === value)) throw new Error("This source is no longer available.");
      selected = value; renderInventory();
      const source = active();
      if (extractionMode === "products" && source && !productInventories.has(source.id)) void loadProductInventory(source);
    } catch (error) { notify(errorText(error), true); }
  });
  function fileReady(source: Source, record: InventoryFile) {
    if (usesWorker(source) && source.kind !== "device") return !!sourceAccount(source) && remote.has(source.id) && !!record.etag;
    return false;
  }
  function unavailableReason(source: Source, record: InventoryFile, drafts = inventoryDrafts()) {
    if (source.kind === "device") return "Device source retired; saved drafts remain editable";
    if (isGeneratedThumbnail(record.path)) return "Generated thumbnail: preview asset, not a collection item";
    if (!record.size) return "Empty file";
    if (record.size > (usesWorker(source) ? backend.maxBytes : 4 * 1024 ** 3)) return "Above the configured extraction size limit";
    const state = inventoryState(source.id, record, drafts);
    if (state === "in-draft") return "Already in draft";
    if (state === "changed") return "Changed since review";
    if (!fileReady(source, record)) return "Refresh this source to verify storage access";
    return "";
  }
  function eligible(source: Source) {
    const drafts = inventoryDrafts();
    return source.inventory.filter(record => !unavailableReason(source, record, drafts));
  }
  function checks(source: Source): Set<string> {
    const candidates = eligible(source);
    let result = selections.get(source.id);
    if (!result) {
      result = new Set(isCloud(source.kind) ? [] : candidates.map(record => record.path));
      selections.set(source.id, result);
    }
    const paths = new Set(candidates.map(record => record.path));
    for (const path of result) if (!paths.has(path)) result.delete(path);
    return result;
  }
  function cloudFolderTree(folder: string): HTMLCalciteTreeElement | undefined {
    const root = element("inventory-list", "calcite-tree");
    if (!folder) return root;
    const item = [...root.querySelectorAll("calcite-tree-item")].find(item =>
      item.dataset.kind === "folder" && item.dataset.path === folder);
    return item?.querySelector<HTMLCalciteTreeElement>(":scope > calcite-tree") || undefined;
  }
  function updateFolderCheckbox(source: Source, path: string, checkbox: HTMLCalciteCheckboxElement,
    candidates = eligible(source), chosen = checks(source)) {
    const branches = cloudTrees.get(source.id);
    const complete = (folder: string): boolean => {
      const branch = branches?.get(folder);
      return !!branch?.loaded && !branch.next && !branch.error && !branch.loading
        && branch.folders.every(complete);
    };
    const files = candidates.filter(file => file.path.startsWith(path + "/"));
    checkbox.checked = complete(path) && !!files.length && files.every(file => chosen.has(file.path));
    checkbox.indeterminate = !checkbox.checked && files.some(file => chosen.has(file.path));
    checkbox.disabled = busy;
  }
  function renderCloudBranch(source: Source, folder: string, tree: HTMLCalciteTreeElement) {
    const branches = cloudTrees.get(source.id), branch = branches?.get(folder);
    if (!branches || !branch) return;
    tree.replaceChildren();
    tree.selectionMode = "multiple"; tree.scale = "l";
    tree.setAttribute("aria-busy", String(branch.loading));
    const selectedFiles = checks(source);
    const drafts = inventoryDrafts();
    const rows = [
      ...branch.folders.map(path => ({ path, kind: "folder" as const })),
      ...source.inventory.filter(file => file.path.split("/").slice(0, -1).join("/") === folder)
        .map(file => ({ path: file.path, kind: "file" as const, file })),
      ...branch.otherFiles.map(path => ({ path, kind: "unsupported" as const }))
    ].sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || a.path.localeCompare(b.path));
    for (const row of rows) {
      const item = document.createElement("calcite-tree-item");
      item.dataset.path = row.path; item.dataset.kind = row.kind;
      item.label = row.path; item.iconStart = row.kind === "folder" ? "folder" : "file";
      const name = document.createElement("span");
      name.textContent = row.path.split("/").at(-1)!; item.append(name);
      if (row.kind === "folder") {
        let child = branches.get(row.path);
        if (!child) { child = cloudBranch(); branches.set(row.path, child); }
        const state = child;
        const children = document.createElement("calcite-tree");
        children.slot = "children"; children.selectionMode = "multiple"; children.scale = "l";
        item.expanded = state.expanded; item.disabled = busy;
        const checkbox = document.createElement("calcite-checkbox");
        checkbox.slot = "actions-end"; checkbox.scale = "l";
        checkbox.label = `Select folder ${row.path} and all subfolders`;
        updateFolderCheckbox(source, row.path, checkbox, source.inventory.filter(file => !unavailableReason(source, file, drafts)), selectedFiles);
        checkbox.addEventListener("click", event => event.stopPropagation());
        checkbox.addEventListener("calciteCheckboxChange", () => {
          if (!busy) void selectCloudFolder(source, row.path, checkbox.checked);
        });
        item.append(checkbox);
        item.append(children);
        if (state.expanded) renderCloudBranch(source, row.path, children);
        item.addEventListener("calciteTreeItemExpand", event => {
          if (event.target !== item || !item.isConnected || busy) return;
          state.expanded = true;
          if (state.loaded || state.loading || state.error) renderCloudBranch(source, row.path, children);
          else void loadCloudFolder(source, row.path);
        });
        item.addEventListener("calciteTreeItemCollapse", event => {
          if (event.target === item && item.isConnected) state.expanded = false;
        });
      } else {
        const caption = document.createElement("span");
        const reason = row.kind === "file" ? unavailableReason(source, row.file, drafts) : "Unsupported format";
        item.disabled = busy || !!reason;
        item.selected = row.kind === "file" && selectedFiles.has(row.path);
        caption.textContent = row.kind === "file"
          ? `${row.file.size.toLocaleString()} bytes · ${reason || failures.get(`${source.id}/${row.path}`) || "Ready"}`
          : reason;
        const content = document.createElement("span"); content.className = "inventory-entry";
        content.append(name, caption); item.replaceChildren(content);
      }
      tree.append(item);
    }
    if (branch.loading || branch.error || branch.next || !rows.length) {
      const status = document.createElement("calcite-tree-item");
      status.dataset.kind = "status";
      const text = document.createElement("span");
      text.setAttribute("role", branch.error ? "alert" : "status");
      text.textContent = branch.loading ? "Loading folder…" : branch.error || (branch.next ? "More entries in this folder" : "This folder is empty.");
      status.append(text);
      if (!branch.loading && (branch.error || branch.next)) {
        const more = document.createElement("calcite-button");
        more.slot = "actions-end"; more.appearance = "transparent";
        more.textContent = branch.error ? "Retry" : "Load more";
        more.label = `${branch.error ? "Retry" : "Load more in"} ${folder || "source root"}`;
        more.disabled = busy || !sourceAccount(source);
        more.addEventListener("click", () => { void loadCloudFolder(source, folder); });
        status.append(more);
      } else status.disabled = true;
      tree.append(status);
    }
  }
  async function loadCloudFolder(source: Source, folder: string, selecting = false) {
    const branches = cloudTrees.get(source.id), branch = branches?.get(folder);
    if (selecting && branch?.loading) throw new Error("This folder is still loading. Try selecting it after loading finishes.");
    if (busy && !selecting || !branches || !branch || branch.loading || branch.loaded && !branch.next) return;
    const username = sourceAccount(source), cursor = branch.next || undefined;
    branch.loading = true; branch.error = "";
    const currentTree = source.id === selected ? cloudFolderTree(folder) : undefined;
    const hadFocus = currentTree?.contains(document.activeElement);
    if (currentTree && !selecting) renderCloudBranch(source, folder, currentTree);
    try {
      const listing = await backend.list(source, undefined, cursor, folder);
      if (cloudTrees.get(source.id) !== branches || sourceAccount(source) !== username) return;
      if (!listing.hierarchy || listing.location !== source.location || listing.assetBase !== source.assetBase)
        throw new Error("The storage connection changed. Refresh this source.");
      if (listing.nextCursor && (listing.nextCursor === cursor || branch.seen.has(listing.nextCursor)))
        throw new Error("Storage pagination did not advance. Refresh this source.");
      const files = new Map(source.inventory.map(file => [file.path, file]));
      for (const file of listing.files) files.set(file.path, file);
      const folders = [...new Set([...branch.folders, ...listing.folders])];
      const otherFiles = [...new Set([...branch.otherFiles, ...listing.otherFiles])];
      const loaded = [...branches.values()].reduce((count, entry) => count + entry.folders.length + entry.otherFiles.length, 0)
        - branch.folders.length - branch.otherFiles.length + folders.length + otherFiles.length + files.size;
      if (loaded > MAX_CLOUD_INVENTORY)
        throw new Error("The loaded tree reached its browser memory limit. Save your drafts and refresh the source to release loaded folders.");
      const inventory = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
      validateSource({ ...source, inventory });
      source.inventory = inventory;
      branch.folders = folders; branch.otherFiles = otherFiles;
      branch.loaded = true; branch.next = listing.nextCursor;
      if (listing.nextCursor) branch.seen.add(listing.nextCursor);
      markDirty();
    } catch (error) {
      if (cloudTrees.get(source.id) === branches && sourceAccount(source) === username) branch.error = errorText(error);
    } finally {
      branch.loading = false;
      if (!selecting && source.id === selected && cloudTrees.get(source.id) === branches && sourceAccount(source) === username) {
        const tree = cloudFolderTree(folder);
        if (tree) renderCloudBranch(source, folder, tree);
        renderSources();
        renderSelection();
        // New Calcite items need a render before their keyboard-focus attributes exist.
        if (hadFocus) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (hadFocus && tree?.isConnected && document.activeElement === document.body && !busy
          && source.id === selected && cloudTrees.get(source.id) === branches && sourceAccount(source) === username) {
          const parent = tree?.parentElement;
          if (parent?.localName === "calcite-tree-item") parent.focus();
          else if (tree) {
            const more = tree.querySelector<HTMLCalciteButtonElement>(':scope > calcite-tree-item[data-kind="status"] > calcite-button');
            if (more) void more.setFocus();
            else [...tree.querySelectorAll<HTMLCalciteTreeItemElement>(":scope > calcite-tree-item:not([disabled])")].at(-1)?.focus();
          }
        }
      }
    }
    if (selecting && branch.error) throw new Error(branch.error);
  }
  async function selectCloudFolder(source: Source, folder: string, select: boolean) {
    const chosen = new Set(checks(source));
    if (!select) {
      for (const path of chosen) if (path.startsWith(folder + "/")) chosen.delete(path);
      selections.set(source.id, chosen);
      renderInventory();
      return;
    }
    const branches = cloudTrees.get(source.id), account = registrationAccount();
    if (!branches) return;
    const operation = { cancelled: false };
    folderSelection = operation;
    button("cancel-folder-selection").hidden = false;
    setBusy(true);
    node("workspace-message").hidden = true;
    node("imagery-selection-status").textContent = "Loading folders…";
    const deadline = Date.now() + 5 * 60 * 1000;
    const current = () => {
      if (operation.cancelled) throw new Error("Folder selection cancelled. Your previous selection is unchanged.");
      if (Date.now() > deadline) throw new Error("Folder selection reached its five-minute limit. Loaded folders were retained; select again to continue.");
      if (registrationAccount() !== account || cloudTrees.get(source.id) !== branches)
        throw new Error("Source or account changed. Folder selection was not applied.");
    };
    try {
      const queue = [folder];
      for (let index = 0; index < queue.length; index++) {
        const path = queue[index];
        if (!branches.has(path)) branches.set(path, cloudBranch());
        const branch = branches.get(path)!;
        do {
          current();
          await loadCloudFolder(source, path, true);
          current();
        } while (branch.next);
        queue.push(...branch.folders);
      }
      const files = eligible(source).filter(file => !folder || file.path.startsWith(folder + "/"));
      for (const file of files) chosen.add(file.path);
      selections.set(source.id, chosen);
    } catch (error) { notify(errorText(error), true); }
    finally {
      folderSelection = undefined;
      button("cancel-folder-selection").hidden = true;
      setBusy(false);
      if (source.id === selected && registrationAccount() === account && cloudTrees.get(source.id) === branches) {
        renderInventory();
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const item = [...node("inventory-list").querySelectorAll<HTMLCalciteTreeItemElement>('calcite-tree-item[data-kind="folder"]')]
          .find(item => item.dataset.path === folder);
        if (folder) void item?.querySelector<HTMLCalciteCheckboxElement>(":scope > calcite-checkbox")?.setFocus();
        else void button("select-all-imagery").setFocus();
      }
    }
  }
  button("cancel-folder-selection").addEventListener("click", () => {
    if (folderSelection) {
      folderSelection.cancelled = true;
      node("imagery-selection-status").textContent = "Cancelling…";
    }
  });
  async function loadProductInventory(source: Source) {
    if (source.kind === "stac" || busy || productLoading.has(source.id) || productInventories.has(source.id)) return;
    if (!backend.enabled || isPlan(source) || !sourceAccount(source)) {
      productErrors.set(source.id, "Sign in and refresh this source before discovering datasets.");
      renderInventory(); return;
    }
    const account = sourceAccount(source);
    productLoading.add(source.id); productErrors.delete(source.id);
    setBusy(true);
    try {
      const inventory = await backend.listProducts(source);
      if (source.id !== selected || sourceAccount(source) !== account)
        throw new Error("Source or account changed. Refresh dataset discovery.");
      if (source.assetBase && source.assetBase !== inventory.assetBase)
        throw new Error("The source hosting address changed. Refresh the source before extracting datasets.");
      source.assetBase = inventory.assetBase;
      productInventories.set(source.id, inventory);
      productSelections.set(source.id, new Set());
    } catch (error) {
      productErrors.set(source.id, errorText(error));
    } finally {
      productLoading.delete(source.id);
      setBusy(false);
    }
  }
  combo("extraction-mode").addEventListener("calciteComboboxChange", () => {
    if (busy) return;
    try {
      const value = selection("extraction-mode");
      if (value !== "files" && value !== "products") throw new Error("Choose Files or Datasets and layers.");
      extractionMode = value;
      renderInventory();
      const source = active();
      if (extractionMode === "products" && source && !productInventories.has(source.id))
        void loadProductInventory(source);
    } catch (error) { notify(errorText(error), true); }
  });
  function renderInventory() {
    const source = active();
    const stac = source?.kind === "stac";
    const allowRepeat = !!source && !stac && source.kind !== "device" && draftsFrom(source).length > 0;
    node("repeat-imagery-option").hidden = !allowRepeat;
    if (!allowRepeat) repeatImagery.checked = false;
    repeatImagery.disabled = busy;
    node("imagery-files").hidden = stac; node("imagery-stac").hidden = !stac;
    button("stac-open-review").hidden = !stac || !draftsFrom(source).length;
    if (stac) node("imagery-stac-location").textContent = `Catalog: ${source.location}`;
    node("extraction-progress").hidden = !source || extractionEvidence?.source !== source.id || extractionEvidence.owner !== registrationAccount();
    const productMode = extractionMode === "products";
    combo("extraction-mode").disabled = busy || !source || isPlan(source) || source.kind === "device";
    node("extraction-mode-control").hidden = !source || isPlan(source) || source.kind === "device";
    node("filename-timezone-option").hidden = !source || !usesWorker(source) || productMode;
    const filenameUtc = element("filename-utc", "calcite-checkbox");
    filenameUtc.checked = source?.filenameTimezone === "UTC";
    filenameUtc.disabled = busy;
    const hasInventory = editor.snapshot().drafts.length > 0 || sources.some(item => !isPlan(item) && item.inventory.length > 0);
    node("stac-empty").hidden = hasInventory; node("stac-from-source").hidden = !hasInventory;
    node("imagery-source-status").textContent = sourceStatus(source);
    button("refresh-blob").hidden = !source || source.kind === "device" || stac || isPlan(source);
    button("keep-updated").hidden = !backend.enabled || !source || isPlan(source) || !isCloud(source.kind);
    button("refresh-blob").textContent = backend.enabled ? "Refresh source" : "Refresh Blob source";
    const cloudTree = source ? cloudTrees.get(source.id) : undefined;
    const productInventory = source ? productInventories.get(source.id) : undefined;
    button("select-all-imagery").textContent = productMode
      ? "Select all datasets"
      : cloudTree ? "Select all (including subfolders)" : "Select all";
    const emptyState = node("imagery-empty-state");
    emptyState.hidden = stac || (productMode
      ? !!productInventory?.packages.length
      : !!source?.inventory.length || !!cloudTree);
    node("imagery-empty-message").textContent = !source
      ? "Choose a source."
      : productMode
        ? productLoading.has(source.id) ? "Scanning for datasets…"
          : productErrors.get(source.id) || (!productInventory ? "Choose Datasets and layers to scan this source." : "No supported datasets found.")
      : source.kind === "device" ? "Device source retired. Saved drafts remain editable in Review & publish."
      : "No files. Refresh the source to update.";
    const inventory = node("inventory-list") as HTMLCalciteTreeElement;
    inventory.replaceChildren();
    const notes = node("product-scan-notes") as HTMLCalciteBlockElement;
    notes.hidden = true; notes.replaceChildren();
    if (source && productMode && productInventory) {
      inventory.selectionMode = "multiple";
      const chosen = productSelections.get(source.id) || new Set<string>();
      const drafts = inventoryDrafts();
      for (const key of chosen) if (drafts.some(draft => draft.origin?.sourceId === source.id
        && draft.origin.productKey === key)) chosen.delete(key);
      productSelections.set(source.id, chosen);
      for (const group of productInventory.packages) {
        const item = document.createElement("calcite-tree-item");
        const total = group.files.reduce((sum, file) => sum + file.size, 0);
        const tooLarge = total > backend.maxBytes;
        const alreadyAdded = drafts.some(draft => draft.origin?.sourceId === source.id
          && draft.origin.productKey === group.key);
        item.dataset.kind = "package"; item.dataset.key = group.key;
        item.label = group.key; item.iconStart = "file";
        item.selected = chosen.has(group.key); item.disabled = busy || tooLarge || alreadyAdded;
        const caption = document.createElement("span");
        caption.textContent = alreadyAdded ? "Already in drafts"
          : failures.get(`${source.id}/${group.key}`)
            || `${group.files.length} files · ${total.toLocaleString()} bytes${tooLarge ? " · Above package limit" : ""}`;
        const name = document.createElement("span"); name.textContent = group.key;
        item.append(name, caption); inventory.append(item);
      }
      notes.hidden = !productInventory.diagnostics.length;
      for (const message of productInventory.diagnostics) {
        const detail = document.createElement("p"); detail.textContent = message; notes.append(detail);
      }
    } else if (source && !productMode && cloudTree) {
      inventory.selectionMode = "multiple";
      renderCloudBranch(source, "", inventory);
    } else if (source && !productMode) {
      const chosen = checks(source);
      type Entry = { name: string; path: string; folder: boolean; record?: InventoryFile; children: Entry[] };
      const root: Entry = { name: "", path: "", folder: true, children: [] };
      const folders = new Map<string, Entry>([["", root]]);
      for (const record of source.inventory) {
        const parts = record.path.split("/");
        let parent = root, path = "";
        for (const name of parts.slice(0, -1)) {
          path = path ? `${path}/${name}` : name;
          let folder = folders.get(path);
          if (!folder) {
            folder = { name, path, folder: true, children: [] };
            folders.set(path, folder); parent.children.push(folder);
          }
          parent = folder;
        }
        parent.children.push({ name: parts.at(-1)!, path: record.path, folder: false, record, children: [] });
      }
      const makeTree = (entries: Entry[], tree: HTMLCalciteTreeElement): void => {
        for (const entry of entries.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name))) {
          const item = document.createElement("calcite-tree-item");
          item.dataset.path = entry.path;
          item.dataset.kind = entry.folder ? "folder" : "file";
          item.label = entry.path;
          item.iconStart = entry.folder ? "folder" : "file";
          const name = document.createElement("span");
          name.textContent = entry.name;
          item.append(name);
          if (entry.folder) {
            const descendants = source.inventory.filter(file => file.path.startsWith(`${entry.path}/`));
            const ready = descendants.filter(file => !unavailableReason(source, file));
            item.disabled = busy || !ready.length;
            item.selected = !!ready.length && ready.every(file => chosen.has(file.path));
            item.expanded = !entry.path;
            const childTree = document.createElement("calcite-tree") as HTMLCalciteTreeElement;
            childTree.selectionMode = "ancestors";
            childTree.scale = "l";
            makeTree(entry.children, childTree);
            childTree.slot = "children";
            item.append(childTree);
          } else {
            const record = entry.record!;
            const reason = unavailableReason(source, record);
            item.disabled = busy || !!reason;
            // Calcite's ancestor propagation queries the attribute before child hydration.
            item.toggleAttribute("disabled", item.disabled);
            item.selected = chosen.has(record.path);
            const caption = document.createElement("span");
            const extra = record.previews?.length ? ` · ${record.previews.length} preview${record.previews.length > 1 ? "s" : ""}` : "";
            caption.textContent = `${record.size.toLocaleString()} bytes${extra} · ${reason || failures.get(`${source.id}/${record.path}`) || "Ready"}`;
            item.append(caption);
          }
          tree.append(item);
        }
      };
      inventory.selectionMode = "ancestors";
      inventory.scale = "l";
      makeTree(root.children, inventory);
    }
    renderSelection();
  }
  node("inventory-list").addEventListener("calciteTreeSelect", () => {
    const source = active();
    if (!source || busy) return;
    if (extractionMode === "products") {
      const chosen = new Set(productSelections.get(source.id) || []);
      for (const item of node("inventory-list").querySelectorAll<HTMLCalciteTreeItemElement>('calcite-tree-item[data-kind="package"]')) {
        const key = item.dataset.key!;
        if (item.selected && !item.disabled) chosen.add(key);
        else chosen.delete(key);
      }
      productSelections.set(source.id, chosen);
      renderSelection();
      return;
    }
    const cloud = cloudTrees.has(source.id);
    const chosen = cloud ? new Set(checks(source)) : new Set<string>();
    const tree = node("inventory-list") as HTMLCalciteTreeElement;
    for (const item of tree.querySelectorAll("calcite-tree-item") as NodeListOf<HTMLCalciteTreeItemElement>) {
      const path = item.dataset.path || "";
      if (cloud) {
        if (item.dataset.kind === "file") {
          if (item.selected && !item.disabled) chosen.add(path);
          else chosen.delete(path);
        } else item.selected = false;
        continue;
      }
      if (item.dataset.kind === "file" && item.selected && !item.disabled) chosen.add(path);
    }
    selections.set(source.id, chosen);
    renderSelection();
  });
  button("imagery-connect-sources").addEventListener("click", () => { if (!busy) navigate("sources"); });
  element("filename-utc", "calcite-checkbox").addEventListener("calciteCheckboxChange", () => {
    const source = active();
    if (!source || busy) return;
    if (element("filename-utc", "calcite-checkbox").checked) source.filenameTimezone = "UTC";
    else delete source.filenameTimezone;
    markDirty();
  });
  function renderSelection() {
    const source = active();
    const count = source ? extractionMode === "products"
      ? productSelections.get(source.id)?.size || 0 : checks(source).size : 0;
    const capacity = MAX_COLLECTION_ITEMS;
    const over = extractionMode === "files" && count > capacity;
    node("imagery-selection-status").textContent = extractionMode === "products"
      ? `${count} datasets selected.`
      : over
      ? `${count} selected. Remove ${count - capacity} selection${count - capacity === 1 ? "" : "s"} to stay within the ${MAX_COLLECTION_ITEMS}-item collection limit.`
      : `${count} selected.`;
    button("inventory-to-stac").disabled = busy || !count || extractionMode === "files" && count > capacity;
    button("inventory-to-stac").textContent = extractionMode === "products" ? "Extract selected datasets" : "Extract metadata";
    const root = source && cloudTrees.get(source.id)?.get("");
    button("select-all-imagery").disabled = busy || !source || (extractionMode === "products"
      ? !productInventories.get(source.id)?.packages.length : !eligible(source).length && !root?.folders.length && !root?.next);
    button("clear-imagery").disabled = busy || !count;
    if (source && extractionMode === "files" && cloudTrees.has(source.id)) {
      const candidates = eligible(source), chosen = checks(source);
      for (const item of node("inventory-list").querySelectorAll<HTMLCalciteTreeItemElement>('calcite-tree-item[data-kind="folder"]')) {
        const checkbox = item.querySelector<HTMLCalciteCheckboxElement>(":scope > calcite-checkbox");
        if (checkbox) updateFolderCheckbox(source, item.dataset.path!, checkbox, candidates, chosen);
      }
    }
  }
  for (const [id, all] of [["select-all-imagery", true], ["clear-imagery", false]] as const)
    button(id).addEventListener("click", () => {
      const source = active();
      if (busy || !source) return;
      if (extractionMode === "products") {
        const packages = productInventories.get(source.id)?.packages || [];
        productSelections.set(source.id, new Set(all ? packages
          .filter(group => group.files.reduce((sum, file) => sum + file.size, 0) <= backend.maxBytes)
          .filter(group => !inventoryDrafts().some(draft => draft.origin?.sourceId === source.id
            && draft.origin.productKey === group.key))
          .map(group => group.key) : []));
        renderInventory();
        return;
      }
      if (all && cloudTrees.has(source.id)) {
        void selectCloudFolder(source, "", true);
        return;
      }
      selections.set(source.id, new Set(all ? eligible(source).map(record => record.path) : []));
      renderInventory();
    });
  repeatImagery.addEventListener("calciteCheckboxChange", () => renderInventory());
  document.addEventListener("studioDraftChanged", () => { renderResume(); renderInventory(); });
  function setBusy(value: boolean, notifyEditor = true) {
    if (!value && extraction) return;
    busy = value;
    if (notifyEditor) document.dispatchEvent(new CustomEvent("studioWorkflowBusy", { detail: value }));
    loadConsent.disabled = value;
    button("account-draft-load").disabled = value || !loadConsent.checked;
    for (const id of ["create-source", "refresh-blob", "save-workspace", "account-draft-save",
      "workspace-sources", "workspace-imagery", "workspace-stac", "stac-connect-sources", "stac-open-imagery", "delete-source-confirm", "stac-source-discover",
      "stac-read-again", "stac-open-review"])
      button(id).disabled = value;
    for (const id of ["source-name", "source-location", "source-asset-base", "source-s3-key-id", "stac-source-url", "stac-source-name"]) text(id).disabled = value;
    for (const id of ["source-azure-key", "source-s3-secret"]) keyInput(id).disabled = value;
    button("source-key-toggle").disabled = value;
    combo("source-kind").disabled = value;
    renderExtraction();
    node("source-library").querySelectorAll("calcite-button").forEach(control => { control.disabled = value; });
    renderSelectors(); renderInventory();
  }
  document.addEventListener("studioEditorBusy", event => {
    if (event instanceof CustomEvent && typeof event.detail === "boolean") setBusy(event.detail, false);
  });
  async function loadBlob(source: Source, key?: StorageKey) {
    if (usesWorker(source)) {
      const listing = await backend.list(source, key);
      const updated = { ...source, location: listing.location, inventory: listing.files, assetBase: listing.assetBase };
      if (source.kind === "server" && !updated.assetBase)
        throw new Error("This folder has no hosted imagery address. Ask the deployment administrator to configure its asset mapping.");
      validateSource(updated);
      Object.assign(source, updated);
      if (listing.hierarchy) cloudTrees.set(source.id, new Map([["", {
        ...cloudBranch(), loaded: true, expanded: true, folders: listing.folders, otherFiles: listing.otherFiles,
        next: listing.nextCursor, seen: new Set(listing.nextCursor ? [listing.nextCursor] : [])
      }]]));
      else cloudTrees.delete(source.id);
      connectionErrors.delete(source.id); remote.set(source.id, true); selections.delete(source.id);
      productInventories.delete(source.id); productSelections.delete(source.id); productErrors.delete(source.id);
      return;
    }
    throw new Error("Studio's storage connection is not configured. Scoped runtime read access and the extraction worker must be configured once.");
  }
  button("refresh-blob").addEventListener("click", async () => {
    const source = active();
    if (busy || !source || source.kind === "device" || source.kind === "stac" || isPlan(source)) return;
    setBusy(true);
    try { await loadBlob(source); markDirty(); }
    catch (error) {
      const message = error instanceof StorageKeyRequired
        ? "This storage needs a current access key. Choose Add source, select the same type, paste the same path and add the key; it replaces the saved one."
        : errorText(error);
      remote.delete(source.id); connectionErrors.set(source.id, message); notify(message, true);
    }
    finally {
      setBusy(false); renderSources();
      if (extractionMode === "products" && !productInventories.has(source.id)) void loadProductInventory(source);
    }
  });
  button("create-source").addEventListener("click", async () => {
    if (busy) return;
    let addedSource: Source | undefined;
    setBusy(true);
    try {
      if (sources.length >= 20) throw new Error("This workspace supports up to 20 sources.");
      const kind = sourceKind(selection("source-kind"));
      if (kind === "device") throw new Error("Device sources are retired. Choose Server folder, Azure Blob or S3.");
      const location = text("source-location").value.trim();
      const source: Source = {
        id: crypto.randomUUID(), name: text("source-name").value.trim()
          || (location.replace(/\/+$/, "").split(/[\\/]/).at(-1) || labels[kind]).slice(0, 100), kind,
        location, assetBase: backend.enabled ? "" : text("source-asset-base").value.trim(), inventory: []
      };
      validateSource(source);
      if (!backend.enabled)
        throw new Error("Studio's storage connection is not configured. Scoped runtime read access and the extraction worker must be configured once. No connection or plan was saved.");
      if (sources.some(item => item.name.toLowerCase() === source.name.toLowerCase())) throw new Error("A source with that name already exists. Use a distinct name.");
      if (kind === "azure") source.location = parseBlobLocation(source.location).location;
      if (isCloud(kind)) notify("Connecting to storage…");
      await loadBlob(source, isCloud(kind) ? enteredKey(kind) : undefined);
      const saved = await registeredSources("upsert", source);
      const registration = saved.find(entry => entry.kind === source.kind && entry.location === source.location);
      if (!registration) throw new Error("The registered source could not be verified.");
      source.registeredAccount = registration.registeredAccount; source.registeredId = registration.id;
      sources.push(source); selected = source.id;
      addedSource = source;
      logActivity("success", "Sources", `Connected ${labels[kind]} source "${source.name}".`);
      for (const id of ["source-name", "source-location", "source-asset-base"]) text(id).value = "";
      showKeyFields(false, kind);
      persistSourceRegistrations();
      renderSources(); navigate("imagery");
      node("workspace-message").hidden = true;
    } catch (error) {
      notify(errorText(error), true);
      if (error instanceof StorageKeyRequired) {
        const kind = sourceKind(selection("source-kind"));
        if (node("source-key-fields").hidden) showKeyFields(true, kind);
        setBusy(false); focusKeyFields(kind);
      }
    }
    finally {
      setBusy(false);
      if (addedSource && extractionMode === "products") void loadProductInventory(addedSource);
    }
  });
  function stacDrafts(source: Source, items: Record<string, unknown>[]) {
    const drafts = importItems({ type: "FeatureCollection", features: items }, "stac-catalog");
    for (const draft of drafts) {
      draft.origin = { sourceId: source.id, path: draft.key, size: 0, modified: Date.now() };
      draft.facts.push(`Source: ${source.name}`, `Catalog: ${source.location}`);
      draft.warnings.push("Assets remain hosted by the original catalog. Studio has not downloaded or re-hosted asset bytes.");
    }
    return drafts;
  }
  function stacCapacity(found: number) {
    if (found > MAX_COLLECTION_ITEMS)
      throw new Error(`Found ${found} items, but only ${MAX_COLLECTION_ITEMS} can be imported at once. Narrow the catalog or collection URL and try again.`);
  }
  const stacTruncation = (crawl: StaticStacCrawl) =>
    crawl.truncated ? ` ${crawl.truncationReason || "The crawl stopped early due to its size limits."}` : "";
  const stacReport = (lead: string, crawl: StaticStacCrawl) =>
    `${lead} from ${crawl.documentsFetched} catalog document(s).${stacTruncation(crawl)} Assets stay hosted by the original catalog; nothing was copied.`;
  const hostName = (url: string) => { try { return new URL(url).hostname; } catch { return labels.stac; } };
  // A catalog is read as server-side work. A small one is back within the wait; a large one carries on in the background,
  // reports to the Log, and is reviewed from there once it finishes.
  async function readCatalog(url: string, name: string): Promise<StaticStacCrawl | null> {
    if (backgroundJobs().some(job => job.kind === "harvest" && job.state === "running" && job.meta.url === url))
      throw new Error("That catalog is already being read in the background. Progress is in the Log.");
    const read = await readStaticStacCatalog(url, { name,
      onProgress: job => notify(`Reading the catalog… ${progressText(job.progress)}`.trimEnd(), false, false, false) });
    if ("crawl" in read) return read.crawl;
    notify("Still reading in the background. Follow progress in the Log; you can close Studio and come back.");
    return null;
  }
  button("stac-source-discover").addEventListener("click", async () => {
    if (busy) return;
    const version = identityVersion;
    setBusy(true);
    try {
      if (sources.length >= 20) throw new Error("This workspace supports up to 20 sources.");
      const url = text("stac-source-url").value.trim();
      if (!url) throw new Error("Enter a public STAC catalog or API URL.");
      const known = sources.find(item => item.kind === "stac" && item.location === url);
      if (known) throw new Error(`This catalog is already your source "${known.name}". Choose Use source, then Read catalog again.`);
      const name = text("stac-source-name").value.trim() || hostName(url);
      if (sources.some(item => item.name.toLowerCase() === name.toLowerCase()))
        throw new Error("A source with that name already exists. Use a distinct name.");
      notify("Reading the catalog. A large one carries on in the background.");
      const crawl = await readCatalog(url, name);
      if (!crawl || identityVersion !== version) return;
      await receiveNewCatalog(url, name, crawl, version);
    } catch (error) { notify(errorText(error), true); }
    finally { setBusy(false); }
  });
  // These checks are repeated because a read that carried on in the background may finish after the earlier ones went stale.
  async function receiveNewCatalog(url: string, name: string, crawl: StaticStacCrawl, version: number): Promise<boolean> {
    if (sources.length >= 20) throw new Error("This workspace supports up to 20 sources.");
    if (sources.some(item => item.name.toLowerCase() === name.toLowerCase()))
      throw new Error("A source with that name already exists. Use a distinct name.");
    if (!crawl.items.length) throw new Error("No STAC items were found at that URL.");
    stacCapacity(crawl.items.length);
    const source: Source = { id: crypto.randomUUID(), name, kind: "stac", location: url, assetBase: "", inventory: [] };
    validateSource(source);
    const drafts = stacDrafts(source, crawl.items);
    const target = await editor.chooseReview(drafts.length);
    if (!target || identityVersion !== version) { node("workspace-message").hidden = true; return false; }
    let accountNote = "";
    try {
      const registration = (await registeredSources("upsert", source)).find(entry => entry.kind === "stac" && entry.location === url);
      if (!registration) throw new Error("The registered source could not be verified.");
      source.registeredAccount = registration.registeredAccount; source.registeredId = registration.id;
    } catch (error) {
      accountNote = ` The catalog could not be saved to your account (${errorText(error)}) and stays in this browser only. Use Refresh registered sources to retry.`;
    }
    if (identityVersion !== version) return false;
    sources.push(source); selected = source.id;
    if (text("stac-source-url").value.trim() === url) for (const id of ["stac-source-url", "stac-source-name"]) text(id).value = "";
    persistSourceRegistrations();
    navigate("stac", false);
    const report = `${stacReport(`${drafts.length} item(s) discovered`, crawl)}${accountNote}`;
    logActivity(crawl.truncated || accountNote ? "warning" : "success", "Sources", `${name}: ${report}`);
    editor.accept(drafts, target, report, crawl.truncated);
    renderSources();
    node("workspace-message").hidden = true; markDirty();
    return true;
  }
  button("stac-read-again").addEventListener("click", async () => {
    const source = active();
    if (busy || source?.kind !== "stac") return;
    const version = identityVersion;
    setBusy(true);
    try {
      notify("Reading the catalog again. A large one carries on in the background.");
      const crawl = await readCatalog(source.location, source.name);
      if (!crawl || identityVersion !== version || active() !== source) return;
      await receiveKnownCatalog(source, crawl, version);
    } catch (error) { notify(errorText(error), true); }
    finally { setBusy(false); }
  });
  async function receiveKnownCatalog(source: Source, crawl: StaticStacCrawl, version: number): Promise<boolean> {
    if (!crawl.items.length) throw new Error("No STAC items were found at that URL.");
    const inReview = new Set(draftsFrom(source).map(draft => typeof draft.original?.id === "string" ? draft.original.id : draft.id));
    const fresh = crawl.items.filter(item => !inReview.has(String(item.id)));
    stacCapacity(crawl.items.length);
    const addNote = !fresh.length ? `All ${crawl.items.length} catalog items are already in review.`
      : fresh.length < crawl.items.length ? `Adding keeps edited items and adds only ${fresh.length} missing from this catalog.` : "";
    const target = await editor.chooseReview(crawl.items.length, { addCount: fresh.length, addNote });
    if (!target || identityVersion !== version || active() !== source) { node("workspace-message").hidden = true; return false; }
    const drafts = stacDrafts(source, target === "new" ? crawl.items : fresh);
    navigate("stac", false);
    const report = stacReport(target === "add" ? `${drafts.length} new item(s) added (${crawl.items.length - fresh.length} already in review stayed unchanged)`
      : `${drafts.length} item(s) read`, crawl);
    logActivity(crawl.truncated ? "warning" : "success", "Sources", `${source.name}: ${report}`);
    editor.accept(drafts, target, report, crawl.truncated);
    renderSources();
    node("workspace-message").hidden = true; markDirty();
    return true;
  }
  // "Review results" in the Log: the read already finished, so this only fetches what it found and feeds the usual review.
  document.addEventListener("studioReviewHarvest", event => {
    const id = event instanceof CustomEvent && isObject(event.detail) ? event.detail.id : undefined;
    const job = backgroundJobs().find(entry => entry.id === id && entry.kind === "harvest" && entry.state === "completed" && entry.hasResult);
    const url = typeof job?.meta.url === "string" ? job.meta.url : "";
    if (!job || !url) return;
    if (busy) { notify("Studio is busy with another step. Choose Review results again when it finishes.", true, false, false); return; }
    void (async () => {
      const version = identityVersion;
      setBusy(true);
      try {
        const crawl = await catalogResult(job.id);
        if (identityVersion !== version) return;
        const known = sources.find(item => item.kind === "stac" && item.location === url);
        const base = typeof job.meta.name === "string" && job.meta.name ? job.meta.name : hostName(url);
        let name = base;
        // Another source may have taken this name while the read was running; there is no form to change it here.
        for (let copy = 2; !known && sources.some(item => item.name.toLowerCase() === name.toLowerCase()); copy++) name = `${base} (${copy})`;
        if (known) selected = known.id;
        const accepted = known ? await receiveKnownCatalog(known, crawl, version) : await receiveNewCatalog(url, name, crawl, version);
        if (accepted) await dismissJob(job.id).catch(() => undefined);
      } catch (error) { notify(errorText(error), true); }
      finally { setBusy(false); }
    })();
  });
  document.addEventListener("studioJobFinished", event => {
    const job = event instanceof CustomEvent ? event.detail as BackgroundJob : null;
    if (job?.kind !== "harvest" || job.state === "cancelled") return;
    if (job.state === "completed") notify(`${job.title}: ${job.outcome ?? "Finished."}${job.hasResult ? " Open the menu, then Log, to review the items." : ""}`, false, true, false);
    else notify(`${job.title}: ${job.outcome ?? "Did not finish."}`, true, false, false);
  });
  button("stac-open-review").addEventListener("click", () => { if (!busy) navigate("stac"); });
  button("keep-updated").addEventListener("click", () => {
    const source = active();
    if (!source || isPlan(source) || !isCloud(source.kind)) return;
    document.dispatchEvent(new CustomEvent("studioKeepUpdated", { detail: { kind: source.kind, location: source.location, name: source.name } }));
  });
  button("extraction-log-toggle").addEventListener("click", () => {
    const log = node("extraction-log");
    log.hidden = !log.hidden;
    button("extraction-log-toggle").setAttribute("aria-expanded", String(!log.hidden));
    button("extraction-log-toggle").textContent = log.hidden ? "Show extraction log" : "Hide extraction log";
  });
  function clearExtractionEvidence() {
    if (!extractionEvidence) return;
    const { url, report } = extractionEvidence;
    if (url) URL.revokeObjectURL(url);
    extractionEvidence = undefined;
    const download = button("extraction-log-download");
    download.hidden = true; download.removeAttribute("href"); download.removeAttribute("download");
    node("extraction-progress").hidden = true;
    node("extraction-progress-text").textContent = "";
    const meter = element("extraction-meter", "progress");
    meter.value = 0; meter.max = 1;
    node("extraction-log").replaceChildren();
    node("extraction-log").hidden = true;
    button("extraction-log-toggle").setAttribute("aria-expanded", "false");
    button("extraction-log-toggle").textContent = "Show extraction log";
    if (report) {
      for (const [notice, id] of [["workspace-message", "workspace-message-text"], ["extraction-result", "extraction-result-text"]]) {
        if (node(id).textContent === report) { node(notice).hidden = true; node(id).textContent = ""; }
      }
    }
  }
  button("cancel-extraction").addEventListener("click", () => {
    if (!extraction) return;
    extraction.abort();
    button("cancel-extraction").disabled = true;
    logActivity("warning", "Extraction", "Cancel requested. No more files will start.");
    node("extraction-progress-text").textContent = extractionMode === "products"
      ? "Cancelling. The current dataset may finish; no more datasets will start."
      : "Cancelling. Any read already sent may finish; no more files will start.";
  });
  async function runExtraction<T>(source: Source, items: T[], path: (item: T) => string,
    read: (item: T, beforeSend: () => void, draftCount: number) => Promise<Draft[]>) {
    if (busy || extraction || !items.length) return;
    const run = new AbortController();
    const account = sourceAccount(source), owner = registrationAccount(), target = backend.targetId;
    clearExtractionEvidence();
    const evidence = { source: source.id, owner, url: "", report: "" };
    const ownsRun = () => extractionEvidence === evidence && registrationAccount() === owner;
    const scope = () => ownsRun() && active() === source && sourceAccount(source) === account
      && (isCloud(source.kind) || backend.targetId === target);
    const started = new Date().toISOString();
    extraction = run; extractionEvidence = evidence;
    setBusy(true);
    node("workspace-message").hidden = true;
    const cancel = button("cancel-extraction"), status = node("extraction-progress-text"), log = node("extraction-log");
    const meter = element("extraction-meter", "progress");
    const labels = items.map((item, index) => extractionLabel(path(item), index));
    const lines: HTMLLIElement[] = [], waits: number[] = [], errors: { path: string; message: string }[] = [];
    meter.max = items.length; meter.value = 0;
    cancel.hidden = false; cancel.disabled = false;
    log.replaceChildren();
    void cancel.setFocus();
    logActivity("info", "Extraction", `Reading ${items.length} file${items.length === 1 ? "" : "s"} from ${source.name}.`);
    try {
      const result = await extractSequentially(items, run.signal, scope, read,
        ({ index, state, detail }) => {
          if (!ownsRun()) return;
          if (!lines[index]) { lines[index] = document.createElement("li"); log.append(lines[index]); }
          if (state === "waiting") waits[index] = (waits[index] || 0) + 1;
          lines[index].textContent = `${labels[index]} — ${detail}${waits[index] ? ` · worker busy ${waits[index]}×` : ""}`;
          if (state === "reading" || state === "waiting") {
            status.textContent = `${detail}: ${labels[index]} (${index + 1} of ${items.length}).`;
          } else {
            if (state !== "skipped") meter.value++;
            const key = `${source.id}/${path(items[index])}`;
            if (state === "failed") {
              failures.set(key, detail); errors.push({ path: labels[index], message: detail });
              if (errors.length <= 20) logActivity("error", "Extraction", `${labels[index]}: ${detail}`);
            }
            if (state === "done") failures.delete(key);
          }
        });
      if (!ownsRun()) return;
      const counts = `${result.completed} completed, ${result.failed} failed, ${result.skipped} ${result.stopped.startsWith("Source") ? "not added" : "not started"}.`;
      const summary = `${result.stopped ? result.stopped + " " : ""}${result.drafts.length} metadata drafts created. ${counts}`;
      if (errors.length > 20) logActivity("error", "Extraction", `${errors.length - 20} more file${errors.length === 21 ? "" : "s"} failed; the extraction log lists them all.`);
      logActivity(result.failed || result.stopped ? "warning" : "success", "Extraction", summary);
      const unchanged = !result.drafts.length && editor.snapshot().drafts.length ? " Current review unchanged." : "";
      const report = `${summary}${errors.length ? ` ${groupedFailures(errors.slice(0, 3))}` : ""} Details are in the Log.${unchanged}`;
      evidence.report = report;
      const logText = ["Studio metadata extraction", `Started (UTC): ${started}`, `Finished (UTC): ${new Date().toISOString()}`,
        `Selected: ${items.length}`, summary, "", ...lines.map((line, i) => `${i + 1}. ${line.textContent}`), ""].join("\n");
      evidence.url = URL.createObjectURL(new Blob([logText], { type: "text/plain;charset=utf-8" }));
      const download = button("extraction-log-download");
      download.href = evidence.url; download.download = `extraction-${started.replace(/:/g, "-")}.txt`; download.hidden = false;
      status.textContent = summary;
      if (result.drafts.length) {
        cancel.hidden = true;
        const repeat = repeatImagery.checked;
        const target = await editor.chooseReview(result.drafts.length, {
          ...(repeat ? { addCount: 0, addNote: "Previously reviewed imagery is enabled. Start a separate review to avoid duplicating edited items." } : {}),
          batchNote: result.stopped || result.failed ? `${result.stopped} ${counts}`.trim() : ""
        });
        if (!scope()) return;
        if (!target) { status.textContent = `${summary} Current review kept; this batch was not added.`; return; }
        repeatImagery.checked = false;
        if (!result.stopped) navigate("stac", false);
        editor.accept(result.drafts, target, report, !!result.stopped || !!result.failed);
        renderSources();
      } else notify(report, !!result.failed || !!result.stopped, false, false);
      if (result.stopped || !result.drafts.length) void button("extraction-log-toggle").setFocus();
    } finally {
      extraction = undefined; cancel.hidden = true; setBusy(false);
      if (!ownsRun() && registrationAccount()) void refreshRegisteredSources();
    }
  }
  async function importProductPackages(source: Source) {
    const sourceKind = source.kind;
    if (sourceKind === "device" || sourceKind === "stac") throw new Error("Dataset discovery requires a registered Server folder, Azure Blob or S3 source.");
    const inventory = productInventories.get(source.id);
    const selectedKeys = productSelections.get(source.id) || new Set<string>();
    const packages = inventory?.packages.filter(group => selectedKeys.has(group.key)) || [];
    if (!inventory || !packages.length) { notify("Select at least one dataset.", true); return; }
    const availableFiles = new Map(inventory.packages.flatMap(group => group.files).map(file => [file.path, file]));
    await runExtraction(source, packages, group => group.key, async (group, beforeSend, draftCount) => {
      const result = await backend.extractProducts(source, group.key, beforeSend);
      const capacity = MAX_COLLECTION_ITEMS - draftCount;
      if (result.items.length > capacity)
        throw new ExtractionFailure(`This dataset contains ${result.items.length} records, exceeding the ${capacity} available workspace slots.`);
      const drafts = importItems({ type: "FeatureCollection", features: result.items.map(entry => entry.item) }, group.key);
      result.items.forEach((entry, index) => {
        const draft = drafts[index];
        const assets = entry.item.assets;
        if (!isObject(assets)) throw new Error("Dataset extraction returned an item without assets.");
        const primary = Object.entries(assets).find(([, asset]) =>
          isObject(asset) && Array.isArray(asset.roles) && asset.roles.includes("data"))
          || Object.entries(assets)[0];
        if (!primary) throw new Error("Dataset extraction returned an item without source assets.");
        const record = availableFiles.get(entry.sourcePaths[primary[0]]);
        if (!record) throw new ExtractionFailure("Dataset asset is outside the discovered source inventory.");
        draft.origin = { sourceId: source.id, ...record, productKey: group.key,
          sourceKind, sourceLocation: source.location, sourceAssetBase: inventory.assetBase,
          sourceTargetId: isCloud(sourceKind) ? backend.defaultTargetId : backend.targetId,
          sourceUsername: sourceAccount(source) };
        draft.facts.push(`Source: ${source.name}`, `Dataset: ${group.key}`);
        draft.warnings.push(...entry.warnings, ...result.warnings);
      });
      return drafts;
    });
  }
  button("inventory-to-stac").addEventListener("click", async () => {
    const source = active();
    if (busy) return;
    if (!source || isPlan(source)) { notify("Select a connected imagery source.", true); return; }
    if (source.kind === "device" || source.kind === "stac") { notify(sourceTypeGuidance("device", backend.enabled), true); return; }
    const sourceKind = source.kind;
    if (extractionMode === "products") {
      await importProductPackages(source);
      return;
    }
    const chosen = checks(source);
    const records = source.inventory.filter(record => chosen.has(record.path));
    if (!records.length || records.length > MAX_COLLECTION_ITEMS) {
      notify(`Choose imagery within the ${MAX_COLLECTION_ITEMS}-item collection limit.`, true); return;
    }
    await runExtraction(source, records, record => record.path, async (record, beforeSend) => {
      const reason = unavailableReason(source, record);
      if (reason) throw new ExtractionFailure(reason);
      const drafts = await backend.read(source, record, undefined, false, beforeSend);
      for (const draft of drafts) {
        const base = source.assetBase || (sourceKind === "azure" ? source.location : "");
        const sourceThumbnailPath = record.previews?.[0];
        draft.origin = { sourceId: source.id, ...record, sourceKind, sourceLocation: source.location, sourceAssetBase: base,
          sourceTargetId: isCloud(sourceKind) ? backend.defaultTargetId : backend.targetId,
          sourceUsername: sourceAccount(source),
          ...(sourceThumbnailPath ? { sourceThumbnailPath, sourceThumbnailHref: assetUrl(base, sourceThumbnailPath) } : {})
        };
        draft.href = assetUrl(base, record.path);
        const previews = (record.previews || []).map(path => assetUrl(base, path)).filter(Boolean);
        if (previews.length) { draft.previews = previews; draft.facts.push(`Provider previews: ${record.previews!.join(", ")}`); }
        draft.facts.push(`Source: ${source.name}`, `Relative path: ${record.path}`);
        if (sourceKind === "azure") draft.warnings.push("Private Blob asset URLs require consumer authorization. Application sign-in is not transferred to STAC consumers.");
      }
      return drafts;
    });
  });
  try {
    const saved = localStorage.getItem(WORKSPACE_KEY);
    if (saved) {
      const workspace = parseWorkspace(JSON.parse(saved));
      sources = workspace.sources; selected = sources[0]?.id || "";
      reviewToResume = "Saved on this device";
      editor.restore(workspace);
      dirty = false;
      node("save-status").textContent = "Saved metadata restored";
    }
  } catch (error) {
    restoreFailed = true;
    notify(`Saved workspace could not be restored: ${errorText(error)} Existing saved data was not changed.`, true);
  }
  combo("source-kind").value = "server";
  kindChanged(); setBusy(false); renderSources(); navigate("sources", false);
  function applyBackendMode() {
      if (backend.enabled) {
        node("source-mode-help").textContent = "Server: mounted folder. Azure or S3: storage path and read access.";
        for (const kind of ["s3", "server"]) {
          const option = combo("source-kind").querySelector(`calcite-combobox-item[value="${kind}"]`);
          option?.setAttribute("description", "Read-only access to approved storage");
        }
      }
  }
  void (async () => {
    try {
      await backend.initialize(); applyBackendMode();
      kindChanged(); renderExtraction(); renderSources(); renderInventory();
    } catch (error) { notify(errorText(error), true); }
  })();
  function persistSourceRegistrations() {
    if (restoreFailed) return;
    const saved = localStorage.getItem(WORKSPACE_KEY);
    const workspace = saved ? parseWorkspace(JSON.parse(saved))
      : { version: 1 as const, sources: [], ...editor.snapshot(), drafts: [] };
    saveWorkspace(localStorage, { ...workspace, sources });
  }
  async function refreshRegisteredSources() {
    const account = registrationAccount();
    if (!account || busy) return;
    setBusy(true);
    node("source-registry-status").textContent = "Loading your registered sources…";
    try {
      let registered = await registeredSources("list");
      for (const source of sources.filter(source => source.kind !== "device" && !source.registeredAccount)) {
        if (registrationAccount() !== account) throw new Error("Studio account changed. Refresh registered sources.");
        let registration = registered.find(entry => entry.kind === source.kind && entry.location === source.location);
        if (!registration) {
          registered = await registeredSources("upsert", source);
          registration = registered.find(entry => entry.kind === source.kind && entry.location === source.location);
        }
        if (!registration) throw new Error("The registered source could not be verified.");
        source.registeredAccount = account; source.registeredId = registration.registeredId;
        persistSourceRegistrations();
      }
      const retained = sources.filter(source => !source.registeredAccount
        || source.registeredAccount === account && registered.some(entry => entry.registeredId === source.registeredId));
      for (const registration of registered) {
        const existing = retained.find(source => source.kind === registration.kind && source.location === registration.location);
        if (existing) {
          existing.registeredAccount = account; existing.registeredId = registration.id; existing.name = registration.name;
        } else {
          if (retained.length >= 20) throw new Error("This browser workspace is full. Remove a browser-local source to load more account sources.");
          if (retained.some(source => source.id === registration.id)) registration.id = crypto.randomUUID();
          retained.push(registration);
        }
      }
      sources = retained;
      if (!sources.some(source => source.id === selected)) selected = sources[0]?.id || "";
      node("source-registry-status").textContent = `${registered.length} source${registered.length === 1 ? "" : "s"} saved to your account. Studio administrators can see their names and locations, never your keys.`;
      persistSourceRegistrations();
    } catch (error) {
      node("source-registry-status").textContent = "Registered sources could not be loaded or saved. Local sources and drafts are kept; try Refresh.";
      notify(errorText(error), true);
    } finally {
      setBusy(false); renderSources(); renderInventory();
      if (registrationAccount() !== account) void refreshRegisteredSources();
    }
  }
  button("source-registry-refresh").addEventListener("click", () => { void refreshRegisteredSources(); });
  document.addEventListener("studioIdentityChanged", () => {
    identityVersion++;
    const account = registrationAccount();
    if (extractionEvidence && account !== extractionEvidence.owner) {
      extraction?.abort(); clearExtractionEvidence(); failures.clear();
    }
    sources = sources.filter(source => !source.registeredAccount || source.registeredAccount === account);
    remote.clear(); cloudTrees.clear(); selections.clear();
    productInventories.clear(); productSelections.clear(); productErrors.clear();
    repeatImagery.checked = false;
    if (editor.snapshot().drafts.length) {
      reviewToResume = "Previous review in this tab";
      navigate("sources", false);
    }
    renderSources(); renderInventory();
    void refreshRegisteredSources();
  });
  void refreshRegisteredSources();
}

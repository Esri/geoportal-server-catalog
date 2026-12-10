import { isObject } from "./domain.ts";

type Workflow = { id: string; label: string; source: string; mode: string; collectionId: string;
  intervalMinutes: number; enabled: boolean; running: boolean; credentialReady: boolean;
  lastScan: number | null; nextRun: number; error: string | null; policy: string; diagnostics: string[]; lastReceipt?: string | null;
  custom?: boolean; location?: string; publisher?: string;
  counts: { state: string; count: number }[]; attention: { key: string; state: string; message: string | null; receipt: string | null }[] };
function isWorkflow(value: unknown): value is Workflow {
  return isObject(value) && ["id", "label", "source", "mode", "collectionId", "policy"].every(key => typeof value[key] === "string")
    && ["enabled", "running", "credentialReady"].every(key => typeof value[key] === "boolean")
    && typeof value.intervalMinutes === "number" && typeof value.nextRun === "number"
    && (value.lastScan === null || typeof value.lastScan === "number")
    && (value.error === null || typeof value.error === "string")
    && ["location", "publisher"].every(key => value[key] === undefined || typeof value[key] === "string")
    && Array.isArray(value.diagnostics) && value.diagnostics.every(text => typeof text === "string")
    && Array.isArray(value.counts) && value.counts.every(c => isObject(c) && typeof c.state === "string" && typeof c.count === "number")
    && Array.isArray(value.attention) && value.attention.every(a => isObject(a) && typeof a.key === "string"
      && typeof a.state === "string" && (a.message === null || typeof a.message === "string")
      && (a.receipt === null || typeof a.receipt === "string"));
}
function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing automatic-source element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
export function setupAutomation(options: {
  available: () => boolean; signedIn: () => boolean; request: (data?: unknown) => Promise<unknown>;
  receipt: (id: string) => Promise<unknown>; setup?: () => boolean; account?: () => string;
  authMethod?: () => string; destinationLabel?: () => string; signIn?: () => void;
}) {
  const panel = element("automatic-sources", "calcite-block");
  const list = element("automatic-source-list", "div");
  const status = element("automatic-source-status", "p");
  const refresh = element("automatic-refresh", "calcite-button");
  const dialog = element("automatic-confirmation", "calcite-dialog");
  const consent = element("automatic-consent", "calcite-checkbox");
  const confirm = element("automatic-enable", "calcite-button");
  let selected: Workflow | null = null, busy = false, generation = 0;
  function render(workflows: Workflow[]) {
    list.replaceChildren();
    for (const w of workflows) {
      const card = document.createElement("calcite-card");
      const heading = document.createElement("h3"); heading.slot = "heading"; heading.textContent = w.label;
      const summary = document.createElement("p");
      summary.textContent = `${w.running ? "Running" : w.enabled ? "Enabled" : "Paused"} · ${w.collectionId} · Every ${w.intervalMinutes} minutes`;
      const last = document.createElement("p");
      last.textContent = w.lastScan ? `Last scanned: ${new Date(w.lastScan).toLocaleString()}` : "Not scanned yet.";
      const counts = document.createElement("p");
      counts.textContent = w.counts.map(c => `${c.count} ${c.state}`).join(" · ") || "No records discovered.";
      const action = document.createElement("calcite-button");
      action.appearance = "outline"; action.textContent = w.enabled ? "Pause automatic updates" : "Enable automatic updates";
      action.disabled = busy || !w.enabled && !w.credentialReady;
      action.addEventListener("click", () => {
        if (w.enabled) void change(w.id, false);
        else {
          selected = w; consent.checked = false; confirm.disabled = true;
          element("automatic-error", "p").textContent = "";
          element("automatic-policy", "p").textContent = `${w.label} → ${w.collectionId}. ${w.policy}`;
          dialog.open = true;
        }
      });
      const where = document.createElement("p"); where.className = "micro";
      where.textContent = [w.location, w.publisher ? `Publishes as ${w.publisher}` : ""].filter(Boolean).join(" · ");
      card.append(heading, summary, where, last, counts, action);
      if (w.custom) {
        const removeButton = document.createElement("calcite-button");
        removeButton.appearance = "transparent"; removeButton.kind = "danger"; removeButton.textContent = "Remove automatic source";
        removeButton.disabled = busy;
        removeButton.addEventListener("click", () => {
          if (!window.confirm(`Remove "${w.label}"? Studio stops checking it and deletes its stored publisher authorization. Published records stay in Geoportal.`)) return;
          void act({ action: "remove", id: w.id });
        });
        card.append(removeButton);
      }
      if (typeof w.lastReceipt === "string") {
        const receiptId = w.lastReceipt;
        const inspect = document.createElement("calcite-button"); inspect.appearance = "transparent"; inspect.textContent = "View latest import result";
        const output = document.createElement("p"); output.setAttribute("role", "status");
        inspect.addEventListener("click", async () => {
          inspect.disabled = true;
          try {
            const receipt = await options.receipt(receiptId);
            if (!isObject(receipt) || typeof receipt.state !== "string") throw new Error("Invalid import receipt.");
            output.textContent = `Import ${receiptId}: ${receipt.state}.${typeof receipt.error === "string" ? ` ${receipt.error}` : ""}`;
          } catch (error) { output.textContent = error instanceof Error ? error.message : "Import receipt unavailable."; }
          finally { inspect.disabled = false; }
        });
        card.append(inspect, output);
      }
      if (!w.credentialReady || w.error || w.diagnostics.length || w.attention.length) {
        const details = document.createElement("calcite-block"); details.heading = "Needs attention"; details.expandable = true;
        for (const text of [!w.credentialReady ? "Runtime credentials are missing. Your interactive sign-in is not stored for unattended work." : "",
          w.error || "", ...w.diagnostics, ...w.attention.map(item => `${item.key}: ${item.message || item.state}${item.receipt ? ` (receipt ${item.receipt})` : ""}`)].filter(Boolean)) {
          const p = document.createElement("p"); p.textContent = text; details.append(p);
        }
        card.append(details);
      }
      list.append(card);
    }
    status.textContent = workflows.length ? "Server-side sources continue while this browser is closed. Pausing stops new submissions after the current item."
      : options.setup?.() ? "No automatic sources yet. Connect a Blob or S3 source, then choose Keep collection updated."
        : "No automatic sources are approved for this account and destination.";
  }
  function result(value: unknown): Workflow[] {
    if (!isObject(value) || !Array.isArray(value.workflows) || !value.workflows.every(isWorkflow))
      throw new Error("Studio returned an invalid automatic-source status.");
    return value.workflows;
  }
  async function load() {
    const version = ++generation;
    list.replaceChildren();
    panel.loading = false;
    refresh.disabled = !options.available() || !options.signedIn() || busy;
    if (!options.available()) { status.textContent = "Automatic updates are not available on this Studio server."; return; }
    if (!options.signedIn()) { status.textContent = "Sign in to see and manage your automatic sources."; return; }
    panel.loading = true;
    try { const data = await options.request(); if (version === generation) render(result(data)); }
    catch (error) { if (version === generation) status.textContent = error instanceof Error ? error.message : "Automatic-source status unavailable."; }
    finally { if (version === generation) panel.loading = false; }
  }
  async function act(data: unknown) {
    if (busy) return;
    busy = true; refresh.disabled = true;
    try { await options.request(data); }
    catch (error) { status.textContent = error instanceof Error ? error.message : "Automatic-source change failed."; busy = false; return; }
    busy = false; await load();
  }
  async function change(id: string, enabled: boolean) {
    if (busy) return;
    const version = generation;
    let failure = "";
    busy = true; confirm.disabled = true; refresh.disabled = true;
    try {
      await options.request({ id, enabled, confirm: enabled });
      if (version === generation) dialog.open = false;
    } catch (error) {
      failure = error instanceof Error ? error.message : "Automatic-source change failed.";
      if (version === generation) element("automatic-error", "p").textContent = failure;
    } finally {
      busy = false;
      confirm.disabled = !selected || !consent.checked;
      await load();
      if (failure && generation === version + 1) status.textContent = failure;
    }
  }
  refresh.addEventListener("click", () => void load());
  document.addEventListener("studioGeoportalSessionChanged", () => {
    selected = null; dialog.open = false; void load();
  });
  consent.addEventListener("calciteCheckboxChange", () => { confirm.disabled = !consent.checked || busy; });
  confirm.addEventListener("click", () => {
    if (selected && consent.checked) void change(selected.id, true);
  });
  element("automatic-cancel", "calcite-button").addEventListener("click", () => { dialog.open = false; });
  const create = element("automatic-create", "calcite-dialog");
  const createConsent = element("automatic-create-consent", "calcite-checkbox");
  const save = element("automatic-create-save", "calcite-button");
  const createError = element("automatic-create-error", "p");
  const field = (id: string) => document.getElementById(id) as HTMLElement & { value: string };
  const interval = () => {
    const select = document.getElementById("automatic-interval") as HTMLElement & { value?: string; selectedOption?: { value?: string } };
    const minutes = Number(select.selectedOption?.value || select.value);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : 1440;
  };
  let pending: { kind: string; location: string } | null = null;
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 25) || "auto-collection";
  document.addEventListener("studioKeepUpdated", event => {
    const detail = (event as CustomEvent<{ kind: string; location: string; name: string }>).detail;
    if (!options.available() || !options.setup?.()) {
      status.textContent = "Automatic updates are not available on this Studio server."; panel.open = true;
      panel.scrollIntoView({ block: "nearest" }); return;
    }
    if (!options.signedIn()) { options.signIn?.(); return; }
    pending = { kind: detail.kind, location: detail.location };
    const basic = (options.authMethod?.() || "basic") === "basic";
    element("automatic-create-source", "p").textContent = `Source: ${detail.location} → ${options.destinationLabel?.() || "Geoportal"}`;
    field("automatic-label").value = detail.name;
    field("automatic-collection-id").value = slug(detail.name);
    field("automatic-collection-title").value = detail.name;
    field("automatic-collection-description").value = `Imagery automatically published from ${detail.location}.`;
    element("automatic-publisher-basic", "div").hidden = !basic;
    const arcgis = element("automatic-publisher-arcgis", "p");
    arcgis.hidden = basic;
    arcgis.textContent = `Publishes as ${options.account?.() || "your signed-in account"}. Studio stores an encrypted ArcGIS authorization (no password) and renews it daily; it lasts up to 90 days if unused. To use a dedicated publisher account, sign in to publishing as that account first.`;
    field("automatic-publisher-password").value = "";
    createConsent.checked = false; save.disabled = true; createError.textContent = "";
    create.open = true;
  });
  createConsent.addEventListener("calciteCheckboxChange", () => { save.disabled = !createConsent.checked || busy; });
  element("automatic-create-cancel", "calcite-button").addEventListener("click", () => { create.open = false; });
  save.addEventListener("click", async () => {
    if (!pending || !createConsent.checked || busy) return;
    const basic = (options.authMethod?.() || "basic") === "basic";
    busy = true; save.loading = true; save.disabled = true; createError.textContent = "";
    try {
      await options.request({ action: "create", confirm: true, label: field("automatic-label").value,
        source: pending, intervalMinutes: interval(),
        collection: { id: field("automatic-collection-id").value.trim(), title: field("automatic-collection-title").value,
          description: field("automatic-collection-description").value, license: field("automatic-collection-license").value },
        ...(basic ? { publisher: { username: field("automatic-publisher-username").value, password: field("automatic-publisher-password").value } } : {}) });
      field("automatic-publisher-password").value = "";
      create.open = false; panel.open = true;
    } catch (error) {
      createError.textContent = error instanceof Error ? error.message : "Automatic source could not be added.";
    } finally {
      busy = false; save.loading = false; save.disabled = !createConsent.checked;
      if (!create.open) { await load(); panel.scrollIntoView({ block: "nearest" }); }
    }
  });
  return { load };
}

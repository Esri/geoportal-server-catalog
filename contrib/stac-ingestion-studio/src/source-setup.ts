import { isObject } from "./domain.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";
import type { Destination } from "./connections.ts";

type Folder = { id: string; label: string; location: string; assetBase: string };
type Grant = { folderId: string; targetId: string; users: string[] };
export function setupSourceSettings(options: {
  destinations(): Destination[]; busy(): boolean;
  account(): { targetId: string; username: string };
}) {
  function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
    const node = document.getElementById(id);
    if (!node || node.localName !== tag) throw new Error(`Missing source access element: ${id}`);
    return node as HTMLElementTagNameMap[K];
  }
  const dialog = element("source-setup-dialog", "calcite-dialog");
  const folder = element("source-setup-folder", "calcite-combobox");
  const target = element("source-setup-target", "calcite-combobox");
  const users = element("source-setup-users", "calcite-input");
  const consent = element("source-setup-consent", "calcite-checkbox");
  const check = element("source-setup-check", "calcite-button");
  const save = element("source-setup-save", "calcite-button");
  const remove = element("source-setup-remove", "calcite-button");
  const useAccount = element("source-setup-use-account", "calcite-button");
  const trigger = element("source-setup-open", "calcite-button");
  let folders: Folder[] = [], grants: Grant[] = [], busy = false, enabled = false;
  const value = (picker: HTMLCalciteComboboxElement) => typeof picker.value === "string" ? picker.value : picker.value[0] || "";
  const selectedGrant = () => grants.find(grant => grant.folderId === value(folder) && grant.targetId === value(target));
  function notice(message: string, warning = false, success = false) {
    const status = element("source-setup-notice", "calcite-notice");
    status.kind = warning ? "warning" : success ? "success" : "info";
    element("source-setup-message", "span").textContent = message;
    if (dialog.open) status.scrollIntoView({ block: "nearest" });
  }
  function render() {
    const owner = studioSession().signedIn && studioSession().isOwner === true;
    const locked = busy || options.busy() || !owner;
    const kind = element("source-kind", "calcite-combobox");
    const server = value(kind) === "server";
    trigger.hidden = !owner || !server;
    trigger.disabled = locked;
    folder.disabled = target.disabled = users.disabled = consent.disabled = locked || !enabled;
    const selected = folders.find(entry => entry.id === value(folder));
    element("source-setup-path", "p").textContent = selected ? `Runtime folder: ${selected.location}` : "";
    element("source-setup-assets", "p").textContent = selected ? `Existing imagery hosting: ${selected.assetBase}` : "";
    check.disabled = locked || !selected;
    save.disabled = locked || !selected || !value(target) || !users.value.trim() || !consent.checked;
    remove.disabled = locked || !selectedGrant() || !consent.checked;
    const account = options.account();
    useAccount.hidden = !account.username || account.targetId !== value(target);
    useAccount.disabled = locked || !enabled;
    useAccount.textContent = account.username ? `Add ${account.username}` : "Add my Geoportal account";
    dialog.escapeDisabled = busy; dialog.outsideCloseDisabled = busy; dialog.closeDisabled = busy;
  }
  function choose() {
    users.value = selectedGrant()?.users.join(", ") || "";
    consent.checked = false; render();
  }
  async function request(action: string, input: object): Promise<Record<string, unknown>> {
    const response = await studioFetch(`/api/source-setup/${action}`, {
      method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(90000),
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": studioSession().csrf || "" },
      body: JSON.stringify(input)
    });
    const result: unknown = await response.json();
    if (!isObject(result)) throw new Error("Source access returned an invalid response.");
    if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `Source access failed (${response.status}).`);
    return result;
  }
  function fill(picker: HTMLCalciteComboboxElement, entries: { id: string; label: string }[], selected: string) {
    const chosen = entries.some(entry => entry.id === selected) ? selected : entries[0]?.id || "";
    picker.replaceChildren(...entries.map(entry => {
      const item = document.createElement("calcite-combobox-item");
      item.value = entry.id; item.heading = entry.label; item.selected = entry.id === chosen; return item;
    }));
    picker.value = chosen;
  }
  async function load() {
    const result = await request("status", {});
    if (typeof result.enabled !== "boolean" || !Array.isArray(result.folders) || !Array.isArray(result.grants))
      throw new Error("Source access returned invalid configuration.");
    folders = result.folders.map(entry => {
      if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.label !== "string"
        || typeof entry.location !== "string" || typeof entry.assetBase !== "string") throw new Error("Invalid deployment-approved folder.");
      return { id: entry.id, label: entry.label, location: entry.location, assetBase: entry.assetBase };
    });
    grants = result.grants.map(entry => {
      if (!isObject(entry) || typeof entry.folderId !== "string" || typeof entry.targetId !== "string"
        || !Array.isArray(entry.users) || !entry.users.every((user): user is string => typeof user === "string"))
        throw new Error("Invalid saved source access rule.");
      return { folderId: entry.folderId, targetId: entry.targetId, users: entry.users };
    });
    enabled = result.enabled;
    fill(folder, folders, value(folder)); fill(target, options.destinations(), value(target)); choose();
    notice(typeof result.message === "string" ? result.message : "Source access rules loaded.", !enabled || !folders.length);
  }
  async function perform(work: () => Promise<void>) {
    if (busy || options.busy()) return;
    busy = true; render();
    try { await work(); }
    catch (error) { notice(error instanceof Error ? error.message : "Source access failed.", true); }
    finally { busy = false; render(); }
  }
  let opener: HTMLCalciteButtonElement = trigger;
  trigger.addEventListener("click", () => {
    if (!studioSession().isOwner || busy || options.busy()) return;
    const focused = document.activeElement;
    opener = focused instanceof HTMLElement && focused.tagName === "CALCITE-BUTTON" ? focused as HTMLCalciteButtonElement : trigger;
    void perform(async () => {
      dialog.open = true;
      target.value = options.account().targetId || value(target);
      notice("Loading approved server / NAS folders..."); await load();
    });
  });
  dialog.focusTrapOptions = { initialFocus: false, returnFocusOnDeactivate: false };
  dialog.addEventListener("calciteDialogOpen", () => { void element("source-setup-heading", "h3").focus(); });
  dialog.addEventListener("calciteDialogClose", () => {
    if (opener.checkVisibility()) void opener.setFocus();
    else if (trigger.checkVisibility()) void trigger.setFocus();
    else element("sources-heading", "h1").focus();
  });
  folder.addEventListener("calciteComboboxChange", choose);
  target.addEventListener("calciteComboboxChange", choose);
  users.addEventListener("calciteInputInput", () => { consent.checked = false; render(); });
  useAccount.addEventListener("click", () => {
    if (busy || options.busy()) return;
    const account = options.account();
    if (!account.username || account.targetId !== value(target)) return;
    const names = users.value.split(",").map(name => name.trim()).filter(Boolean);
    if (!names.includes(account.username)) names.push(account.username);
    users.value = names.join(", "); consent.checked = false; render();
  });
  consent.addEventListener("calciteCheckboxChange", render);
  check.addEventListener("click", () => void perform(async () => {
    notice("Checking folder access and the installed worker...");
    const result = await request("check", { folderId: value(folder) });
    notice(String(result.message), result.ready !== true, result.ready === true);
  }));
  for (const [button, action] of [[save, "save"], [remove, "remove"]] as const) {
    button.addEventListener("click", () => void perform(async () => {
      if (!consent.checked) throw new Error("Confirm this access change first.");
      notice(action === "save" ? "Checking readiness and saving source access..." : "Removing this access rule...");
      const result = await request(action, {
        folderId: value(folder), targetId: value(target), users: users.value.split(",").map(user => user.trim()), confirm: true
      });
      if (result.saved !== true) throw new Error("The server did not confirm that the access rule was saved.");
      document.dispatchEvent(new CustomEvent("studioSourceAccessChanged"));
      await load(); notice(String(result.message), false, true);
    }));
  }
  document.addEventListener("studioIdentityChanged", () => {
    if (!studioSession().signedIn) { dialog.open = false; users.value = ""; consent.checked = false; }
    render();
  });
  document.addEventListener("studioWorkflowBusy", () => queueMicrotask(render));
  document.addEventListener("studioEditorBusy", () => queueMicrotask(render));
  document.addEventListener("studioSourceTypeChanged", render);
  render();
}

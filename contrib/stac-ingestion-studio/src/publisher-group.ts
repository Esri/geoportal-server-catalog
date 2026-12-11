import { logActivity } from "./activity-log.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";

type Group = { id: string; title: string };
type Settings = { group: Group | null };
const none = "none";

function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing publisher element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
const describe = (settings: Settings) => settings.group
  ? `Members of the group "${settings.group.title}", the administrators and you can sign in to Studio.`
  : "No publisher group is chosen, so only you and the administrators can sign in to Studio.";
const isGroup = (group: unknown): group is Group => !!group && typeof group === "object"
  && /^[a-f0-9]{32}$/.test((group as Group).id) && typeof (group as Group).title === "string";

// The operator chooses who may sign in to Studio. The server enforces this on every sign-in and re-checks open sessions.
export function setupPublisherGroup() {
  const block = element("connection-publishers", "calcite-block");
  const picker = element("publishers-group", "calcite-combobox"), consent = element("publishers-consent", "calcite-checkbox");
  const save = element("publishers-save", "calcite-button"), status = element("publishers-status", "p");
  let saved: Settings | null = null, chosen = none, loading = false, saving = false, version = 0;
  const owner = () => studioSession().signedIn && studioSession().isOwner === true;
  function render() {
    block.hidden = !owner();
    picker.disabled = consent.disabled = loading || saving || !saved;
    save.disabled = loading || saving || !saved || chosen === (saved.group?.id ?? none) || chosen !== none && !consent.checked;
  }
  function fill(settings: Settings, groups: Group[]) {
    saved = settings;
    chosen = settings.group?.id ?? none;
    const choices = settings.group && !groups.some(group => group.id === settings.group!.id)
      ? [...groups, { id: settings.group.id, title: `${settings.group.title} (saved)` }] : groups;
    picker.replaceChildren(...[{ id: none, title: "No group" }, ...choices].map(group => {
      const item = document.createElement("calcite-combobox-item");
      item.value = group.id; item.heading = group.title; item.selected = group.id === chosen;
      return item;
    }));
    consent.checked = false;
    status.textContent = describe(settings);
  }
  async function call<T>(data?: object): Promise<T> {
    const response = await studioFetch("/api/studio/publishers", { method: data ? "POST" : "GET", cache: "no-store",
      signal: AbortSignal.timeout(20000),
      headers: data ? { "Content-Type": "application/json", "X-Studio-CSRF": studioSession().csrf || "" } : {},
      ...(data ? { body: JSON.stringify(data) } : {}) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `Publisher group settings failed (${response.status}).`);
    return value as T;
  }
  async function load() {
    if (!owner() || loading) return;
    const current = ++version;
    loading = true; status.textContent = "Loading the publisher group..."; render();
    try {
      const value = await call<Settings & { groups: unknown }>();
      if (current !== version) return;
      if (value.group !== null && !isGroup(value.group) || !Array.isArray(value.groups) || !value.groups.every(isGroup))
        throw new Error("Studio returned an invalid publisher group.");
      fill({ group: value.group }, value.groups);
    } catch (error) {
      if (current === version) status.textContent = error instanceof Error ? error.message : "Could not load the publisher group.";
    } finally { if (current === version) { loading = false; render(); } }
  }
  async function submit() {
    if (!saved || saving || loading || !owner()) return;
    const current = ++version, groups = [...picker.querySelectorAll("calcite-combobox-item")]
      .map(item => ({ id: item.value, title: item.heading || "" })).filter(group => group.id !== none);
    saving = true; status.textContent = "Saving..."; render();
    try {
      const value = await call<Settings>({ groupId: chosen === none ? null : chosen, confirm: consent.checked });
      if (current !== version) return;
      fill({ group: value.group }, groups);
      logActivity("success", "Publishers", describe(value));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save the publisher group.";
      if (current === version) { status.textContent = message; logActivity("error", "Publishers", message); }
    } finally { if (current === version) { saving = false; render(); } }
  }
  picker.addEventListener("calciteComboboxChange", () => {
    chosen = (typeof picker.value === "string" ? picker.value : picker.value[0]) || none;
    consent.checked = false; render();
  });
  consent.addEventListener("calciteCheckboxChange", render);
  save.addEventListener("click", () => void submit());
  block.addEventListener("calciteBlockExpand", () => { if (!saved) void load(); });
  document.addEventListener("studioIdentityChanged", () => {
    version++; saved = null; chosen = none; loading = saving = false;
    block.expanded = false; consent.checked = false; status.textContent = "";
    render();
  });
  render();
}

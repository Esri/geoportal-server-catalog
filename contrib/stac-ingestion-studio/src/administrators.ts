import { logActivity } from "./activity-log.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";

type Group = { id: string; title: string };
type Settings = { usernames: string[]; group: Group | null };
const none = "none";

function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing administrator element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
function parseNames(text: string): string[] {
  const seen = new Set<string>();
  return text.split(/[\s,;]+/).filter(name => name && !seen.has(name.toLowerCase()) && !!seen.add(name.toLowerCase()));
}
const sameNames = (a: string[], b: string[]) => a.length === b.length
  && a.every(name => b.some(other => other.toLowerCase() === name.toLowerCase()));
function describe(settings: Settings): string {
  const parts = [];
  if (settings.usernames.length) parts.push(`${settings.usernames.length} ${settings.usernames.length === 1 ? "person" : "people"}`);
  if (settings.group) parts.push(`the group "${settings.group.title}"`);
  return parts.length ? `Besides you, ${parts.join(" and ")} can add and edit connections.` : "Only you can add and edit connections.";
}

// The operator chooses who may add and edit Geoportal connections. The server enforces this on every request.
export function setupAdministrators() {
  const block = element("connection-administrators", "calcite-block");
  const picker = element("administrators-group", "calcite-combobox"), people = element("administrators-usernames", "calcite-text-area");
  const consent = element("administrators-consent", "calcite-checkbox"), save = element("administrators-save", "calcite-button");
  const status = element("administrators-status", "p");
  let saved: Settings | null = null, chosen = none, loading = false, saving = false, version = 0;
  const owner = () => studioSession().signedIn && studioSession().isOwner === true;
  function render() {
    const names = parseNames(people.value), grants = names.length > 0 || chosen !== none;
    const changed = !!saved && (chosen !== (saved.group?.id ?? none) || !sameNames(names, saved.usernames));
    block.hidden = !owner();
    picker.disabled = people.disabled = consent.disabled = loading || saving || !saved;
    save.disabled = loading || saving || !changed || grants && !consent.checked;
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
    people.value = settings.usernames.join("\n");
    consent.checked = false;
    status.textContent = describe(settings);
  }
  async function call<T>(data?: object): Promise<T> {
    const response = await studioFetch("/api/studio/administrators", { method: data ? "POST" : "GET", cache: "no-store",
      signal: AbortSignal.timeout(20000),
      headers: data ? { "Content-Type": "application/json", "X-Studio-CSRF": studioSession().csrf || "" } : {},
      ...(data ? { body: JSON.stringify(data) } : {}) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `Administrator settings failed (${response.status}).`);
    return value as T;
  }
  const isGroup = (group: unknown): group is Group => !!group && typeof group === "object"
    && /^[a-f0-9]{32}$/.test((group as Group).id) && typeof (group as Group).title === "string";
  async function load() {
    if (!owner() || loading) return;
    const current = ++version;
    loading = true; status.textContent = "Loading administrators..."; render();
    try {
      const value = await call<Settings & { groups: unknown }>();
      if (current !== version) return;
      if (!Array.isArray(value.usernames) || value.usernames.some(name => typeof name !== "string")
        || value.group !== null && !isGroup(value.group) || !Array.isArray(value.groups) || !value.groups.every(isGroup))
        throw new Error("Studio returned invalid administrator settings.");
      fill({ usernames: value.usernames, group: value.group }, value.groups);
    } catch (error) {
      if (current === version) status.textContent = error instanceof Error ? error.message : "Could not load administrators.";
    } finally { if (current === version) { loading = false; render(); } }
  }
  async function submit() {
    if (!saved || saving || loading || !owner()) return;
    const current = ++version, groups = [...picker.querySelectorAll("calcite-combobox-item")]
      .map(item => ({ id: item.value, title: item.heading || "" })).filter(group => group.id !== none);
    saving = true; status.textContent = "Saving..."; render();
    try {
      const value = await call<Settings>({ usernames: parseNames(people.value), groupId: chosen === none ? null : chosen,
        confirm: consent.checked });
      if (current !== version) return;
      fill({ usernames: value.usernames, group: value.group }, groups);
      logActivity("success", "Administrators", describe(value));
      void people.setFocus();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save administrators.";
      if (current === version) { status.textContent = message; logActivity("error", "Administrators", message); }
    } finally { if (current === version) { saving = false; render(); } }
  }
  picker.addEventListener("calciteComboboxChange", () => {
    chosen = (typeof picker.value === "string" ? picker.value : picker.value[0]) || none;
    consent.checked = false; render();
  });
  people.addEventListener("calciteTextAreaInput", () => { consent.checked = false; render(); });
  consent.addEventListener("calciteCheckboxChange", render);
  save.addEventListener("click", () => void submit());
  block.addEventListener("calciteBlockExpand", () => { if (!saved) void load(); });
  document.addEventListener("studioIdentityChanged", () => {
    version++; saved = null; chosen = none; loading = saving = false;
    block.expanded = false; people.value = ""; consent.checked = false; status.textContent = "";
    render();
  });
  render();
}

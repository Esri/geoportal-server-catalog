import { isObject } from "./domain.ts";
import { studioFetch } from "./studio-api.ts";
import { canManageConnections, studioSession } from "./studio-identity.ts";

type Entry = { name: string; kind: string; location: string; owner: string | null; mine: boolean; addedAt?: string; updatedAt?: string };
const fields = ["name", "kind", "location", "owner", "mine", "addedAt", "updatedAt"];
const kinds: Record<string, string> = { s3: "Amazon S3", azure: "Azure Blob Storage", server: "Server folder", stac: "STAC catalog" };
const shown = 200;

function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing all-sources element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
const isTime = (value: unknown) => value === undefined || typeof value === "string" && !Number.isNaN(Date.parse(value));
const isEntry = (value: unknown): value is Entry => isObject(value) && Object.keys(value).every(key => fields.includes(key))
  && typeof value.name === "string" && typeof value.kind === "string" && typeof value.location === "string"
  && (value.owner === null || typeof value.owner === "string") && typeof value.mine === "boolean"
  && isTime(value.addedAt) && isTime(value.updatedAt);
const day = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });

// Administrators see which account owns each saved source. The server sends metadata only and enforces the role on every request.
export function setupAllSources() {
  const block = element("connection-sources", "calcite-block");
  const refresh = element("all-sources-refresh", "calcite-button"), status = element("all-sources-status", "p");
  const list = element("all-sources-list", "ul");
  let loaded = false, loading = false, version = 0;
  const render = () => { block.hidden = !canManageConnections(); refresh.disabled = loading; };
  function show(sources: Entry[], unreadable: number) {
    list.replaceChildren(...sources.slice(0, shown).map(source => {
      const row = document.createElement("li"), name = document.createElement("strong");
      const location = document.createElement("span"), detail = document.createElement("span");
      location.className = detail.className = "micro";
      name.textContent = source.name;
      location.textContent = source.location;
      const when = source.updatedAt ?? source.addedAt;
      detail.textContent = `${kinds[source.kind] || source.kind} · Owner: ${source.mine ? "you" : source.owner ?? "not recorded yet"}`
        + (when ? ` · Updated ${day(when)}` : "");
      row.append(name, location, detail);
      return row;
    }));
    status.textContent = (sources.length ? `${sources.length} source${sources.length === 1 ? "" : "s"} saved across Studio accounts.`
      : "No Studio account has saved a source yet.")
      + (sources.length > shown ? ` Showing the first ${shown}.` : "")
      + (unreadable ? ` ${unreadable} account list${unreadable === 1 ? " was" : "s were"} unreadable and ${unreadable === 1 ? "is" : "are"} not shown.` : "");
  }
  async function load() {
    if (!canManageConnections() || loading) return;
    const current = ++version;
    loading = true; status.textContent = "Loading every account's sources..."; render();
    try {
      const response = await studioFetch("/api/sources/registry", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(20000),
        headers: { "Content-Type": "application/json", "X-Studio-CSRF": studioSession().csrf || "" },
        body: JSON.stringify({ operation: "list-all" }) });
      const value: unknown = await response.json().catch(() => undefined);
      if (current !== version) return;
      if (!response.ok) throw new Error(isObject(value) && typeof value.error === "string" ? value.error : `Sources could not be listed (${response.status}).`);
      if (!isObject(value) || !Array.isArray(value.sources) || !value.sources.every(isEntry)
        || !Number.isInteger(value.unreadable) || (value.unreadable as number) < 0)
        throw new Error("Studio returned an invalid source list.");
      show(value.sources, value.unreadable as number);
      loaded = true;
    } catch (error) {
      if (current === version) {
        list.replaceChildren(); loaded = false;
        status.textContent = error instanceof Error ? error.message : "Sources could not be listed.";
      }
    } finally { if (current === version) { loading = false; render(); } }
  }
  refresh.addEventListener("click", () => void load());
  block.addEventListener("calciteBlockExpand", () => { if (!loaded) void load(); });
  document.addEventListener("studioIdentityChanged", () => {
    version++; loaded = loading = false;
    block.expanded = false; list.replaceChildren(); status.textContent = "";
    render();
  });
  render();
}

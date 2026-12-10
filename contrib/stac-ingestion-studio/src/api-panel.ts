import type { StudioSession } from "./studio-identity.ts";

function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing API panel element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
export function setupApiPanel(session: () => StudioSession) {
  const open = element("api-panel-open", "a");
  function refresh() {
    const url = session().apiExplorerUrl;
    if (url) open.href = url; else open.removeAttribute("href");
    open.hidden = !url;
  }
  document.addEventListener("studioIdentityChanged", refresh);
  refresh();
}

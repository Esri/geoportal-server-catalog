import { assetGroupIds } from "./asset-policy.ts";
import { studioFetch } from "./studio-api.ts";
import { studioSession } from "./studio-identity.ts";

export function setupAssetAccess(onChange: () => void) {
  const picker = document.getElementById("asset-groups") as HTMLCalciteComboboxElement;
  const load = document.getElementById("asset-groups-load") as HTMLCalciteButtonElement;
  const status = document.getElementById("asset-groups-status")!;
  let groups: { id: string; title: string }[] = [];
  let selected: string[] = [];
  let loading = false;
  let busy = false;
  let requestVersion = 0;
  function renderStatus() {
    status.textContent = selected.length ? `${selected.length} viewer group(s) selected. Membership is verified before every asset read.`
      : "No groups selected: only the Studio publisher can access private assets.";
  }
  function render() {
    picker.replaceChildren();
    const options = [...groups, ...selected.filter(id => !groups.some(group => group.id === id))
      .map(id => ({ id, title: `${id} (reload groups to verify)` }))];
    for (const group of options) {
      const item = document.createElement("calcite-combobox-item");
      item.value = group.id; item.heading = group.title; item.selected = selected.includes(group.id);
      picker.append(item);
    }
    renderStatus();
  }
  picker.addEventListener("calciteComboboxChange", () => {
    try {
      selected = assetGroupIds(picker.selectedItems.map(item => item.value));
      renderStatus(); onChange();
    } catch (error) {
      render();
      status.textContent = error instanceof Error ? error.message : "The group selection is invalid.";
    }
  });
  load.addEventListener("click", async () => {
    if (loading || busy) return;
    const version = ++requestVersion;
    loading = load.disabled = true;
    try {
      const response = await studioFetch("/api/studio/groups", { cache: "no-store", signal: AbortSignal.timeout(20000) });
      const value = await response.json();
      if (version !== requestVersion) return;
      if (!response.ok) throw new Error(value.error || "Could not verify ArcGIS groups.");
      if (!Array.isArray(value.groups) || value.groups.some((group: { id?: unknown; title?: unknown }) =>
        typeof group.id !== "string" || !/^[a-f0-9]{32}$/.test(group.id) || typeof group.title !== "string"))
        throw new Error("ArcGIS returned an invalid group list.");
      groups = value.groups;
      render();
      if (!groups.length) status.textContent = "Your account has no selectable ArcGIS groups. Access remains publisher-only.";
    } catch (error) {
      if (version === requestVersion) status.textContent = error instanceof Error ? error.message : "Could not load ArcGIS groups.";
    } finally { loading = false; load.disabled = busy; }
  });
  document.addEventListener("studioIdentityChanged", () => {
    requestVersion++;
    groups = [];
    selected = [];
    render(); onChange();
  });
  render();
  return {
    selected: () => [...selected],
    restore(value: unknown) { selected = assetGroupIds(value); render(); },
    setBusy(value: boolean) { busy = value; picker.disabled = busy; load.disabled = busy || loading; }
  };
}

export function setupAssetViewer() {
  const status = document.getElementById("private-asset-status")!;
  const image = document.getElementById("private-asset-preview") as HTMLImageElement;
  const download = document.getElementById("private-asset-download") as HTMLCalciteButtonElement;
  const title = document.getElementById("private-asset-name")!;
  const asset = new URLSearchParams(location.search).get("asset") || "";
  let version = 0;
  async function refresh() {
    const current = ++version;
    image.hidden = true; image.removeAttribute("src");
    download.hidden = true; download.removeAttribute("href");
    if (!studioSession().signedIn) return;
    if (!/^\/imagery\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/[^/?#]+$/.test(asset)) {
      status.textContent = "Invalid asset link. Open the asset from its catalog entry."; return;
    }
    status.textContent = "Verifying current ArcGIS access and storage availability...";
    try {
      const response = await fetch(asset + "?info=1", { cache: "no-store", signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error(response.status === 401 ? "Sign in again to access this asset."
        : response.status === 403 ? "You are not the publisher or a member of an approved viewer group."
          : "The private asset is unavailable. Check the source connection with the publisher.");
      const info: { name: string; size: number; preview: string | null } = await response.json();
      if (current !== version || !studioSession().signedIn) return;
      title.textContent = info.name;
      status.textContent = `${info.size.toLocaleString()} bytes. Download returns the original file without conversion.`;
      download.href = asset + "?download=1"; download.hidden = false;
      if (info.preview) {
        const preview = new URL(info.preview, location.origin);
        if (preview.origin !== location.origin || !preview.pathname.startsWith("/imagery/") || preview.search || preview.hash)
          throw new Error("The server returned an invalid protected preview link.");
        image.src = preview.href; image.alt = `Preview of ${info.name}`; image.hidden = false;
      } else if (/\.(png|jpe?g|webp)$/i.test(info.name)) {
        image.src = asset; image.alt = info.name; image.hidden = false;
      } else status.textContent += " No browser preview is available for this asset.";
    } catch (error) {
      if (current === version) status.textContent = error instanceof Error ? error.message : "Could not access the private asset.";
    }
  }
  image.addEventListener("error", () => { image.hidden = true; status.textContent += " The protected preview could not be loaded."; });
  document.addEventListener("studioIdentityChanged", () => { void refresh(); });
  void refresh();
}

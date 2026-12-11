import { canManageConnections, studioSession } from "./studio-identity.ts";
import { studioFetch } from "./studio-api.ts";
import { openSidebar } from "./studio-sidebar.ts";

export type Authentication = { method: "basic" | "arcgis-oauth" | "geoportal-oauth" | "unsupported";
  clientId?: string; portalUrl?: string; callbackUrl?: string };
// addedBy and addedAt are Studio's record of who saved the connection; configured marks one set in the deployment's own configuration.
export type Destination = { id: string; label: string; target: string; authentication?: Authentication;
  addedBy?: string; addedAt?: string; configured?: boolean };
// A connection is shared with everyone who can sign in, so who saved it is shown with it.
export function destinationOwner(destination: Destination): string {
  const shared = "Shared with everyone who can sign in to Studio.";
  if (destination.configured) return `Set up in this Studio deployment's configuration. ${shared}`;
  const by = destination.addedBy ? `by ${destination.addedBy}` : "";
  const on = destination.addedAt && !Number.isNaN(Date.parse(destination.addedAt))
    ? `on ${new Date(destination.addedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : "";
  return `${by || on ? `Added ${[by, on].filter(Boolean).join(" ")}.` : "Added before Studio recorded who adds connections."} ${shared}`;
}
function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing connection setup element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
export function setupConnections(options: {
  destinations: () => Destination[]; busy: () => boolean;
  account: () => { targetId: string; username: string };
  saved: (destinations: Destination[], updated?: string) => void; test: (id: string) => void;
}) {
  const hub = element("studio-connections", "calcite-dialog"), dialog = element("connection-settings", "calcite-dialog");
  const menu = element("connections-menu", "calcite-button");
  dialog.focusTrapOptions = { initialFocus: false, returnFocusOnDeactivate: false };
  const form = element("destination-form", "form");
  const name = element("destination-name", "calcite-input"), url = element("destination-url", "calcite-input");
  const method = element("destination-auth", "calcite-combobox");
  const portal = element("destination-portal-url", "calcite-input"), client = element("destination-client-id", "calcite-input");
  const consent = element("destination-consent", "calcite-checkbox");
  const discover = element("destination-discover", "calcite-button"), save = element("destination-save", "calcite-button");
  const test = element("destination-test", "calcite-button"), reuse = element("destination-use-studio", "calcite-button");
  let editing = "new", busy = false, initialized = false, identityVersion = 0;
  const drafts = new Map<string, { name: string; url: string; method: Authentication["method"]; client: string; portal: string }>();
  function keepDraft() {
    if (initialized) drafts.set(editing, { name: name.value, url: url.value, method: selectedMethod(), client: client.value, portal: portal.value });
  }
  function selectedMethod(): Authentication["method"] {
    const value = typeof method.value === "string" ? method.value : method.value[0];
    if (value === "basic" || value === "arcgis-oauth" || value === "geoportal-oauth" || value === "unsupported") return value;
    throw new Error("Choose a supported sign-in method.");
  }
  function notice(message: string, warning = false, success = false) {
    const status = element("setup-status", "calcite-notice");
    status.hidden = !message; status.kind = warning ? "warning" : success ? "success" : "info";
    element("setup-message", "span").textContent = message;
    if (message && dialog.open) requestAnimationFrame(() => status.scrollIntoView({ block: "nearest", behavior: "instant" }));
  }
  function render() {
    const manager = canManageConnections();
    const locked = busy || options.busy();
    element("sidebar-tab-connections", "button").disabled = locked;
    form.hidden = !manager;
    element("connections-management", "div").hidden = !manager;
    element("connection-proposal", "div").hidden = manager || !studioSession().signedIn;
    element("connection-requests", "calcite-button").disabled = locked;
    element("proposal-send", "calcite-button").disabled = locked;
    element("connection-add", "calcite-button").hidden = !manager;
    element("connection-edit", "calcite-button").hidden = !manager;
    element("connection-add", "calcite-button").disabled = locked;
    element("connection-edit", "calcite-button").disabled = locked || !options.account().targetId;
    dialog.escapeDisabled = dialog.outsideCloseDisabled = dialog.closeDisabled = busy;
    element("connection-settings-back", "calcite-button").disabled = locked;
    name.disabled = portal.disabled = client.disabled = method.disabled = consent.disabled = locked;
    url.disabled = locked || editing !== "new";
    discover.disabled = locked || !manager || !url.value.trim();
    save.disabled = locked || !manager || !consent.checked;
    test.hidden = editing === "new";
    test.disabled = locked;
    const auth = selectedMethod();
    element("destination-oauth-fields", "div").hidden = !auth.endsWith("-oauth");
    element("destination-portal-field", "calcite-label").hidden = auth !== "arcgis-oauth";
    client.required = auth.endsWith("-oauth"); portal.required = auth === "arcgis-oauth";
    reuse.hidden = auth !== "arcgis-oauth"; reuse.disabled = locked;
    element("destination-callback", "calcite-input").value = studioSession().geoportalCallbackUrl || "";
    const saveHelp = element("destination-save-help", "p");
    saveHelp.hidden = !manager;
    saveHelp.textContent = editing === "new"
      ? "Saving stores settings only; it does not register an app or publish imagery."
      : "Saving signs you out of this connection without changing published imagery.";
    save.textContent = editing === "new" ? "Save connection" : "Save sign-in settings";
  }
  function choose(id: string) {
    keepDraft();
    editing = id;
    const entry = options.destinations().find(entry => entry.id === id);
    const draft = drafts.get(id);
    name.value = draft?.name ?? entry?.label ?? ""; url.value = draft?.url ?? entry?.target ?? "";
    method.value = draft?.method ?? entry?.authentication?.method ?? "unsupported";
    client.value = draft?.client ?? entry?.authentication?.clientId ?? ""; portal.value = draft?.portal ?? entry?.authentication?.portalUrl ?? "";
    initialized = true;
    dialog.heading = id === "new" ? "Add Geoportal connection" : `Edit ${entry?.label || "connection"}`;
    consent.checked = false; notice(""); render();
  }
  async function closeDialog(value: HTMLCalciteDialogElement) {
    if (!value.open) return;
    const closed = new Promise<void>(resolve => value.addEventListener("calciteDialogClose", () => resolve(), { once: true }));
    value.open = false; await closed;
  }
  async function open(id = "new") {
    if (options.busy() || busy) return;
    if (!canManageConnections()) { openSidebar("connections", menu); return; }
    await closeDialog(hub); choose(id); dialog.open = true;
  }
  async function close() {
    keepDraft(); await closeDialog(dialog); await closeDialog(hub);
  }
  async function request<T>(action: string, data: object): Promise<T> {
    const version = identityVersion;
    const response = await studioFetch(`/api/geoportal/setup/${action}`, { method: "POST", cache: "no-store",
      signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": "application/json", "X-Studio-CSRF": studioSession().csrf || "" },
      body: JSON.stringify(data) });
    const result = await response.json();
    if (version !== identityVersion) throw new Error("The Studio account changed. Reopen connection setup.");
    if (!response.ok) throw new Error(result.error || `Connection setup failed (${response.status}).`);
    return result as T;
  }
  async function perform(work: () => Promise<void>) {
    if (busy || options.busy()) return;
    const version = identityVersion;
    busy = true; render();
    try { await work(); }
    catch (error) { if (version === identityVersion) notice(error instanceof Error ? error.message : "Connection setup failed.", true); }
    finally { busy = false; render(); }
  }
  const proposalName = element("proposal-name", "calcite-input"), proposalUrl = element("proposal-url", "calcite-input");
  const requestStatus = element("connection-request-status", "p"), requestsList = element("connection-request-list", "div");
  async function proposalAction(work: (version: number) => Promise<void>) {
    if (busy || options.busy()) return;
    busy = true; render(); requestStatus.textContent = "";
    const version = identityVersion;
    try { await work(version); }
    catch (error) {
      if (version === identityVersion) requestStatus.textContent = error instanceof Error ? error.message : "Connection request failed.";
    } finally { busy = false; render(); }
  }
  element("proposal-send", "calcite-button").addEventListener("click", () => void proposalAction(async version => {
    const response = await request<{ pending: boolean }>("request", { label: proposalName.value.trim(), target: proposalUrl.value.trim() });
    if (version !== identityVersion) return;
    if (!response.pending) throw new Error("The administrator queue did not confirm the request.");
    proposalName.value = proposalUrl.value = "";
    requestStatus.textContent = "Sent for administrator review. No connection or permissions were added.";
  }));
  async function showRequests(version: number, dismiss?: string) {
    const response = await request<{ requests: { id: string; label: string; username: string; target: string }[] }>(
      dismiss ? "dismiss-request" : "requests", dismiss ? { id: dismiss } : {});
    if (version !== identityVersion) return;
    requestsList.replaceChildren();
    requestStatus.textContent = `${response.requests.length} pending connection request(s).`;
    for (const entry of response.requests) {
      const description = document.createElement("p");
      description.textContent = `${entry.username} requested ${entry.label}: ${entry.target}`;
      const review = document.createElement("calcite-button"), remove = document.createElement("calcite-button");
      review.textContent = "Review request"; remove.textContent = "Dismiss"; remove.appearance = "transparent";
      review.addEventListener("click", async () => {
        if (busy || options.busy() || !canManageConnections()) return;
        await open();
        if (version !== identityVersion) return;
        name.value = entry.label; url.value = entry.target; method.value = "unsupported";
        portal.value = client.value = ""; consent.checked = false; render();
      });
      remove.addEventListener("click", () => void proposalAction(v => showRequests(v, entry.id)));
      requestsList.append(description, review, remove);
    }
  }
  element("connection-requests", "calcite-button").addEventListener("click", () => void proposalAction(version => showRequests(version)));
  dialog.addEventListener("calciteDialogOpen", () => void (async () => {
    if (!dialog.open || document.activeElement !== dialog && dialog.contains(document.activeElement)) return;
    await name.setFocus();
    if (dialog.open && name.matches(":focus-within")) form.scrollIntoView({ block: "start", behavior: "instant" });
  })());
  dialog.addEventListener("calciteDialogClose", () => { void menu.setFocus(); });
  element("connection-add", "calcite-button").addEventListener("click", () => { void open(); });
  element("connection-edit", "calcite-button").addEventListener("click", () => { void open(options.account().targetId); });
  element("connection-settings-back", "calcite-button").addEventListener("click", () => void (async () => {
    if (busy || options.busy()) return;
    await close(); openSidebar("connections", menu);
  })());
  url.addEventListener("calciteInputInput", () => {
    consent.checked = false; method.value = "unsupported"; client.value = ""; portal.value = ""; render();
  });
  for (const control of [name, portal, client]) control.addEventListener("calciteInputInput", () => { consent.checked = false; render(); });
  method.addEventListener("calciteComboboxChange", () => { consent.checked = false; render(); });
  consent.addEventListener("calciteCheckboxChange", render);
  discover.addEventListener("click", () => void perform(async () => {
    const found = await request<{ authentication: Authentication; message: string }>("discovery", {
      target: url.value.trim().replace(/\/+$/, ""), confirm: true
    });
    method.value = found.authentication.method;
    portal.value = found.authentication.portalUrl || ""; client.value = found.authentication.clientId || "";
    consent.checked = false; notice(found.message, found.authentication.method === "unsupported");
  }));
  reuse.addEventListener("click", () => {
    const session = studioSession();
    portal.value = session.portalUrl || ""; client.value = session.clientId || ""; consent.checked = false;
    notice("For the same ArcGIS provider and client, Studio reuses your signed-in account and separately checks Geoportal publishing permission. A separate OAuth sign-in requires the Geoportal redirect shown below.");
    render();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void perform(async () => {
      if (!canManageConnections() || !consent.checked) throw new Error("Studio administrator sign-in and trust confirmation are required.");
      const auth = selectedMethod();
      const data = { label: name.value.trim(), confirm: true, authentication: { method: auth,
        ...(auth.endsWith("-oauth") ? { clientId: client.value.trim() } : {}),
        ...(auth === "arcgis-oauth" ? { portalUrl: portal.value.trim().replace(/\/+$/, "") } : {}) } };
      const result = await request<{ targets: Destination[]; added?: string; updated?: string }>(
        editing === "new" ? "destinations" : "authentication",
        { ...data, ...(editing === "new" ? { target: url.value.trim().replace(/\/+$/, "") } : { id: editing }) });
      options.saved(result.targets, result.updated);
      const savedId = result.added || result.updated;
      if (!savedId) throw new Error("The server did not confirm which connection was saved.");
      drafts.delete(editing); drafts.delete(savedId); initialized = false; choose(savedId);
      test.textContent = "Use this Geoportal";
      notice("Connection settings saved. Choose Use this Geoportal to continue.", false, true);
    });
  });
  test.addEventListener("click", () => void perform(async () => {
    const id = editing;
    await close();
    options.test(id);
  }));
  document.addEventListener("studioIdentityChanged", () => {
    identityVersion++; requestsList.replaceChildren(); requestStatus.textContent = "";
    proposalName.value = proposalUrl.value = "";
    drafts.clear(); initialized = false; consent.checked = false;
    if (!studioSession().signedIn) { dialog.open = false; hub.open = false; }
    render();
  });
  document.addEventListener("studioWorkflowBusy", () => queueMicrotask(render));
  method.value = "unsupported"; render();
  return { open, close, refresh: render };
}

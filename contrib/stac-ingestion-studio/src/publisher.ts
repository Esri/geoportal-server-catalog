import { hasTechnicalMetadata, isObject, type JsonObject } from "./domain.ts";
import { studioFetch } from "./studio-api.ts";
import { geoportalConfiguration, invalidateGeoportalConfiguration } from "./geoportal-config.ts";
import { setupAutomation } from "./automation.ts";
import { setupApiPanel } from "./api-panel.ts";
import { openSidebar } from "./studio-sidebar.ts";
import { setupConnections, destinationOwner, type Destination } from "./connections.ts";
import { setupAdministrators } from "./administrators.ts";
import { setupAllSources } from "./all-sources.ts";
import { setupPublisherGroup } from "./publisher-group.ts";
import { setupSourceSettings } from "./source-setup.ts";
import { canManageConnections, studioSession } from "./studio-identity.ts";
import { copyResourceUrl } from "./resource-links.ts";
import { writeSourceThumbnail, type SourceThumbnailWrite } from "./source-client.ts";
import { logActivity, type ActivityLevel } from "./activity-log.ts";
type Session = { signedIn?: boolean; username?: string; csrf?: string; canManageDestinations?: boolean; message?: string; canReuseStudio?: boolean };
type Extent = { bbox: number[]; interval: (string | null)[] };
type Plan = { id: string; mode: "create" | "complete-empty" | "append"; workflow?: "direct"; assignOwner?: boolean; privateAssets?: number; canonicalAssets?: boolean; browserAssets?: boolean; assetGroups?: string[]; collectionId: string; itemCount: number; username: string; target: string;
  exceptions?: { id: string; error: string; canOverwrite: boolean; kind?: string; widenable?: boolean }[];
  widening?: { itemIds: string[]; from: Extent; to: Extent } };
type Widening = { state: "pending" | "unconfirmed" | "applied" | "refused"; itemIds: string[]; from?: Extent; to?: Extent; error?: string };
type Job = { id: string; target: string; collectionId: string; state: string; error?: string; publisher?: string;
  collectionCreated: boolean; collectionVerified: boolean; collectionReused?: boolean; collectionSubmitted?: boolean; widening?: Widening;
  collectionCheck?: { status: string; checkedAt: string; action: string };
  items: { id: string; created: boolean; submitted: boolean; verified: boolean; searchable: boolean; searchDifferences?: string[]; storedDifferences?: string[];
    updated?: boolean; overwrite?: boolean; error?: string; verificationError?: string;
    metadataViewsRequired?: boolean; xmlVerified?: boolean; htmlVerified?: boolean;
    ownerAssignmentAttempted?: boolean; ownerVerified?: boolean; ownerUnsupported?: boolean;
    previewPublicationAttempted?: boolean; publishedPreviews?: string[] }[] };
function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing publisher element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
class StudioRequestError extends Error {
  status: number;
  code: string | undefined;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
// One line each for the area and the dates, so a mistaken year or coordinate stands out before the collection changes.
function describeWidening({ from, to }: { from: Extent; to: Extent }) {
  const area = (box: number[]) => box.map(value => +value.toFixed(5)).join(", ");
  const time = (value: string | null | undefined) => value == null ? "open" : value.replace("T", " ").replace(/(?:\.0+)?Z$/, " UTC");
  const range = (interval: Extent["interval"]) => `${time(interval[0])} to ${time(interval[1])}`;
  const differs = (before: unknown[], after: unknown[]) => before.some((value, index) => value !== after[index]);
  return [
    differs(from.bbox, to.bbox) ? `Area (west, south, east, north): ${area(from.bbox)} → ${area(to.bbox)}` : "Area: unchanged",
    differs(from.interval, to.interval) ? `Dates: ${range(from.interval)} → ${range(to.interval)}` : "Dates: unchanged"
  ];
}
// A browser may break "2024-06-08" after a hyphen, so each timestamp is wrapped to stay on one line.
function wholeTimestamps(line: string) {
  return line.split(/(\d{4}-\d{2}-\d{2} [\d:.]+ UTC)/).map((part, index) => {
    if (index % 2 === 0) return part;
    const whole = document.createElement("span");
    whole.textContent = part;
    return whole;
  });
}
type NoticeExtras = { action?: { label: string; run: () => void }; log?: ActivityLevel | false; draftCheck?: boolean };
export function setupPublisher(options: {
  snapshot: () => { collectionId: string; items: JsonObject[]; excluded: { id: string; error: string }[]; sourceItems?: string[]; sourceThumbnailWrites?: SourceThumbnailWrite[]; canonicalAssets?: boolean; browserAssets?: boolean; assetGroups?: string[] };
  catalog: () => string;
  initializeCatalog: (value: string) => void;
  selectCatalog: (value: string) => void;
  ready: () => boolean;
  setBusy: (busy: boolean) => void;
  disablePrivateViewing: () => boolean;
}) {
  const connection = element("geoportal-connection", "calcite-dialog");
  const accountMenu = element("account-menu", "calcite-button");
  const connectionsMenu = element("connections-menu", "calcite-button");
  let accountTrigger = connectionsMenu;
  connection.focusTrapOptions = { initialFocus: false, returnFocusOnDeactivate: false };
  const destination = element("publisher-target", "calcite-combobox");
  const activeDestination = element("connection-active", "calcite-combobox");
  const recoveryDestination = element("publisher-recovery-target", "calcite-combobox");
  const login = element("publisher-login", "form");
  const username = element("publisher-username", "calcite-input");
  const password = element("publisher-password", "calcite-input");
  const rememberUsername = element("publisher-remember-username", "calcite-checkbox");
  const signIn = element("publisher-signin", "calcite-button");
  const signOut = element("publisher-signout", "calcite-button");
  const browserSignIn = element("publisher-browser-signin", "calcite-button");
  const browserCancel = element("publisher-browser-cancel", "calcite-button");
  const approval = element("publisher-approval", "calcite-dialog");
  approval.focusTrapOptions = { initialFocus: false, returnFocusOnDeactivate: false };
  const overwriteIds = new Set<string>();
  const sourceThumbnailConsent = element("publisher-source-thumbnail-consent", "calcite-checkbox");
  const sourceThumbnailConsentBlock = element("publisher-source-thumbnail-confirmation", "div");
  const widenBlock = element("publisher-widen", "div");
  const widenConsent = element("publisher-widen-consent", "calcite-checkbox");
  const publish = element("publisher-publish", "calcite-button");
  const publishOpen = element("publish-open", "calcite-button");
  const check = element("publisher-check", "calcite-button");
  const status = element("publisher-status", "calcite-notice");
  const historyList = element("publisher-history-list", "div");
  const historyMessage = element("publisher-history-message", "p");
  let historyOffset: number | null = null, historyContext = "";
  let configurationError = false, loadingConfiguration = false;
  let csrf = "", account = "", active = false, configured = false, plan: Plan | null = null;
  let sourceThumbnailWrites: SourceThumbnailWrite[] = [];
  let workflowBusy = false, returnAccountFocus = false;
  let destinations: Destination[] = [], destinationId = "", defaultDestinationId = "";
  let automationEnabled = false, automationSetup = false;
  let contextVersion = 0;
  let reviewVersion = 0;
  let publicationRequested = false;
  let checkingSession = false, sessionError = "", initializing = true;
  let receipt = "", storageError = "";
  let draftCheckFailed = false, statusAction: (() => void) | null = null;
  const loggedRunning = new Set<string>();
  let reportUrl: string | null = null;
  let browserFlow: { requestId?: string; popup: Window | null; cancelled: boolean } | null = null;
  // An item that is outside the collection's extent can be added only by widening; an own item there also needs replacing.
  const widenOffered = () => (plan?.widening?.itemIds ?? []).filter(id => !plan?.exceptions?.find(item => item.id === id)?.canOverwrite || overwriteIds.has(id));
  // A reviewed exception is skipped unless this approval brings it back, by replacing it or by widening the collection for it.
  const reinstated = () => {
    const widened = new Set(widenConsent.checked ? widenOffered() : []), offered = new Set(plan?.widening?.itemIds);
    return new Set((plan?.exceptions ?? []).filter(item => widened.has(item.id) || !offered.has(item.id) && overwriteIds.has(item.id)).map(item => item.id));
  };
  const selectedWrites = () => sourceThumbnailWrites.filter(write => !plan?.exceptions?.some(item => item.id === write.itemId) || reinstated().has(write.itemId));
  const publishableItemCount = () => plan ? plan.itemCount - (plan.exceptions?.length ?? 0) + reinstated().size : 0;
  const hasThumbnailConsent = () => !selectedWrites().length || sourceThumbnailConsent.checked;
  const selectedAuthentication = () => destinations.find(entry => entry.id === destinationId)?.authentication || { method: "basic" };
  const usesStudioAuthentication = () => {
    const auth = selectedAuthentication(), studio = studioSession();
    return auth.method === "arcgis-oauth" && auth.portalUrl === studio.portalUrl && auth.clientId === studio.clientId;
  };
  const connections = setupConnections({
    destinations: () => destinations, busy: () => active || workflowBusy,
    account: () => ({ targetId: destinationId, username: account }),
    saved: (updated, id) => {
      const firstDestination = !destinations.length;
      destinations = updated; invalidateGeoportalConfiguration(); renderDestinations();
      if (firstDestination && updated[0]) {
        options.initializeCatalog(`${updated[0].target}/stac`);
        syncCatalog();
      } else if (id === destinationId) {
        contextVersion++; account = ""; csrf = ""; plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
        checkingSession = false; sessionError = "";
        username.value = ""; password.value = ""; restoreUsername(); sessionChanged();
      }
      render();
    },
    test: id => {
      const target = destinations.find(entry => entry.id === id);
      if (target) {
        const same = id === destinationId;
        options.selectCatalog(`${target.target}/stac`); render(); connection.open = true;
        if (same) void refreshSession();
      }
    }
  });
  setupSourceSettings({
    destinations: () => destinations,
    account: () => ({ targetId: destinationId, username: account }),
    busy: () => active || workflowBusy
  });
  setupPublisherGroup();
  setupAdministrators();
  setupAllSources();
  function restoreReceipt() {
    try { receipt = sessionStorage.getItem(`studio-publish-receipt:${destinationId}`)
      || (destinationId === defaultDestinationId ? sessionStorage.getItem("studio-publish-receipt") : "") || ""; }
    catch {
      receipt = "";
      storageError = "This browser blocked receipt storage. Offline exports still work; enable site storage before importing.";
      notice(storageError, "warning");
    }
  }
  function usernameStorageKey() {
    const studio = studioSession();
    const selected = destinations.find(entry => entry.id === destinationId);
    if (!studio.signedIn || !studio.username || !studio.portalUrl || !selected
      || selectedAuthentication().method !== "basic") return undefined;
    return `studio-geoportal-username:${JSON.stringify([studio.portalUrl, studio.username, selected.id, selected.target])}`;
  }
  element("connection-copy-geoportal", "calcite-button").addEventListener("click", async () => {
    if (active || workflowBusy) return;
    const target = destinations.find(entry => entry.id === destinationId);
    if (!target) return;
    try { await copyResourceUrl(target.target + "/"); notice("Geoportal URL copied.", "success"); }
    catch (error) { notice(error instanceof Error ? error.message : "Geoportal URL could not be copied.", "warning"); }
  });
  function restoreUsername() {
    username.value = ""; rememberUsername.checked = false;
    const key = usernameStorageKey();
    if (!key) return;
    try {
      const saved = localStorage.getItem(key);
      if (saved === null) return;
      rememberUsername.checked = true;
      if (!saved.trim() || saved.length > 200) throw new Error("Invalid remembered username.");
      username.value = saved;
    } catch {
      notice("Saved usernames are unavailable. Enter your username manually; clear this site's saved data if the problem persists.", "warning", false);
    }
  }
  function saveUsername(key: string | undefined, value: string, remember: boolean) {
    if (!key || !remember) return "";
    try {
      if (!value.trim() || value.length > 200) throw new Error("Invalid remembered username.");
      localStorage.setItem(key, value);
      return "";
    } catch {
      return "Signed in, but the username could not be saved on this device.";
    }
  }

  function notice(text: string, kind: "info" | "warning" | "success" = "info", reveal = true, extras: NoticeExtras = {}) {
    if (text && extras.log !== false) logActivity(extras.log ?? kind, "Publish", text);
    const connectionStatus = element("connection-status", "calcite-notice");
    connectionStatus.hidden = !connection.open || !text;
    connectionStatus.kind = kind;
    element("connection-message", "span").textContent = text;
    if (connection.open && text) {
      if (reveal) requestAnimationFrame(() => connectionStatus.scrollIntoView({ block: "nearest", behavior: "instant" }));
      return;
    }
    status.hidden = !text;
    draftCheckFailed = extras.draftCheck === true;
    status.kind = kind;
    element("publisher-message", "span").textContent = text;
    statusAction = text && extras.action ? extras.action.run : null;
    const statusActionButton = element("publisher-status-action", "calcite-button");
    statusActionButton.hidden = !statusAction;
    statusActionButton.textContent = statusAction ? extras.action?.label || "" : "";
    if (text && reveal) requestAnimationFrame(() => status.scrollIntoView({ block: "nearest", behavior: "instant" }));
  }
  element("publisher-status-action", "calcite-button").addEventListener("click", () => statusAction?.());
  function render() {
    element("connection-account", "div").hidden = !configured || !destinations.length;
    accountMenu.disabled = active || workflowBusy || checkingSession;
    accountMenu.label = checkingSession ? "Checking Geoportal sign-in" : account ? `Geoportal account: ${account}`
      : sessionError ? "Retry Geoportal sign-in check" : "Sign in to Geoportal";
    element("account-label", "span").textContent = checkingSession ? "Checking sign-in..." : account ? `Signed in as ${account}` : sessionError ? "Retry sign-in check" : "Sign in to Geoportal";
    element("connection-account-status", "p").textContent = checkingSession ? "Checking this Geoportal's session..."
      : sessionError || (account ? "Verified Geoportal account" : "Not signed in to this Geoportal");
    element("connection-session-status", "p").textContent = checkingSession ? "Checking this Geoportal's session..." : sessionError;
    element("connection-session-status", "p").hidden = !checkingSession && !sessionError;
    element("connection-session-retry", "calcite-button").hidden = !sessionError;
    element("connection-session-retry", "calcite-button").disabled = checkingSession || active || workflowBusy;
    connection.heading = account ? `Geoportal: ${account}` : "Geoportal sign in";
    const publisher = element("metadata-publisher", "span");
    publisher.textContent = account ? `Publishing as ${account}` : "";
    publisher.hidden = !account;
    destination.hidden = !configured || !destinations.length;
    destination.disabled = active || workflowBusy;
    activeDestination.disabled = active || workflowBusy || !destinations.length;
    activeDestination.hidden = !destinations.length;
    const needsDestination = configured && !destinationId;
    element("publisher-recovery", "calcite-block").hidden = !needsDestination;
    element("publisher-connection-support", "div").hidden = !configurationError && !needsDestination;
    recoveryDestination.hidden = !destinations.length;
    recoveryDestination.disabled = active || workflowBusy;
    const recoveryConnections = element("publisher-recovery-connections", "calcite-button");
    recoveryConnections.disabled = active || workflowBusy;
    recoveryConnections.textContent = canManageConnections() ? "Manage connections" : "View connections";
    element("publisher-recovery-message", "p").textContent = destinations.length
      ? "This workspace's catalog URL does not match a configured Geoportal. Choose a destination to enable import, or keep exporting offline. No credentials have been sent to this URL."
      : canManageConnections()
        ? "Add a Geoportal connection to enable import. You can keep exporting offline without one."
        : "Your Studio administrator needs to add a Geoportal connection before import is available. You can keep exporting offline.";
    element("connections-empty", "p").hidden = !!destinations.length;
    element("connections-empty", "p").textContent = canManageConnections()
      ? "No Geoportal connections yet. Add one to get started."
      : "No Geoportal connections yet. Ask your Studio administrator to add one.";
    const selected = destinations.find(entry => entry.id === destinationId);
    for (const id of ["connection-open-geoportal", "resources-open-geoportal"]) {
      const link = element(id, "calcite-link");
      link.hidden = !selected;
      if (selected) link.href = selected.target + "/"; else link.removeAttribute("href");
    }
    element("connection-copy-geoportal", "calcite-button").disabled = active || workflowBusy || !selected;
    element("connection-account-destination", "p").textContent = selected ? `${selected.label} - ${selected.target}` : "Choose a Geoportal destination";
    element("connection-account-owner", "p").textContent = selected ? destinationOwner(selected) : "";
    if (selected) element("publisher-destination", "p").textContent = selected.target;
    element("publisher-selected-destination", "span").textContent = selected ? `Destination: ${selected.label}` : "Choose a Geoportal destination in Connections.";
    const auth = selectedAuthentication();
    const setup = element("publisher-setup", "calcite-button");
    setup.hidden = destinations.length > 0 && auth.method !== "unsupported";
    setup.textContent = canManageConnections()
      ? destinations.length ? "Set up this connection" : "Add a Geoportal"
      : "View connection setup";
    setup.disabled = active || workflowBusy;
    const signedOut = configured && !!destinationId && !account && !checkingSession && !sessionError;
    login.hidden = !signedOut || auth.method !== "basic";
    element("publisher-browser-login", "div").hidden = !signedOut || auth.method === "basic";
    browserSignIn.hidden = auth.method === "unsupported";
    browserSignIn.disabled = active || workflowBusy;
    browserSignIn.textContent = usesStudioAuthentication() ? "Connect with Studio account"
      : auth.method === "arcgis-oauth" ? "Continue with ArcGIS" : "Continue with Geoportal";
    browserSignIn.iconEnd = usesStudioAuthentication() ? undefined : "launch";
    browserCancel.hidden = !browserFlow;
    browserCancel.disabled = browserFlow?.cancelled === true;
    element("publisher-auth-help", "p").textContent = auth.method === "unsupported"
      ? "Sign-in setup is required for this connection."
      : browserFlow ? "Complete sign-in in the other tab, or cancel here if it was closed."
      : usesStudioAuthentication() ? "Uses your signed-in ArcGIS account. Geoportal publishing permission is checked separately."
      : `Sign in at ${auth.portalUrl || selected?.target || "the configured provider"}.`;
    const callback = element("publisher-callback", "p");
    callback.hidden = usesStudioAuthentication() || !auth.callbackUrl || !auth.method.endsWith("-oauth");
    callback.textContent = auth.callbackUrl ? `Studio redirect URL: ${auth.callbackUrl}` : "";
    element("publisher-account", "p").textContent = account ? `Signed in as ${account}` : "";
    signOut.hidden = !account;
    signOut.disabled = active || workflowBusy;
    signIn.disabled = active || workflowBusy || checkingSession || !!sessionError;
    username.disabled = active || workflowBusy;
    password.disabled = active || workflowBusy;
    rememberUsername.disabled = active || workflowBusy;
    if (!plan && approval.open) approval.open = false;
    const writeCount = selectedWrites().length;
    sourceThumbnailConsentBlock.hidden = !plan || !writeCount;
    element("publisher-write-consent-summary", "span").textContent =
      `I also authorize adding ${writeCount} missing thumbnail${writeCount === 1 ? "" : "s"} to source storage. Existing files will not be overwritten.`;
    sourceThumbnailConsent.disabled = active || workflowBusy;
    for (const box of element("publisher-exception-list", "ul").querySelectorAll("calcite-checkbox")) box.disabled = active || workflowBusy;
    const widenCount = widenOffered().length;
    if (!plan || !widenCount) widenConsent.checked = false;
    widenConsent.disabled = active || workflowBusy || !widenCount;
    element("publisher-widen-consent-summary", "span").textContent = !plan?.widening ? ""
      : widenCount ? `Widen ${plan.collectionId} to include ${widenCount} item${widenCount === 1 ? "" : "s"}`
        : "Widening is needed only for items you select for overwrite above";
    const count = publishableItemCount();
    publish.textContent = `${plan?.mode === "append" ? "Append" : "Publish"} ${count} item${count === 1 ? "" : "s"}`;
    publish.disabled = active || workflowBusy || !plan || !hasThumbnailConsent() || count < 1;
    element("publisher-cancel", "calcite-button").disabled = active || workflowBusy;
    check.hidden = !receipt || !account;
    check.disabled = active || workflowBusy;
    element("publisher-config-retry", "calcite-button").hidden = !configurationError;
    element("publisher-config-retry", "calcite-button").disabled = loadingConfiguration || active || workflowBusy;
    element("publisher-history", "calcite-block").hidden = !account || checkingSession;
    element("connections-import-history", "calcite-button").hidden = !account || checkingSession;
    element("connections-import-history", "calcite-button").disabled = active || workflowBusy;
    element("publisher-history-refresh", "calcite-button").disabled = active || workflowBusy;
    element("publisher-history-more", "calcite-button").disabled = active || workflowBusy;
    for (const button of historyList.querySelectorAll("calcite-button")) button.disabled = active || workflowBusy;
    const context = JSON.stringify([destinationId, account, studioSession().username, studioSession().portalUrl]);
    if (context !== historyContext) {
      historyContext = context; historyOffset = null; historyList.replaceChildren(); historyMessage.textContent = "";
      element("publisher-history-more", "calcite-button").hidden = true;
      element("publisher-history", "calcite-block").expanded = false;
      element("publisher-result", "div").hidden = true;
      if (reportUrl) { URL.revokeObjectURL(reportUrl); reportUrl = null; }
    }
    connections.refresh();
  }
  accountMenu.addEventListener("click", () => void (async () => {
    if (!destinationId) { openSidebar("connections"); return; }
    const sourceAction = element("source-next-step", "calcite-button");
    accountTrigger = sourceAction.matches(":focus-within") ? sourceAction : connectionsMenu;
    await connections.close();
    connection.open = true;
    void refreshSession();
  })());
  const recoveryConnections = element("publisher-recovery-connections", "calcite-button");
  recoveryConnections.addEventListener("click", () => openSidebar("connections", recoveryConnections));
  element("connection-session-retry", "calcite-button").addEventListener("click", () => { void refreshSession(); });
  element("publisher-setup", "calcite-button").addEventListener("click", () => void (async () => {
    const closed = new Promise<void>(resolve => connection.addEventListener("calciteDialogClose", () => resolve(), { once: true }));
    connection.open = false; await closed; connections.open(destinationId || "new");
  })());
  connection.addEventListener("calciteDialogOpen", () => {
    if (!connection.open) return;
    element("connection-status", "calcite-notice").hidden = true;
    if (document.activeElement !== connection && connection.contains(document.activeElement)) return;
    if (account) void signOut.setFocus();
    else if (destinationId && selectedAuthentication().method === "basic") void username.setFocus();
    else if (destinationId && selectedAuthentication().method !== "unsupported") void browserSignIn.setFocus();
    else void destination.setFocus();
  });
  connection.addEventListener("calciteDialogBeforeClose", () => {
    if (!account) publicationRequested = false;
  });
  connection.addEventListener("calciteDialogClose", () => {
    password.value = "";
    if (browserFlow) browserFlow.cancelled = true;
    if (active) returnAccountFocus = true;
    else void (accountTrigger.hidden ? connectionsMenu : accountTrigger).setFocus();
  });
  function sessionChanged() {
    document.dispatchEvent(new CustomEvent("studioGeoportalSessionChanged",
      { detail: { targetId: destinationId, signedIn: !checkingSession && !!account } }));
  }
  function renderDestinations() {
    for (const picker of [destination, activeDestination, recoveryDestination]) {
      picker.replaceChildren(...destinations.map(entry => {
        const option = document.createElement("calcite-combobox-item");
        option.value = entry.id; option.heading = entry.label; option.description = entry.target;
        option.selected = entry.id === destinationId;
        return option;
      }));
      picker.value = destinationId;
    }
  }
  async function request<T>(path: string, data?: unknown): Promise<T> {
    if (path === "config") return await geoportalConfiguration() as T;
    if (path !== "config" && !destinationId) throw new Error("Choose an approved Geoportal destination.");
    const requestDestination = destinationId;
    const requestVersion = contextVersion;
    const endpoint = path === "config" ? "config" : `${encodeURIComponent(requestDestination)}/${path}`;
    const response = await studioFetch(`/api/geoportal/${endpoint}`, {
      method: data === undefined ? "GET" : "POST", credentials: "same-origin",
      ...(path === "studio-session" ? { signal: AbortSignal.timeout(60000) }
        : path.startsWith("oauth-") || path === "session" || path.startsWith("jobs?") ? { signal: AbortSignal.timeout(20000) } : {}),
      headers: data === undefined ? {} : { "Content-Type": "application/json", "X-Studio-CSRF": path === "studio-session" ? studioSession().csrf || "" : csrf },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    const result: unknown = await response.json();
    if (requestDestination !== destinationId || requestVersion !== contextVersion)
      throw new Error("The active Geoportal changed. The previous response was not applied.");
    if (!response.ok) {
      if (response.status === 401 && requestDestination === destinationId && requestVersion === contextVersion) {
        csrf = ""; account = "";
        plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
        sessionChanged();
      }
      throw new StudioRequestError(isObject(result) && typeof result.error === "string" ? result.error : `Studio request failed (${response.status}).`,
        response.status, isObject(result) && typeof result.code === "string" ? result.code : undefined);
    }
    return result as T;
  }
  function syncCatalog() {
    if (!configured || !destinations.length) return;
    const root = options.catalog().replace(/\/+$/, "");
    const selected = destinations.find(entry => `${entry.target}/stac` === root);
    if ((selected?.id || "") !== destinationId) {
      contextVersion++;
      account = ""; csrf = ""; plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
      sessionError = ""; checkingSession = false;
      username.value = ""; password.value = "";
      destinationId = selected?.id || "";
      sessionChanged();
      if (selected) notice("", "info", false);
      element("publisher-result", "div").hidden = true;
      if (reportUrl) { URL.revokeObjectURL(reportUrl); reportUrl = null; }
      restoreReceipt();
      restoreUsername();
      if (!initializing && selected) void refreshSession();
    }
    destination.value = destinationId;
    activeDestination.value = destinationId;
    recoveryDestination.value = destinationId;
    if (!selected) {
      element("publisher-destination", "p").textContent = options.catalog();
      notice("Import needs a configured Geoportal. Choose a publishing destination below; offline exports remain available.", "info", false);
    }
  }
  async function refreshSession(resumePending = false) {
    const requestedDestination = destinationId, context = contextVersion;
    if (!requestedDestination || !studioSession().signedIn || active) return;
    if (workflowBusy) {
      await new Promise<void>(resolve => {
        function onIdle(event: Event) {
          if (!(event instanceof CustomEvent) || event.detail !== false) return;
          document.removeEventListener("studioWorkflowBusy", onIdle);
          resolve();
        }
        document.addEventListener("studioWorkflowBusy", onIdle);
      });
      if (requestedDestination !== destinationId || context !== contextVersion || !studioSession().signedIn || active) return;
    }
    const version = ++contextVersion, target = destinationId;
    checkingSession = true; sessionError = ""; account = ""; csrf = "";
    plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = []; render();
    try {
      let session = await request<Session>("session");
      if (version !== contextVersion || target !== destinationId) return;
      if (!isObject(session)) throw new Error("Geoportal returned an invalid session status. Check sign-in again.");
      if (session.signedIn === false && session.canReuseStudio === true)
        session = await request<Session>("studio-session", {});
      if (version !== contextVersion || target !== destinationId) return;
      if (session.signedIn === true) {
        if (typeof session.username !== "string" || !session.username.trim() || typeof session.csrf !== "string" || !session.csrf)
          throw new Error("Geoportal returned an incomplete session. Check sign-in again.");
        account = session.username; csrf = session.csrf;
      } else if (session.signedIn !== false) throw new Error("Geoportal returned an invalid session status. Check sign-in again.");
      if (session.message) notice(session.message, "warning", false);
      checkingSession = false; sessionChanged();
      if (resumePending && !account && selectedAuthentication().method.endsWith("-oauth")) {
        const pending = await request<{ pending: boolean; requestId?: string }>("oauth-pending");
        if (version !== contextVersion) return;
        if (pending.pending && pending.requestId) {
          checkingSession = false;
          connection.open = true;
          const flow = { popup: null, requestId: pending.requestId, cancelled: false };
          browserFlow = flow;
          await perform(() => followBrowserSignIn(flow));
        }
      }
    } catch (error) {
      if (version !== contextVersion || target !== destinationId) return;
      account = ""; csrf = "";
      sessionError = error instanceof Error ? error.message : "Geoportal session could not be checked.";
    } finally {
      if (version === contextVersion && target === destinationId) {
        checkingSession = false; render();
        if (connection.open && !active && !sessionError && !destination.open) {
          if (account) void signOut.setFocus();
          else if (selectedAuthentication().method === "basic") void username.setFocus();
          else if (selectedAuthentication().method !== "unsupported") void browserSignIn.setFocus();
        }
        continuePublication();
      }
    }
  }
  async function perform(action: () => Promise<void>, draftCheck = false) {
    if (active || workflowBusy) return;
    active = true;
    options.setBusy(true);
    render();
    if (storageError) notice(storageError, "warning");
    try { await action(); }
    catch (error) {
      const recover = error instanceof StudioRequestError && error.code === "private_viewing";
      notice(error instanceof Error ? error.message : "Import could not be completed. Your draft is unchanged.", "warning", true, {
        log: "error", draftCheck,
        ...(recover ? { action: { label: "Use original links", run: () => void perform(async () => {
          if (!options.disablePrivateViewing()) throw new Error("Private viewing is already off for this batch.");
          await reviewBatch();
        }, true) } } : {})
      });
    }
    finally {
      active = false; publishOpen.loading = false; options.setBusy(false); render();
      if (returnAccountFocus) {
        returnAccountFocus = false;
        await (accountTrigger.checkVisibility() ? accountTrigger : connectionsMenu).setFocus();
      }
      continuePublication();
    }
  }
  async function acceptSession(session: Session) {
    if (!session.username || !session.csrf) throw new Error("Studio did not verify a usable Geoportal session.");
    account = session.username; csrf = session.csrf;
    logActivity("success", "Account", `Signed in to Geoportal as ${session.username}.`);
    if (connection.open) {
      const closed = new Promise<void>(resolve => connection.addEventListener("calciteDialogClose", () => resolve(), { once: true }));
      connection.open = false;
      await closed;
    }
    sessionChanged();
    notice("");
    if (receipt) await watch(await request<Job>(`job?id=${encodeURIComponent(receipt)}`));
  }
  async function followBrowserSignIn(flow: NonNullable<typeof browserFlow>) {
    try {
      if (!flow.requestId) {
        const result = await request<{ requestId: string; authorizeUrl: string }>("oauth-start", {});
        flow.requestId = result.requestId;
        const url = new URL(result.authorizeUrl);
        const auth = selectedAuthentication();
        const selected = destinations.find(entry => entry.id === destinationId);
        const expected = auth.method === "arcgis-oauth" ? `${auth.portalUrl}/sharing/rest/oauth2/authorize` : `${selected?.target}/oauth2/authorize`;
        if (url.origin + url.pathname !== expected || url.protocol !== "https:" || url.username || url.password)
          throw new Error("Studio returned an unexpected sign-in destination. No browser navigation was made.");
        if (!flow.cancelled && flow.popup) flow.popup.location.replace(url.href);
      }
      render();
      while (!flow.cancelled) {
        const result = await request<Session & { pending?: boolean }>("oauth-status", { requestId: flow.requestId });
        if (result.signedIn) {
          flow.requestId = undefined;
          if (flow.cancelled) {
            csrf = result.csrf || "";
            await request("logout", {});
            csrf = "";
            notice("Browser sign-in cancelled and the new Studio session revoked. Your draft is unchanged.");
            return;
          }
          flow.popup?.close();
          browserFlow = null;
          await acceptSession(result);
          return;
        }
        if (result.pending !== true) throw new Error("Studio returned an invalid browser sign-in status.");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      await request("oauth-cancel", { requestId: flow.requestId });
      notice("Browser sign-in cancelled. Your draft is unchanged.");
    } catch (error) {
      if (flow.requestId) {
        try { await request("oauth-cancel", { requestId: flow.requestId }); }
        catch {
          throw new Error(`${error instanceof Error ? error.message : "Browser sign-in failed."} Sign-in cleanup was not confirmed. Save your draft and reload to check the Studio account before retrying. Pending requests expire within five minutes.`);
        }
      }
      throw error;
    } finally {
      flow.popup?.close();
      if (browserFlow === flow) browserFlow = null;
    }
  }
  browserSignIn.addEventListener("click", () => {
    if (active || workflowBusy) return;
    if (usesStudioAuthentication()) {
      void perform(async () => { await acceptSession(await request<Session>("studio-session", {})); });
      return;
    }
    const popup = window.open("about:blank", "_blank");
    if (!popup) { notice("Allow a sign-in tab for Studio, then try again. Your draft is unchanged.", "warning"); return; }
    popup.opener = null;
    browserFlow = { popup, cancelled: false };
    const flow = browserFlow;
    void perform(() => followBrowserSignIn(flow));
  });
  browserCancel.addEventListener("click", () => {
    if (browserFlow) { browserFlow.cancelled = true; browserFlow.popup?.close(); render(); }
  });
  function showJob(job: Job) {
    const viewsVerified = (item: Job["items"][number]) => !item.metadataViewsRequired || item.xmlVerified && item.htmlVerified;
    const fullyVerified = (item: Job["items"][number]) => !item.verificationError && (!item.overwrite || item.updated) && item.verified && item.searchable && !item.searchDifferences?.length && viewsVerified(item);
    const verified = job.items.filter(fullyVerified).length;
    const created = job.items.filter(item => item.created || item.updated).length;
    const counts = `${created} of ${job.items.length} accepted, ${verified} verified.`;
    const widening = job.widening;
    const wideningCount = widening ? `${widening.itemIds.length} item${widening.itemIds.length === 1 ? "" : "s"}` : "";
    const wideningNote = !widening ? ""
      : widening.state === "applied" && widening.from && widening.to
        ? `${job.collectionId} was widened to include ${wideningCount} and verified in Geoportal. ${describeWidening({ from: widening.from, to: widening.to }).join(". ")}.`
        : widening.state === "refused" ? `${job.collectionId} was not widened. ${widening.error ?? ""}`.trim()
          : job.state === "running" ? `Widening ${job.collectionId} first.`
            : widening.state === "unconfirmed" ? `${job.collectionId} may have been widened, but Studio could not confirm it. Check the collection in Geoportal before trying again.`
              : `${job.collectionId}'s area and dates were not changed.`;
    const collectionStatus = job.collectionCreated ? "Collection created."
      : job.collectionReused ? `Existing collection ${widening?.state === "applied" ? "reused" : "retained"}.`
        : job.collectionSubmitted ? "Collection submission outcome is uncertain. Use Check result (no writes) before starting another plan."
          : "Collection was not submitted.";
    const searchPresentation = new Set(["datetime", "stac_extensions"]);
    const storedOnly = job.state === "unverified" && job.items.length > 0 && job.items.every(item => item.created && item.verified
      && item.searchable && viewsVerified(item) && item.searchDifferences?.length
      && item.searchDifferences.every(field => searchPresentation.has(field)));
    const outcomeMessage = storedOnly
      ? `Imported ${job.items.length} items into ${job.collectionId}. Geoportal search shows its own index date and extensions.`
      : job.state === "completed"
      ? `Imported ${job.collectionId}: ${verified} of ${job.items.length} imagery items verified in Geoportal search. Imagery file access was not checked.`
      : job.state === "running"
        ? `Importing ${job.collectionId}: ${created} of ${job.items.length} items accepted. You can leave this panel; the server continues.`
        : job.collectionCheck ? `${job.collectionCheck.action} ${counts}`
          : `${job.error || "Import stopped."} ${collectionStatus} ${counts}`;
    const message = [outcomeMessage, wideningNote].filter(Boolean).join(" ");
    const kind = storedOnly || job.state === "completed" ? "success" : job.state === "running" ? "info" : "warning";
    if (job.state === "running" && !loggedRunning.has(job.id)) {
      loggedRunning.add(job.id);
      logActivity("info", "Publish", `Importing ${job.items.length} item${job.items.length === 1 ? "" : "s"} into ${job.collectionId}. The server continues if you leave this page.`);
    }
    notice(message, kind, false, { log: job.state === "running" ? false : undefined });
    const outcome = element("publisher-outcome", "calcite-notice");
    outcome.kind = kind;
    outcome.open = true;
    outcome.icon = kind === "success" ? "check-circle" : kind === "warning" ? "exclamation-mark-triangle" : "information";
    element("publisher-outcome-title", "span").textContent = job.state === "completed"
      ? "Publication complete" : storedOnly ? "Items stored; search presentation differs"
        : job.state === "running" ? "Publication in progress"
          : job.collectionCheck ? `Collection check: ${job.collectionId}` : "Publication incomplete";
    element("publisher-outcome-message", "span").textContent = message;
    element("publisher-history-support", "div").hidden = false;
    const result = element("publisher-result", "div");
    result.hidden = false;
    if (job.state !== "running") requestAnimationFrame(() => {
      if (outcome.checkVisibility()) outcome.scrollIntoView({ block: "center", behavior: "instant" });
    });
    element("publisher-receipt-id", "p").textContent = `Collection: ${job.collectionId}. ${job.publisher ? `Publisher: ${job.publisher}. ` : ""}Receipt: ${job.id}`;
    const originalError = element("publisher-receipt-error", "p");
    originalError.hidden = !job.collectionCheck || !job.error;
    originalError.textContent = originalError.hidden ? "" : `Original submission error: ${job.error}`;
    const list = element("publisher-results", "ul");
    const rows = job.state === "partial" || job.state === "unverified" ? job.items.filter(item => !fullyVerified(item)) : job.items;
    if (rows.some(item => item.error || item.verificationError)) element("publisher-item-results", "calcite-block").expanded = true;
    list.replaceChildren(...rows.map(item => {
      const li = document.createElement("li");
      li.textContent = `${item.id}: ${item.verificationError || item.error || (item.storedDifferences?.length ? `stored metadata differs: ${item.storedDifferences.join(", ")}`
        : item.created && !viewsVerified(item)
        ? `stored; XML ${item.xmlVerified ? "verified" : "unverified"}, HTML ${item.htmlVerified ? "verified" : "unverified"}`
        : item.searchDifferences?.length ? `stored and searchable; search differs: ${item.searchDifferences.join(", ")}`
        : item.verified && item.searchable ? "verified and searchable"
        : item.created || item.updated ? "accepted; verification pending" : item.submitted ? "submitted; outcome uncertain" : "not submitted")}`;
      if (item.previewPublicationAttempted)
        li.textContent += item.publishedPreviews?.length ? "; generated preview published" : "; preview publication attempted; it may be publicly readable";
      if (item.ownerVerified) li.textContent += "; publisher ownership verified";
      else if (item.ownerUnsupported) li.textContent += "; this Geoportal does not support owner reassignment, so Geoportal's default owner was kept";
      else if (item.ownerAssignmentAttempted) li.textContent += "; ownership assignment attempted but not verified; Check result will not retry it";
      return li;
    }));
    const link = element("publisher-open-catalog", "calcite-link");
    link.href = job.target + "/";
    link.hidden = job.state !== "completed";
    if (reportUrl) URL.revokeObjectURL(reportUrl);
    reportUrl = URL.createObjectURL(new Blob([JSON.stringify(job, null, 2)], { type: "application/json" }));
    const download = element("publisher-receipt", "calcite-button");
    download.href = reportUrl;
    download.download = `${job.collectionId}-import-receipt.json`;
  }
  async function watch(job: Job) {
    showJob(job);
    // Observe the existing job only; polling never resubmits a publication.
    while (job.state === "running") {
      await new Promise(resolve => setTimeout(resolve, 1200));
      job = await request<Job>(`job?id=${encodeURIComponent(job.id)}`);
      showJob(job);
    }
  }
  function continuePublication() {
    if (!publicationRequested || active || workflowBusy || checkingSession || loadingConfiguration || connection.open) return;
    if (!options.ready() || !studioSession().signedIn) { publicationRequested = false; return; }
    if (configured && !destinationId) {
      publicationRequested = false;
      element("publisher-recovery", "calcite-block").scrollIntoView({ block: "start", behavior: "instant" });
      if (destinations.length) void recoveryDestination.setFocus();
      else void element("publisher-recovery-connections", "calcite-button").setFocus();
      return;
    }
    if (!configured) {
      publicationRequested = false;
      notice("Geoportal publishing is unavailable. You can still download the catalog ZIP.", "warning");
      return;
    }
    if (!account) {
      accountTrigger = publishOpen;
      connection.open = true;
      return;
    }
    publicationRequested = false;
    void perform(reviewBatch, true);
  }
  publishOpen.addEventListener("click", () => {
    if (active || workflowBusy || plan || !options.ready()) return;
    publicationRequested = true;
    continuePublication();
  });
  for (const event of ["studioDraftChanged", "studioDestinationChanged", "studioIdentityChanged", "studioGeoportalSessionExpired"])
    document.addEventListener(event, () => { reviewVersion++; publicationRequested = false; });
  for (const picker of [destination, activeDestination, recoveryDestination]) picker.addEventListener("calciteComboboxChange", async () => {
    if (active || workflowBusy) { picker.value = destinationId; return; }
    const value = typeof picker.value === "string" ? picker.value : picker.value[0];
    if (!destinations.some(entry => entry.id === value)) {
      picker.value = destinationId;
      notice("Choose an approved Geoportal destination.", "warning"); return;
    }
    const selected = destinations.find(entry => entry.id === value);
    if (selected) {
      if (picker === recoveryDestination && picker.open) {
        const closed = new Promise<void>(resolve => picker.addEventListener("calciteComboboxClose", () => resolve(), { once: true }));
        picker.open = false;
        await closed;
        if (active || workflowBusy) { picker.value = destinationId; return; }
      }
      const same = selected.id === destinationId;
      options.selectCatalog(`${selected.target}/stac`);
      if (picker === recoveryDestination)
        notice(`Publishing to ${selected.label || selected.target}. You'll sign in when you import.`, "info");
      if (same) void refreshSession();
    }
  });
  login.addEventListener("submit", event => {
    event.preventDefault();
    void perform(async () => {
      contextVersion++;
      const credentials = { username: username.value, password: password.value };
      const rememberedKey = usernameStorageKey(), remember = rememberUsername.checked;
      password.value = "";
      let result: Session;
      try {
        result = await request<Session>("login", credentials);
      } finally { credentials.password = ""; }
      await acceptSession(result);
      if (rememberedKey === usernameStorageKey()) {
        const warning = saveUsername(rememberedKey, result.username || "", remember);
        if (warning) notice(warning, "warning");
      }
    });
  });
  rememberUsername.addEventListener("calciteCheckboxChange", () => {
    if (rememberUsername.checked) return;
    const key = usernameStorageKey();
    if (!key) return;
    try { localStorage.removeItem(key); notice("Remembered username removed.", "success"); }
    catch {
      rememberUsername.checked = true;
      notice("The saved username could not be removed. Allow site storage or clear it in your browser settings.", "warning");
    }
  });
  signOut.addEventListener("click", () => void perform(async () => {
    contextVersion++;
    await request("logout", {});
    account = ""; csrf = ""; plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = []; username.value = ""; password.value = "";
    sessionChanged();
    notice("Disconnected from Geoportal. Your Studio sign-in is unchanged; your organization may still be signed in. Your draft and saved import receipt are unchanged.");
    restoreUsername();
  }));
  document.addEventListener("studioWorkflowBusy", event => {
    workflowBusy = (event as CustomEvent<boolean>).detail;
    render();
    continuePublication();
  });
  document.addEventListener("studioGeoportalSessionExpired", event => {
    if ((event as CustomEvent<string>).detail !== destinationId) return;
    contextVersion++; checkingSession = false; sessionError = "";
    account = ""; csrf = ""; plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
    sessionChanged();
    notice("Geoportal sign-in expired. Open Connections to reconnect.", "warning");
    render();
  });
  document.addEventListener("studioIdentityChanged", () => {
    contextVersion++; account = ""; csrf = ""; plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
    checkingSession = false; sessionError = "";
    username.value = ""; password.value = "";
    if (browserFlow) browserFlow.cancelled = true;
    connection.open = false;
    sessionChanged(); render();
    restoreUsername();
    if (studioSession().signedIn) void refreshSession();
  });
  async function reviewBatch(note = "") {
    overwriteIds.clear();
    plan = null; sourceThumbnailConsent.checked = false; widenConsent.checked = false; sourceThumbnailWrites = [];
    publishOpen.loading = true;
    notice("Checking permissions and IDs. Nothing is published yet.", "info", false);
    const snapshot = options.snapshot();
    const version = reviewVersion;
    sourceThumbnailWrites = snapshot.sourceThumbnailWrites || [];
    const checkPlan = (collectionAction: "append" | "detect") => request<Plan>("plan", {
      collectionId: snapshot.collectionId, collectionAction, individual: true,
      items: snapshot.items, sourceItems: snapshot.sourceItems || [], assignOwner: true,
      canonicalAssets: snapshot.canonicalAssets === true, browserAssets: snapshot.browserAssets === true,
      assetGroups: snapshot.browserAssets ? snapshot.assetGroups || [] : []
    });
    let append = false, checked: Plan;
    try {
      checked = await checkPlan("detect");
    } catch (error) {
      if (version !== reviewVersion) throw new Error("The draft or account changed. Review the current batch again.");
      if (!(error instanceof StudioRequestError) || error.status !== 409 || error.code !== "collection_exists") throw error;
      append = true;
      checked = await checkPlan("append");
    }
    if (version !== reviewVersion) throw new Error("The draft or account changed. Review the current batch again.");
    if (append ? checked.mode !== "append" : checked.mode !== "create" && checked.mode !== "complete-empty") {
      throw new Error("The returned collection action does not match your review. Nothing was published.");
    }
    plan = checked;
    const missingTechnical = snapshot.items.filter(item => !hasTechnicalMetadata(item.properties, item.assets)).length;
    const itemCount = `${plan.itemCount} item${plan.itemCount === 1 ? "" : "s"}`;
    element("publisher-metadata-warning", "calcite-notice").hidden = missingTechnical === 0;
    element("publisher-metadata-message", "span").textContent =
      `${missingTechnical} of ${snapshot.items.length} items lack technical metadata. Publishing does not reread imagery; re-extract in Sources to add it.`;
    element("publisher-access-warning", "span").textContent = plan.privateAssets
      ? "Metadata and previews may be public. Protected assets open only for the reviewed viewer policy, after Geoportal sign-in."
      : "Metadata, links and previews may be public. Assets keep their original links, and private storage may not open for Geoportal viewers.";
    const collectionAction = plan.mode === "append" ? "Append to the existing collection without changing its definition."
      : plan.mode === "complete-empty" ? "Add to the matching empty collection." : "Create a new collection.";
    const groupCount = plan.assetGroups?.length || 0;
    const studio = studioSession();
    const requestedBy = studio.username ? `${studio.username}${studio.role ? ` (${studio.role})` : ""}` : "";
    element("publisher-plan", "p").textContent = note
      + `${plan.username} → ${destinations.find(destination => destination.id === destinationId)?.label || plan.target}${studio.username && studio.username !== plan.username ? ` (requested by Studio account ${studio.username})` : ""}. ${itemCount} in ${plan.collectionId}. `
      + collectionAction
      + (snapshot.excluded.length ? ` ${snapshot.excluded.length} incomplete ${snapshot.excluded.length === 1 ? "draft stays" : "drafts stay"} in Review and will not be sent.` : "")
      + (plan.privateAssets ? ` Private assets: publisher${groupCount ? ` and ${groupCount} selected group${groupCount === 1 ? "" : "s"}` : " only"}.` : "");
    const exceptions = [...snapshot.excluded.map(item => ({ ...item, canOverwrite: false })), ...(plan.exceptions || [])];
    const widenable = new Set(plan.widening?.itemIds);
    const advice = (item: { id: string; canOverwrite: boolean }) => widenable.has(item.id)
      ? item.canOverwrite ? "Skipped unless you correct the item, or select it below and widen the collection"
        : "Skipped unless you widen the collection below or correct the item"
      : `Skipped unless corrected${item.canOverwrite ? " or selected below" : ""}`;
    element("publisher-exceptions", "div").hidden = !exceptions.length;
    element("publisher-exception-list", "ul").replaceChildren(...exceptions.map(item => {
      const row = document.createElement("li");
      row.textContent = `${item.id}: ${item.error} ${advice(item)}.`;
      if (item.canOverwrite) {
        const label = document.createElement("calcite-label"), box = document.createElement("calcite-checkbox");
        label.layout = "inline"; box.scale = "l";
        box.addEventListener("calciteCheckboxChange", () => {
          if (box.checked) overwriteIds.add(item.id); else overwriteIds.delete(item.id);
          sourceThumbnailConsent.checked = false; render();
        });
        label.append(box, `Overwrite ${item.id}`); row.append(label);
      }
      return row;
    }));
    const widening = plan.widening;
    widenBlock.hidden = !widening;
    if (widening) {
      const itemWord = widening.itemIds.length === 1 ? "item is" : "items are";
      element("publisher-widen-summary", "p").textContent =
        `${widening.itemIds.length} ${itemWord} outside the current area or dates of ${plan.collectionId}. Ticking the box below widens only the collection's area and date range, for everyone who uses it, then publishes in the same step. The change shown is the most it can grow, and covers only the items actually published. Existing items are not changed. If an item's location or date is a mistake, correct the item instead.`;
      element("publisher-widen-change", "p").replaceChildren(
        ...describeWidening(widening).flatMap((line, index) => [...(index ? ["\n"] : []), ...wholeTimestamps(line)]));
    }
    element("publisher-plan-details", "p").textContent =
      `Geoportal account: ${plan.username} on ${plan.target}\n`
      + (requestedBy ? `Requested by Studio account: ${requestedBy}\n` : "")
      + `Collection: ${plan.collectionId} · ${itemCount}\n`
      + collectionAction
      + " Includes STAC and ISO 19139 XML."
      + (plan.privateAssets ? `\n${plan.privateAssets} private asset links require verified ArcGIS sign-in. Access: Studio publisher${plan.assetGroups?.length ? ` and ${plan.assetGroups.length} selected ArcGIS group(s): ${plan.assetGroups.join(", ")}` : " only"}. Storage stays private; no imagery service.` : "")
      + (sourceThumbnailWrites.length
        ? "\nOnly selected items can add generated thumbnails to source storage, using create-only writes."
        : "")
      + (plan.canonicalAssets
        ? "\nArcGIS Pro mode: all canonical asset URLs remain unchanged. Pro users configure their own .acs connection for private cloud storage."
        : plan.browserAssets ? "\nConnected private source assets use the authenticated Studio gateway."
          : "\nSource-preserved asset links remain direct.")
      + (plan.privateAssets ? "\nAssets outside your connected sources keep their own storage permissions." : "")
      + "\nGeoportal browser asset access is separate and has not been verified."
      + "\nOriginal imagery stays in place; no usage rights are granted."
      + (plan.assignOwner ? `\nAssign newly created, unowned items to ${plan.username} through Geoportal's ownership API. Existing items are never reassigned.` : "");
    approval.heading = plan.mode === "append" ? "Append to existing collection?" : "Confirm publication";
    logActivity("info", "Publish", `Checked ${itemCount} for ${plan.collectionId}. ${collectionAction} Nothing has been published yet.`);
    notice("");
    approval.open = true;
  }
  approval.addEventListener("calciteDialogOpen", () => {
    if (approval.open) element("publisher-plan", "p").focus();
  });
  sourceThumbnailConsent.addEventListener("calciteCheckboxChange", render);
  widenConsent.addEventListener("calciteCheckboxChange", render);
  element("publisher-cancel", "calcite-button").addEventListener("click", () => { approval.open = false; });
  approval.addEventListener("calciteDialogBeforeClose", () => {
    if (!plan) return;
    plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = [];
    notice("Publication cancelled. Your draft is unchanged.", "info", false);
    render();
  });
  approval.addEventListener("calciteDialogClose", () => {
    if (!approval.open && !active && publishOpen.checkVisibility()) void publishOpen.setFocus();
  });
  publish.addEventListener("click", () => void perform(async () => {
    if (!plan || !approval.open) throw new Error("Prepare the publication before confirming.");
    const confirmed = plan;
    if (publishableItemCount() < 1) throw new Error("No eligible items are selected for publication.");
    if (!hasThumbnailConsent()) throw new Error("Authorize source thumbnail writes before publishing.");
    // Read before the review is cleared: the widening consent belongs to this approval only.
    const widened = widenConsent.checked ? widenOffered() : [], offered = new Set(confirmed.widening?.itemIds);
    const version = reviewVersion, context = contextVersion;
    const writes = selectedWrites(), failedThumbnailIds: string[] = [];
    plan = null; sourceThumbnailConsent.checked = false; widenConsent.checked = false; sourceThumbnailWrites = []; render();
    const unchanged = () => version === reviewVersion && context === contextVersion;
    if (writes.length) notice("Adding missing thumbnails to their source storage. Existing objects are not overwritten.", "info");
    for (const write of writes) {
      if (!unchanged()) throw new Error("The review changed. No further thumbnails or catalog records were submitted.");
      try { await writeSourceThumbnail(write); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        failedThumbnailIds.push(write.itemId);
        logActivity("error", "Publish", `${write.itemId}: ${error.message}`);
      }
    }
    if (!unchanged()) throw new Error("The review changed during thumbnail preparation. No catalog import was submitted.");
    const planId = confirmed.id;
    try { sessionStorage.setItem(`studio-publish-receipt:${destinationId}`, planId); }
    catch { throw new Error("Studio could not save the receipt ID in this browser. No catalog import was submitted. Allow session storage and review again."); }
    receipt = planId;
    notice("Submitting this import once. If the connection is interrupted, use Check result; do not repeat it.");
    // Replacing an item that sits outside the collection's extent is part of widening it, so it is sent only with that consent.
    const widenedIds = widened.filter(id => !failedThumbnailIds.includes(id));
    const replacements = [...overwriteIds].filter(id => widenedIds.length || !offered.has(id));
    await watch(await request<Job>("publish", { planId, confirm: true, ...(replacements.length ? { overwriteIds: replacements } : {}),
      ...(widenedIds.length ? { widenCollection: true } : {}), ...(failedThumbnailIds.length ? { failedThumbnailIds } : {}) }));
  }));
  check.addEventListener("click", () => void perform(async () => {
    await watch(await request<Job>(`reconcile?id=${encodeURIComponent(receipt)}`, {}));
  }));
  async function loadHistory(offset = 0) {
    historyMessage.textContent = "Reading saved receipts. No imports are being submitted.";
    try {
      const result: unknown = await request(`jobs?offset=${offset}`);
      if (!isObject(result) || !Array.isArray(result.jobs)
        || !(result.nextOffset === null || typeof result.nextOffset === "number"
          && Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset))
        throw new Error("Studio returned invalid import history.");
      const rows = result.jobs.map(job => {
        if (!isObject(job) || typeof job.id !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(job.id)
          || typeof job.collectionId !== "string" || typeof job.startedAt !== "string"
          || !Number.isFinite(Date.parse(job.startedAt)) || typeof job.state !== "string"
          || typeof job.itemCount !== "number" || !Number.isSafeInteger(job.itemCount) || job.itemCount < 0)
          throw new Error("Studio returned an invalid saved receipt.");
        const row = document.createElement("calcite-block");
        row.heading = `${job.collectionId} - ${job.state}`;
        row.expanded = true;
        const text = document.createElement("p");
        text.textContent = `${job.itemCount} items · ${job.startedAt} · ${job.id}`;
        const button = document.createElement("calcite-button");
        button.textContent = "Check saved result (no writes)";
        button.appearance = "outline"; button.scale = "l";
        const id = job.id;
        button.addEventListener("click", () => void perform(async () => {
          receipt = id;
          await watch(await request<Job>(`reconcile?id=${encodeURIComponent(id)}`, {}));
        }));
        row.append(text, button);
        return row;
      });
      if (!offset) historyList.replaceChildren();
      historyList.append(...rows);
      historyOffset = result.nextOffset;
      element("publisher-history-more", "calcite-button").hidden = historyOffset === null;
      historyMessage.textContent = historyList.children.length
        ? `${historyList.children.length} saved imports loaded. Check a result before attempting another import.`
        : "No saved imports for this account and destination.";
    } catch (error) {
      historyMessage.textContent = error instanceof Error ? error.message : "Import history could not be loaded.";
      throw error;
    }
  }
  element("publisher-history-refresh", "calcite-button").addEventListener("click", () => void perform(() => loadHistory()));
  async function openImportHistory() {
    await connections.close();
    element("workspace-stac", "calcite-button").click();
    element("publisher-history-support", "div").hidden = false;
    const history = element("publisher-history", "calcite-block");
    if (!history.expanded) {
      const expanded = new Promise<void>(resolve => history.addEventListener("calciteBlockExpand", () => resolve(), { once: true }));
      history.expanded = true;
      await expanded;
    }
    element("publisher-history-refresh", "calcite-button").scrollIntoView({ block: "center", behavior: "instant" });
    await element("publisher-history-refresh", "calcite-button").setFocus();
  }
  element("connections-import-history", "calcite-button").addEventListener("click", () => {
    if (!active && !workflowBusy && account) void openImportHistory();
  });
  // The Log's background work asks for the history too; say why it cannot open instead of doing nothing.
  document.addEventListener("studioOpenImportHistory", () => {
    if (account && !active && !workflowBusy) { void openImportHistory(); return; }
    if (!account) element("workspace-stac", "calcite-button").click();
    notice(account ? "An import is running. Open the import history when it finishes." : "Sign in to Geoportal, then open the import history.", "info");
  });
  element("publisher-history-more", "calcite-button").addEventListener("click", () => {
    if (historyOffset !== null) void perform(() => loadHistory(historyOffset || 0));
  });
  document.addEventListener("studioDraftChanged", () => {
    if (plan) notice("Metadata changed. Review the batch again before confirming.", "info", false);
    else if (draftCheckFailed) notice("");
    plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = []; syncCatalog(); render();
  });
  document.addEventListener("studioDestinationChanged", () => {
    if (plan) notice("Import destination changed. Review the batch again before confirming.", "info", false);
    else if (draftCheckFailed) notice("");
    plan = null; sourceThumbnailConsent.checked = false; sourceThumbnailWrites = []; syncCatalog(); render();
  });
  element("ack", "calcite-checkbox").addEventListener("calciteCheckboxChange", render);
  window.addEventListener("beforeunload", event => {
    if (reportUrl) URL.revokeObjectURL(reportUrl);
    if (active) event.preventDefault();
  });
  render();
  setupAutomation({ available: () => automationEnabled, signedIn: () => !!account,
    setup: () => automationSetup, account: () => account || "",
    authMethod: () => destinations.find(entry => entry.id === destinationId)?.authentication?.method || "basic",
    destinationLabel: () => destinations.find(entry => entry.id === destinationId)?.label || "Geoportal",
    signIn: () => { connection.open = true; },
    request: data => request("automation", data), receipt: id => request(`job?id=${encodeURIComponent(id)}`) });
  setupApiPanel(studioSession);
  async function loadConfiguration() {
    if (loadingConfiguration || active || workflowBusy) return;
    loadingConfiguration = true; configurationError = false; render();
    notice("", "info", false);
    try {
      const config = await request<{ enabled: boolean; targets?: Destination[]; defaultTarget?: string; automationEnabled?: boolean; automationSetup?: boolean; message?: string }>("config");
      configured = config.enabled;
      automationEnabled = config.automationEnabled === true;
      automationSetup = config.automationSetup === true;
      element("publisher-destination", "p").textContent = config.message
        || (configured && !config.targets?.length ? "Add a Geoportal in Connections." : "Publishing is unavailable.");
      if (configured) {
        if (!Array.isArray(config.targets)
          || (config.targets.length > 0 && !config.targets.some(entry => entry.id === config.defaultTarget)))
          throw new Error("Publishing destinations are unavailable. Reload Studio to load the matching application version.");
        destinations = config.targets;
        defaultDestinationId = config.defaultTarget || "";
        const defaultDestination = destinations.find(entry => entry.id === config.defaultTarget);
        if (defaultDestination) options.initializeCatalog(`${defaultDestination.target}/stac`);
        syncCatalog();
        renderDestinations();
        connections.refresh();
        initializing = false;
        await refreshSession(true);
        if (receipt && account) {
          await perform(async () => watch(await request<Job>(`job?id=${encodeURIComponent(receipt)}`)));
        }
      }
      document.dispatchEvent(new Event("studioConfigurationRestored"));
    } catch (error) {
      configurationError = true;
      notice(`${error instanceof Error ? error.message : "Publishing configuration could not be loaded."} Use Retry configuration; your draft is unchanged.`, "warning");
    } finally {
      loadingConfiguration = false; initializing = false; render(); sessionChanged(); continuePublication();
    }
  }
  element("publisher-config-retry", "calcite-button").addEventListener("click", () => { void loadConfiguration(); });
  void loadConfiguration();
}

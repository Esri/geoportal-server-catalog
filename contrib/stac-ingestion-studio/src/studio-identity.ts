import { geoportalConfigurationUnavailable } from "./geoportal-config.ts";
import { setStudioExpiryHandler, studioFetch } from "./studio-api.ts";

export type StudioRole = "operator" | "administrator" | "publisher";
export type StudioSession = { configured: boolean; signedIn: boolean; isOwner?: boolean; isAdmin?: boolean; role?: StudioRole; username?: string;
  csrf?: string; portalUrl?: string; clientId?: string; callbackUrl?: string; geoportalCallbackUrl?: string; expiresAt?: string;
  publicOrigin?: string; automationSchemaUrl?: string; openApiUrl?: string; apiExplorerUrl?: string; mcpUrl?: string;
  protectedResourceUrl?: string; authorizationServerUrl?: string;
  setupReady?: boolean; setupUnlocked?: boolean; setupCsrf?: string; setupExpiresAt?: string; operatorSetupRequired?: boolean;
  setupCandidate?: { portalUrl: string; clientId: string };
  setupVerification?: { username: string; orgId: string; expiresAt: string } };
let session: StudioSession = { configured: false, signedIn: false };
export const studioSession = () => session;
// Administrators (the operator plus anyone the operator names) manage shared Geoportal connections. The server decides; this only shapes the UI.
export const canManageConnections = (value: StudioSession = session) =>
  value.signedIn && (value.isAdmin === true || value.isOwner === true);
function element<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = document.getElementById(id);
  if (!node || node.localName !== tag) throw new Error(`Missing Studio identity element: ${id}`);
  return node as HTMLElementTagNameMap[K];
}
export async function initializeStudioIdentity(): Promise<void> {
  const gate = element("studio-gate", "calcite-panel");
  const workspace = element("studio-workspace", "calcite-panel");
  const actions = element("studio-actions", "div");
  const signIn = element("studio-signin", "calcite-button"), signOut = element("studio-signout", "calcite-button");
  const cancel = element("studio-cancel", "calcite-button");
  const form = element("studio-registration", "form");
  const portal = element("studio-portal", "calcite-input"), client = element("studio-client", "calcite-input");
  const verifySetup = element("studio-setup-verify", "calcite-button");
  const trust = element("studio-registration-consent", "calcite-checkbox");
  const submit = element("studio-registration-submit", "calcite-button");
  const check = element("studio-check-setup", "calcite-button");
  const unlock = element("studio-setup-unlock", "form"), code = element("studio-setup-code", "calcite-input");
  const unlockButton = element("studio-setup-continue", "calcite-button"), lockSetup = element("studio-lock-setup", "calcite-button");
  let ready: () => void = () => {};
  const initialized = new Promise<void>(resolve => { ready = resolve; });
  let busy = false, workflowBusy = false, expiry: ReturnType<typeof setTimeout> | undefined;
  let flow: { requestId?: string; cancelled: boolean; popup: Window | null; setup?: boolean } | null = null;
  let verificationExpiry: ReturnType<typeof setTimeout> | undefined;
  const settings = () => ({ portalUrl: portal.value.trim().replace(/\/+$/, ""), clientId: client.value.trim(), confirm: true });
  function matchesVerification() {
    const input = settings();
    return !!session.setupVerification && Date.parse(session.setupVerification.expiresAt) > Date.now()
      && input.portalUrl === session.setupCandidate?.portalUrl && input.clientId === session.setupCandidate?.clientId;
  }
  function notice(message: string, warning = false, success = false) {
    const notice = element("studio-identity-status", "calcite-notice");
    notice.hidden = !message; notice.kind = warning ? "warning" : success ? "success" : "info";
    element("studio-identity-message", "span").textContent = message;
  }
  document.addEventListener("studioSourceConfigurationRestored", () => {
    if (element("studio-identity-message", "span").textContent === geoportalConfigurationUnavailable)
      notice("");
  });
  function render() {
    const assetMode = new URLSearchParams(location.search).has("asset");
    const wrongOrigin = !!session.publicOrigin && session.publicOrigin !== location.origin;
    gate.hidden = session.signedIn;
    element("studio-header", "header").hidden = !session.signedIn;
    gate.dataset.mode = session.configured ? "signin" : "setup";
    element("studio-gate-title", "h1").textContent = session.configured ? "Sign in to Studio" : "Set up Studio";
    element("studio-signin-note", "p").hidden = !session.configured || wrongOrigin;
    const organization = element("studio-organization", "p");
    organization.hidden = !session.configured || !session.portalUrl;
    organization.textContent = session.portalUrl || "";
    const feedback = element("studio-identity-status", "calcite-notice");
    const feedbackParent = session.signedIn ? workspace : element("studio-gate-feedback", "div");
    if (feedback.parentElement !== feedbackParent) {
      if (session.signedIn) feedback.slot = "content-top"; else feedback.removeAttribute("slot");
      feedbackParent.prepend(feedback);
    }
    workspace.hidden = !session.signedIn || assetMode;
    actions.hidden = !session.signedIn;
    element("private-asset-viewer", "calcite-panel").hidden = !session.signedIn || !assetMode;
    for (const id of ["connections-menu", "save-workspace", "app-info"])
      element(id, "calcite-button").hidden = assetMode;
    signOut.hidden = !session.signedIn;
    signOut.disabled = busy || workflowBusy;
    signOut.title = session.username ? `Signed in to ArcGIS as ${session.username}${session.role ? ` (${session.role})` : ""}` : "";
    form.hidden = wrongOrigin || session.configured || !session.setupUnlocked;
    unlock.hidden = wrongOrigin || session.configured || session.setupUnlocked === true || session.setupReady === undefined;
    code.disabled = busy || unlock.hidden;
    unlockButton.disabled = busy || !session.setupReady;
    lockSetup.hidden = form.hidden;
    lockSetup.disabled = busy;
    signIn.hidden = wrongOrigin || !session.configured;
    signIn.disabled = busy || !!flow;
    cancel.hidden = !flow;
    cancel.disabled = flow?.cancelled === true;
    check.disabled = busy || !!flow;
    portal.disabled = client.disabled = trust.disabled = busy;
    verifySetup.disabled = busy || !trust.checked || !session.setupUnlocked || !portal.value.trim() || !client.value.trim();
    submit.disabled = busy || !trust.checked || !session.setupUnlocked || !matchesVerification();
    element("studio-setup-verified", "calcite-notice").hidden = !matchesVerification();
    element("studio-setup-verified-message", "span").textContent = session.setupVerification
      ? `Verified as ${session.setupVerification.username}. Organization: ${session.setupVerification.orgId}.` : "";
    element("studio-provider", "p").textContent = wrongOrigin
      ? `This page is on ${location.origin}. Open Studio through its HTTPS proxy at ${session.publicOrigin}. If it won't open, ask the operator to check the proxy and its certificate.`
      : session.configured
      ? session.operatorSetupRequired ? "Sign in as the operator to finish configuration." : "Use your ArcGIS organization account. Studio is open to its publisher group and administrators."
      : session.setupUnlocked ? "Connect Studio to your ArcGIS organization."
      : session.setupReady === undefined ? "Loading installation status..."
      : session.setupReady ? "An administrator must configure this installation before users can sign in."
      : "Ask the deployment administrator for a current setup code.";
    element("studio-callback", "calcite-input").value = session.callbackUrl || "";
  }
  function apply(value: StudioSession) {
    const changed = session.signedIn !== value.signedIn || session.username !== value.username
      || session.portalUrl !== value.portalUrl || session.isOwner !== value.isOwner || session.isAdmin !== value.isAdmin
      || session.role !== value.role;
    session = value;
    setStudioExpiryHandler(session.signedIn ? reason => {
      apply({ ...session, signedIn: false, csrf: undefined, isOwner: false, isAdmin: false, role: undefined });
      // A removal from the publisher group is explained; ordinary expiry keeps the standard wording.
      notice(reason && /publisher group/.test(reason) ? `${reason} Your in-tab imagery draft is unchanged.`
        : "Your Studio sign-in is no longer active. Sign in again; your in-tab imagery draft is unchanged.", true);
      requestAnimationFrame(() => { void signIn.setFocus(); });
    } : undefined);
    if (!session.setupUnlocked) trust.checked = false;
    if (session.signedIn) notice("");
    clearTimeout(expiry);
    clearTimeout(verificationExpiry);
    if (session.setupVerification) verificationExpiry = setTimeout(() => {
      session = { ...session, setupVerification: undefined };
      render();
      notice("ArcGIS verification expired. Verify again before finishing setup.", true);
    }, Math.max(0, Date.parse(session.setupVerification.expiresAt) - Date.now()));
    if (session.signedIn && session.expiresAt) expiry = setTimeout(() => {
      apply({ ...session, signedIn: false, csrf: undefined, isOwner: false, isAdmin: false, role: undefined });
      notice("Your Studio sign-in expired. Sign in again; your in-tab draft is unchanged.");
    }, Math.max(0, Date.parse(session.expiresAt) - Date.now()));
    else if (session.setupUnlocked && session.setupExpiresAt) expiry = setTimeout(() => {
      apply({ ...session, setupUnlocked: false, setupCsrf: undefined, setupExpiresAt: undefined });
      notice("Setup authorization expired; enter the deployment code again.");
    }, Math.max(0, Date.parse(session.setupExpiresAt) - Date.now()));
    render();
    if (changed) document.dispatchEvent(new Event("studioIdentityChanged"));
    if (session.signedIn) ready();
  }
  async function request<T>(action: string, data?: object, csrf = session.csrf): Promise<T> {
    const response = await studioFetch(`/api/studio/${action}`, { method: data ? "POST" : "GET", cache: "no-store",
      signal: AbortSignal.timeout(20000),
      headers: data ? { "Content-Type": "application/json", ...(csrf ? { "X-Studio-CSRF": csrf } : {}) } : {},
      ...(data ? { body: JSON.stringify(data) } : {}) });
    const value = await response.json();
    if (!response.ok) {
      if (action === "setup-unlock" && response.status === 403 && value.code !== "origin_mismatch")
        element("studio-code-help", "calcite-block").expanded = true;
      if (action === "session" && typeof value.configured === "boolean") apply({ ...value, signedIn: false });
      if (response.status === 401 && action.startsWith("setup-") && action !== "setup-unlock") {
        apply({ ...session, setupUnlocked: false, setupCsrf: undefined, setupExpiresAt: undefined, setupVerification: undefined });
        requestAnimationFrame(() => { void code.setFocus(); });
      }
      throw new Error(value.error || `Studio identity request failed (${response.status}).`);
    }
    return value as T;
  }
  async function perform(work: () => Promise<void>) {
    if (busy) return;
    busy = true; render();
    try { await work(); }
    catch (error) { notice(error instanceof Error ? error.message : "Studio sign-in failed. Try again.", true); }
    finally { busy = false; render(); }
  }
  async function follow(current: NonNullable<typeof flow>) {
    const until = Date.now() + 5 * 60000;
    try {
      while (flow === current && !current.cancelled && Date.now() < until) {
        const result = await request<StudioSession & { pending?: boolean }>(
          current.setup ? "setup-oauth-status" : "oauth-status", { requestId: current.requestId },
          current.setup ? session.setupCsrf : session.csrf);
        if (current.setup && result.setupVerification) {
          if (!current.cancelled) {
            apply(result);
            notice("ArcGIS verified. Finish setup to open Studio.", false, true);
            requestAnimationFrame(() => { void submit.setFocus(); });
          }
          return;
        }
        if (result.signedIn) {
          if (current.cancelled) {
            try { await request("logout", {}, result.csrf); }
            catch {
              apply(result);
              throw new Error("Sign-in completed during cancellation and sign-out could not be confirmed. Use Sign out of Studio.");
            }
          } else apply(result);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!current.cancelled) throw new Error("Browser sign-in timed out. Start again; your draft is unchanged.");
    } finally {
      current.popup?.close();
      if (flow === current) flow = null;
      render();
    }
  }
  signIn.addEventListener("click", () => {
    if (busy || flow) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) { notice("Allow a sign-in tab for Studio, then try again.", true); return; }
    popup.opener = null;
    const current = { popup, cancelled: false, requestId: undefined as string | undefined };
    flow = current;
    void perform(async () => {
      try {
        const started = await request<{ requestId: string; authorizeUrl: string }>("oauth-start", {});
        current.requestId = started.requestId;
        if (current.cancelled) { await request("oauth-cancel", { requestId: current.requestId }); return; }
        popup.location.replace(started.authorizeUrl);
        notice("Complete ArcGIS sign-in in the separate tab, then return here.");
        await follow(current);
      } finally {
        popup.close();
        if (flow === current) flow = null;
      }
    });
  });
  verifySetup.addEventListener("click", () => {
    if (busy || flow || !trust.checked || !session.setupUnlocked) return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) { notice("Allow a sign-in tab for Studio, then try again.", true); return; }
    popup.opener = null;
    const current = { popup, cancelled: false, requestId: undefined as string | undefined, setup: true };
    flow = current;
    session = { ...session, setupVerification: undefined };
    void perform(async () => {
      try {
        const started = await request<{ requestId: string; authorizeUrl: string }>("setup-oauth-start", settings(), session.setupCsrf);
        current.requestId = started.requestId;
        if (current.cancelled) {
          await request("setup-oauth-cancel", { requestId: current.requestId }, session.setupCsrf); return;
        }
        popup.location.replace(started.authorizeUrl);
        notice("Complete ArcGIS verification in the separate tab, then return here.");
        await follow(current);
      } finally { popup.close(); if (flow === current) flow = null; }
    });
  });
  cancel.addEventListener("click", () => {
    const current = flow;
    if (!current) return;
    current.cancelled = true; current.popup?.close(); render();
    if (current.requestId) void request(current.setup ? "setup-oauth-cancel" : "oauth-cancel",
      { requestId: current.requestId }, current.setup ? session.setupCsrf : session.csrf)
      .then(() => notice("Sign-in cancelled."))
      .catch(error => notice(`Cancellation could not be confirmed: ${error.message}`, true));
  });
  signOut.addEventListener("click", () => void perform(async () => {
    const result = await request<StudioSession>("logout", {});
    apply(result);
    notice("Signed out of Studio, not your ArcGIS organization; your draft is retained.");
  }));
  function registrationLink() {
    trust.checked = false;
    const link = element("studio-register-link", "calcite-link");
    link.hidden = true;
    try {
      const url = new URL(portal.value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
        && /^\/[A-Za-z0-9/_-]*$/.test(url.pathname)) {
        link.href = `${url.href.replace(/\/+$/, "")}/home/content.html`; link.hidden = false;
      }
    } catch { /* An incomplete URL does not expose a registration link. */ }
    render();
  }
  portal.addEventListener("calciteInputInput", registrationLink);
  client.addEventListener("calciteInputInput", () => { trust.checked = false; render(); });
  trust.addEventListener("calciteCheckboxChange", render);
  unlock.addEventListener("submit", event => {
    event.preventDefault();
    if (unlock.hidden) return;
    void perform(async () => {
      try {
        apply(await request<StudioSession>("setup-unlock", { code: code.value.trim() }));
        notice("");
        requestAnimationFrame(() => { void portal.setFocus(); });
      } finally { code.value = ""; }
    });
  });
  lockSetup.addEventListener("click", () => void perform(async () => {
    apply(await request<StudioSession>("setup-lock", {}, session.setupCsrf));
    notice("Setup locked.");
    requestAnimationFrame(() => { void code.setFocus(); });
  }));
  form.addEventListener("submit", event => {
    event.preventDefault();
    void perform(async () => {
      if (!trust.checked || !matchesVerification()) throw new Error("Verify these ArcGIS settings before finishing setup.");
      const result = await request<StudioSession>("setup-complete", settings(), session.setupCsrf);
      apply(result);
      requestAnimationFrame(() => element("sources-heading", "h1").focus());
    });
  });
  async function restore() {
    apply(await request<StudioSession>("session"));
    if (session.publicOrigin && session.publicOrigin !== location.origin) return;
    if (session.setupUnlocked && session.setupCandidate && !portal.value && !client.value) {
      portal.value = session.setupCandidate.portalUrl; client.value = session.setupCandidate.clientId;
      registrationLink();
    }
    if (!session.signedIn && (session.configured || session.setupUnlocked)) {
      const setup = !session.configured;
      const pending = await request<{ pending: boolean; requestId?: string }>(setup ? "setup-oauth-pending" : "oauth-pending");
      if (pending.pending && pending.requestId) {
        const current = { requestId: pending.requestId, cancelled: false, popup: null, setup };
        flow = current; render(); notice("Resume sign-in in your existing ArcGIS tab, or cancel here.");
        await follow(current);
      }
    }
  }
  check.addEventListener("click", () => void perform(restore));
  document.addEventListener("studioWorkflowBusy", event => { workflowBusy = (event as CustomEvent<boolean>).detail; render(); });
  render();
  void perform(restore);
  return initialized;
}

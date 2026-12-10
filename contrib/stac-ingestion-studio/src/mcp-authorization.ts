import { studioSession } from "./studio-identity.ts";
import { studioFetch } from "./studio-api.ts";

type AuthorizationRequest = { clientName: string; scope: string; expiresAt: string };
type CalciteDialog = HTMLElement & { open: boolean; closable: boolean };
type CalciteButton = HTMLElement & { disabled: boolean };
type CalciteNotice = HTMLElement & { hidden: boolean; kind: string };

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing MCP authorization element: ${id}`);
  return node as T;
}

export function initializeMcpAuthorization(): void {
  const transactionId = new URLSearchParams(location.search).get("mcp_authorize");
  if (!transactionId) return;
  const dialog = element<CalciteDialog>("mcp-oauth-dialog");
  const notice = element<CalciteNotice>("mcp-oauth-notice");
  const approve = element<CalciteButton>("mcp-oauth-approve");
  const deny = element<CalciteButton>("mcp-oauth-deny");
  dialog.closable = false;
  let request: AuthorizationRequest | null = null, busy = false;
  const showError = (message: string) => {
    notice.kind = "danger";
    notice.hidden = false;
    notice.querySelector("[slot=message]")!.textContent = message;
  };
  const render = () => {
    const session = studioSession();
    if (!session.signedIn || !request) { dialog.open = false; return; }
    element("mcp-oauth-client").textContent = request.clientName;
    element("mcp-oauth-user").textContent = session.username || "ArcGIS organization account";
    element("mcp-oauth-access").textContent = "Use Studio's review, source and export tools. Publishing still requires destination permissions and explicit confirmation.";
    dialog.open = true;
    approve.disabled = deny.disabled = busy;
  };
  document.addEventListener("studioIdentityChanged", render);
  void (async () => {
    try {
      const response = await studioFetch(`/api/mcp/oauth/request?id=${encodeURIComponent(transactionId)}`, {
        credentials: "same-origin", cache: "no-store"
      });
      const value = await response.json() as AuthorizationRequest & { error?: string };
      if (!response.ok || typeof value.clientName !== "string" || value.scope !== "studio:automation")
        throw new Error(value.error || "This MCP authorization request is invalid or expired.");
      request = value;
      render();
    } catch (error) {
      showError(error instanceof Error ? error.message : "Could not load the MCP authorization request.");
      if (studioSession().signedIn) dialog.open = true;
    }
  })();
  async function decide(allow: boolean) {
    if (busy || !studioSession().signedIn || !studioSession().csrf) return;
    busy = true;
    approve.disabled = deny.disabled = true;
    notice.hidden = true;
    try {
      const response = await studioFetch(`/api/mcp/oauth/${allow ? "approve" : "deny"}`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Studio-Session-CSRF": studioSession().csrf! },
        body: JSON.stringify({ transactionId, confirm: allow })
      });
      const value = await response.json() as { redirectUrl?: string; error?: string };
      if (!response.ok || typeof value.redirectUrl !== "string")
        throw new Error(value.error || "Studio could not complete the MCP authorization.");
      const redirect = new URL(value.redirectUrl);
      location.replace(redirect.href);
    } catch (error) {
      showError(error instanceof Error ? error.message : "Studio could not complete the MCP authorization.");
    } finally {
      busy = false;
      approve.disabled = deny.disabled = false;
    }
  }
  approve.addEventListener("click", () => void decide(true));
  deny.addEventListener("click", () => void decide(false));
}

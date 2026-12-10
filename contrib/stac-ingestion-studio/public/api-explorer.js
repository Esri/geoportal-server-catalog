// Initializes the embedded Swagger UI explorer against Studio's automation API.
// Kept as an external script because Studio's Content-Security-Policy does not allow inline scripts.
(async function initApiExplorer() {
  let csrf = "";
  let session = null;
  try {
    const response = await fetch("api/studio/session", { credentials: "same-origin", cache: "no-store" });
    if (response.ok) {
      session = await response.json();
      if (session && typeof session.csrf === "string") csrf = session.csrf;
    }
  } catch { /* Explorer still works unauthenticated, or with a pasted bearer token via Authorize. */ }

  const base = document.getElementById("meta-base");
  const schema = document.getElementById("meta-schema");
  const mcp = document.getElementById("meta-mcp");
  const resource = document.getElementById("meta-resource");
  const authServer = document.getElementById("meta-authserver");
  const status = document.getElementById("meta-status");
  const copyButton = document.getElementById("meta-copy");
  if (base && schema && mcp && resource && authServer) {
    if (session && typeof session === "object") {
      base.value = session.publicOrigin || "";
      schema.value = session.automationSchemaUrl || "";
      mcp.value = session.mcpUrl || "";
      resource.value = session.protectedResourceUrl || "";
      authServer.value = session.authorizationServerUrl || "";
    } else if (status) {
      status.textContent = "Studio could not load endpoint details for this session.";
    }
  }
  if (copyButton && base) {
    copyButton.addEventListener("click", async () => {
      if (!base.value) return;
      try {
        if (!navigator.clipboard) throw new Error("Clipboard unavailable. Select the field and copy it manually.");
        await navigator.clipboard.writeText(base.value);
        copyButton.textContent = "Copied";
        setTimeout(() => { copyButton.textContent = "Copy"; }, 1500);
      } catch {
        if (status) status.textContent = "Clipboard access was denied. Select the field and copy it manually.";
      }
    });
  }

  window.ui = SwaggerUIBundle({
    url: "api/automation/v1/openapi.json",
    dom_id: "#swagger-ui",
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
    plugins: [SwaggerUIBundle.plugins.DownloadUrl],
    layout: "StandaloneLayout",
    docExpansion: "list",
    requestInterceptor(request) {
      request.credentials = "same-origin";
      if (csrf) request.headers["X-Studio-Session-CSRF"] = csrf;
      return request;
    }
  });
})();

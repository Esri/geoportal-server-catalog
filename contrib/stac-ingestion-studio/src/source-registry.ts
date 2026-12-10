import { studioSession } from "./studio-identity.ts";
import { studioFetch } from "./studio-api.ts";
import { isObject } from "./domain.ts";
import { validateSource, type Source } from "./workspace.ts";

export const registrationAccount = () => {
  const session = studioSession();
  return session.signedIn && session.username ? `${session.portalUrl || ""}|${session.username}` : "";
};
export function sourceRegistration(source: Source) {
  return { id: source.registeredId || source.id, name: source.name, kind: source.kind,
    location: source.location, assetBase: source.assetBase };
}
export async function registeredSources(operation: "list" | "upsert" | "delete", source?: Source): Promise<Source[]> {
  const session = studioSession(), account = registrationAccount();
  if (!account || !session.csrf) throw new Error("Sign in to Studio to manage registered sources.");
  const response = await studioFetch("/api/sources/registry", {
    method: "POST", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", "X-Studio-CSRF": session.csrf },
    body: JSON.stringify({ operation, ...(operation === "upsert" && source ? { source: sourceRegistration(source) } : {}),
      ...(operation === "delete" && source ? { id: source.registeredId || source.id } : {}) })
  });
  const result: unknown = await response.json();
  if (registrationAccount() !== account) throw new Error("Studio account changed. Refresh registered sources.");
  if (!response.ok) throw new Error(isObject(result) && typeof result.error === "string" ? result.error : "Registered sources could not be saved.");
  if (!isObject(result) || !Array.isArray(result.sources) || result.sources.length > 20)
    throw new Error("Invalid account source list.");
  const sources = result.sources.map((value: unknown) => {
    if (!isObject(value) || typeof value.id !== "string" || typeof value.name !== "string"
      || !["s3", "azure", "server", "stac"].includes(String(value.kind)) || typeof value.location !== "string"
      || typeof value.assetBase !== "string" || Object.keys(value).some(key => !["id", "name", "kind", "location", "assetBase"].includes(key)))
      throw new Error("Invalid account source registration.");
    const source: Source = { id: value.id, name: value.name, kind: value.kind as Source["kind"],
      location: value.location, assetBase: value.assetBase, inventory: [], registeredAccount: account, registeredId: value.id };
    validateSource(source);
    return source;
  });
  if (new Set(sources.map(source => source.id)).size !== sources.length) throw new Error("Duplicate account source registrations.");
  return sources;
}

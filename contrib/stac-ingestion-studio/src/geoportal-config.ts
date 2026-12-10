import { studioFetch } from "./studio-api.ts";

let pending: Promise<unknown> | undefined;
export const geoportalConfigurationUnavailable = "Studio's Geoportal and source-access configuration is unavailable.";
export function invalidateGeoportalConfiguration() { pending = undefined; }
export function geoportalConfiguration(): Promise<unknown> {
  if (pending) return pending;
  const request = (async () => {
    const response = await studioFetch("/api/geoportal/config", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(geoportalConfigurationUnavailable);
    return response.json() as Promise<unknown>;
  })();
  let cached: Promise<unknown>;
  cached = request.catch(error => {
    if (pending === cached) pending = undefined;
    throw error;
  });
  pending = cached;
  return cached;
}

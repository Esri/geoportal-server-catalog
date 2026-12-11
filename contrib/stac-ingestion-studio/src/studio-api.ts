let onExpired: ((reason?: string) => void) | undefined;

export function setStudioExpiryHandler(handler?: (reason?: string) => void) { onExpired = handler; }

export function studioApiPath(path: `/api/${string}`): string {
  const mount = (globalThis.location?.pathname || "/").replace(/(?:\/index\.html|\/)$/, "");
  // Never interpret a page path beginning with "//" as another authority.
  return mount ? new URL(`.${path}`, `${location.origin}${mount}/`).href : path;
}

export async function studioFetch(path: `/api/${string}`, options: RequestInit): Promise<Response> {
  const handler = onExpired;
  const response = await fetch(studioApiPath(path), { ...options, credentials: "same-origin", redirect: "error" });
  if (response.status === 401 && response.headers.get("X-Studio-Sign-In") === "required" && handler === onExpired) {
    const reason = await response.clone().json().then(value => typeof value?.error === "string" ? value.error : undefined, () => undefined);
    if (handler === onExpired) handler?.(reason);
  }
  return response;
}

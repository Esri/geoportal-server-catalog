import { validateUrl } from "./domain.ts";

export async function copyResourceUrl(url: string): Promise<void> {
  const problem = validateUrl(url);
  if (problem) throw new Error(problem);
  if (!navigator.clipboard) throw new Error("Clipboard unavailable. Select the displayed URL and copy it manually.");
  try { await navigator.clipboard.writeText(url); }
  catch { throw new Error("Clipboard access was denied. Select the displayed URL and copy it manually."); }
}

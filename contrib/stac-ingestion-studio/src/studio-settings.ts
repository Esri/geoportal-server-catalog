type Theme = "light" | "dark" | "system";
const storageKey = "studio-theme";
const isTheme = (value: string | null): value is Theme => value === "light" || value === "dark" || value === "system";

/** Apply before identity initialization so the sign-in surface uses the same theme. */
export function setupStudioSettings() {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const status = document.getElementById("studio-theme-status")!;
  let theme: Theme = "system";
  try {
    const saved = localStorage.getItem(storageKey);
    if (isTheme(saved)) theme = saved;
  } catch {
    status.textContent = "Browser storage is unavailable. Theme changes apply until you reload.";
  }
  const radios = document.querySelectorAll<HTMLInputElement>('input[name="studio-theme"]');
  function apply() {
    const dark = theme === "dark" || theme === "system" && media.matches;
    document.documentElement.classList.toggle("calcite-mode-dark", dark);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#1b1e1e" : "#f5f6f5");
    for (const radio of radios) radio.checked = radio.value === theme;
  }
  for (const radio of radios) radio.addEventListener("change", () => {
    if (!radio.checked || !isTheme(radio.value)) return;
    theme = radio.value;
    try { localStorage.setItem(storageKey, theme); status.textContent = ""; }
    catch { status.textContent = "Browser storage is unavailable. This choice applies until you reload."; }
    apply();
  });
  media.addEventListener("change", () => { if (theme === "system") apply(); });
  window.addEventListener("storage", event => {
    if (event.key !== storageKey && event.key !== null) return;
    theme = isTheme(event.newValue) ? event.newValue : "system";
    apply();
  });
  apply();
}

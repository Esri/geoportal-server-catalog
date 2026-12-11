const sections = {
  connections: ["Connections", "sidebar-tab-connections", "sidebar-connections"],
  settings: ["Settings", "sidebar-tab-settings", "sidebar-settings"],
  log: ["Log", "activity-log-open", "activity-log-dialog"]
} as const;
type Section = keyof typeof sections;
let selected: Section | null = null;
let returnFocus: HTMLCalciteButtonElement | undefined;

function drawer() {
  return document.querySelector<HTMLCalciteDialogElement>("#studio-connections")!;
}

function focusMenuChoice(section?: Section | null) {
  const choice = section && document.getElementById(sections[section][1]);
  (choice && !choice.matches(":disabled") ? choice :
    document.querySelector<HTMLButtonElement>("#sidebar-menu button:enabled"))?.focus();
}

function show(section: Section | null) {
  selected = section;
  drawer().heading = section ? sections[section][0] : "Studio menu";
  document.getElementById("sidebar-menu")!.hidden = !!section;
  document.getElementById("sidebar-back")!.hidden = !section;
  for (const [key, [, , panel]] of Object.entries(sections))
    document.getElementById(panel)!.hidden = key !== section;
  document.dispatchEvent(new Event("studioSidebarChanged"));
}

export function sidebarLogVisible() {
  return drawer().open && selected === "log";
}

export async function closeSidebar() {
  const hub = drawer();
  if (!hub.open) return;
  const closed = new Promise<void>(resolve => hub.addEventListener("calciteDialogClose", () => resolve(), { once: true }));
  hub.open = false;
  await closed;
}

export function openSidebar(section: Section | null, trigger?: HTMLCalciteButtonElement) {
  returnFocus = trigger ?? document.querySelector<HTMLCalciteButtonElement>("#connections-menu")!;
  show(section);
  drawer().open = true;
}

export function setupSidebar() {
  const hub = drawer();
  const back = document.getElementById("sidebar-back")!;
  const menu = document.querySelector<HTMLCalciteButtonElement>("#connections-menu")!;
  hub.focusTrapOptions = { initialFocus: false, returnFocusOnDeactivate: false };
  menu.addEventListener("click", () => openSidebar(null, menu));
  for (const section of Object.keys(sections) as Section[]) {
    document.getElementById(sections[section][1])!.addEventListener("click", () => {
      show(section);
      back.focus();
    });
  }
  back.addEventListener("click", () => {
    const previous = selected;
    show(null);
    focusMenuChoice(previous);
  });
  hub.addEventListener("calciteDialogOpen", () => {
    if (hub.open) {
      if (selected) back.focus(); else focusMenuChoice();
    }
    document.dispatchEvent(new Event("studioSidebarChanged"));
  });
  hub.addEventListener("calciteDialogClose", () => {
    document.dispatchEvent(new Event("studioSidebarChanged"));
    if (hub.open) return;
    const trigger = returnFocus;
    returnFocus = undefined;
    if (trigger?.checkVisibility()) void trigger.setFocus();
  });
  document.addEventListener("studioIdentityChanged", () => {
    if (document.getElementById("studio-workspace")!.hidden) hub.open = false;
  });
}

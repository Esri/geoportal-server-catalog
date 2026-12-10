// Page-level notices share one slot: showing one hides the others, and each can be dismissed.
export function singleNotice(ids: string[], dynamicContainer?: HTMLElement) {
  const notices = ids.map(id => document.getElementById(id)).filter((node): node is HTMLCalciteNoticeElement => !!node);
  let applying = false;
  function show(current: HTMLCalciteNoticeElement) {
    if (applying) return;
    applying = true;
    current.open = true;
    for (const other of notices) if (other !== current) other.hidden = true;
    if (dynamicContainer && !dynamicContainer.contains(current)) dynamicContainer.replaceChildren();
    applying = false;
  }
  function prepare(notice: HTMLCalciteNoticeElement) {
    notice.closable = true;
    notice.addEventListener("calciteNoticeClose", () => {
      if (dynamicContainer?.contains(notice)) notice.remove();
      else notice.hidden = true;
    });
  }
  for (const notice of notices) {
    prepare(notice);
    new MutationObserver(() => { if (!notice.hidden) show(notice); })
      .observe(notice, { attributes: true, attributeFilter: ["hidden"] });
  }
  if (dynamicContainer) new MutationObserver(() => {
    const added = dynamicContainer.querySelector("calcite-notice");
    if (added instanceof HTMLElement && !added.hasAttribute("data-single")) {
      added.setAttribute("data-single", "");
      prepare(added as HTMLCalciteNoticeElement);
      if (applying) return;
      applying = true;
      for (const other of notices) other.hidden = true;
      applying = false;
    }
  }).observe(dynamicContainer, { childList: true });
}

// Collapse per-file failures that share the same reason into one readable line.
export function groupedFailures(errors: { path: string; message: string }[]): string {
  const byMessage = new Map<string, string[]>();
  for (const { path, message } of errors) byMessage.set(message, [...(byMessage.get(message) || []), path]);
  return [...byMessage].map(([message, paths]) => paths.length === 1
    ? `${paths[0].split("/").at(-1)}: ${message}`
    : `${paths.length} files failed: ${message}`).join(" ");
}

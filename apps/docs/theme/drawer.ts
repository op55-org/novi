/** Up to this width the generator slides the pages in over the page being read, from its own "Menu" button. */
const PHONE = "(max-width: 768px)";
const OPEN = "rp-doc-layout__sidebar--open";

/**
 * Makes a drawer of the generator's sliding panel for the keyboard and a
 * screen reader: focus goes in as it opens, stays while it is open, and
 * goes back to the button that opened it; Escape closes it. The generator
 * keeps "open" to itself, so it is read from the panel's class, and closing
 * is a click on its own backdrop.
 *
 * @param pages what the panel holds
 * @returns what undoes it
 */
export function keepDrawer(pages: HTMLElement): () => void {
  const panel = pages.closest<HTMLElement>(".rp-doc-layout__sidebar");
  if (panel === null) return () => {};
  const phone = window.matchMedia(PHONE);
  const opener = () => document.querySelector<HTMLElement>(".rp-sidebar-menu__left");
  const isOpen = () => phone.matches && panel.classList.contains(OPEN);

  /** Its links and its groups' headings, but for the links of a closed group. */
  const stops = () =>
    [...panel.querySelectorAll<HTMLElement>("summary, a[href]")].filter(
      (stop) => stop.tagName === "SUMMARY" || stop.closest("details:not([open])") === null,
    );
  /** The page being read, or the heading of its group where someone closed that: a link in it takes no focus. */
  const here = () => {
    const link = panel.querySelector<HTMLElement>('a[aria-current="page"]');
    const closed = link?.closest("details:not([open])");
    return closed ? closed.querySelector<HTMLElement>("summary") : link;
  };
  /** Focus is the drawer's to move: not when it has gone to a search opened over it. */
  const holdsFocus = () =>
    document.activeElement === null ||
    document.activeElement === document.body ||
    document.activeElement === opener() ||
    panel.contains(document.activeElement);

  let was = false;
  const follow = () => {
    const open = isOpen();
    opener()?.setAttribute("aria-expanded", String(open));
    if (open === was) return;
    was = open;
    if (open) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-label", "Pages");
      (here() ?? stops()[0])?.focus();
    } else {
      for (const name of ["role", "aria-modal", "aria-label"]) panel.removeAttribute(name);
      if (holdsFocus()) opener()?.focus({ preventScroll: true });
    }
  };

  const onKey = (event: KeyboardEvent) => {
    if (!isOpen() || !holdsFocus()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      document.querySelector<HTMLElement>(".rp-sidebar-menu__mask")?.click();
    } else if (event.key === "Tab") {
      const all = stops();
      const at = all.findIndex((stop) => stop.contains(document.activeElement));
      const last = all.length - 1;
      // Between two of its stops the browser moves; past either end, or from none, the drawer does.
      if (at !== -1 && at !== (event.shiftKey ? 0 : last)) return;
      event.preventDefault();
      all[event.shiftKey ? last : 0]?.focus();
    }
  };

  const watcher = new MutationObserver(follow);
  watcher.observe(panel, { attributes: true, attributeFilter: ["class"] });
  phone.addEventListener("change", follow);
  document.addEventListener("keydown", onKey);
  follow();
  return () => {
    watcher.disconnect();
    phone.removeEventListener("change", follow);
    document.removeEventListener("keydown", onKey);
  };
}

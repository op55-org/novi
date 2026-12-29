/**
 * Leaves the keys that compose a letter to the input method, in every field
 * of the page: while one is composed, as Japanese and Chinese are, Enter
 * accepts it, the arrows choose among its readings, and Escape drops it. A
 * field, a list it drives, or what Escape closes would take them as its
 * own, so none of them hears them. Code that listens for keys need not ask.
 *
 * What is edited as a page's text is (the SQL editor) hears them: it tells
 * them apart itself. Returns what ends this.
 */
export function leaveComposingKeys(page: Window): () => void {
  const leave = (event: KeyboardEvent) => {
    // Safari says a letter is composed no more before the key that accepted it: by its code, 229,
    // that key is still the input method's.
    if (!event.isComposing && event.keyCode !== 229) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      event.stopImmediatePropagation();
  };
  // The window hears a key before the page does.
  page.addEventListener("keydown", leave, { capture: true });
  return () => page.removeEventListener("keydown", leave, { capture: true });
}

import { onTestFinished } from "vitest";

/**
 * Fields as Chrome leaves them: one whose text a page sets is scrolled to
 * the text's end. The test environment lays nothing out, so nothing in it
 * scrolls by itself.
 */
export function scrollFieldsToTheirEnd() {
  const prototype = window.HTMLInputElement.prototype;
  const value = Object.getOwnPropertyDescriptor(prototype, "value");
  if (!value?.set) throw new Error("A field has no value to set.");
  const { set } = value;
  Object.defineProperty(prototype, "value", {
    ...value,
    set(this: HTMLInputElement, text: string) {
      set.call(this, text);
      this.scrollLeft = 10 * text.length;
    },
  });
  onTestFinished(() => {
    Object.defineProperty(prototype, "value", value);
  });
}

import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { leaveComposingKeys } from "../../src/ui/composing.ts";

const heard = vi.fn();
let stop: () => void;

beforeEach(() => {
  stop = leaveComposingKeys(window);
  document.addEventListener("keydown", heard, { capture: true });
});
afterEach(() => {
  stop();
  document.removeEventListener("keydown", heard, { capture: true });
  document.body.replaceChildren();
  heard.mockClear();
});

function put(tag: string): HTMLElement {
  const element = document.createElement(tag);
  document.body.append(element);
  return element;
}

it.each(["input", "textarea"])("leaves a composed letter's keys in a field (%s)", (tag) => {
  const field = put(tag);
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  // Safari's, for the Enter that accepted the letter.
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(heard).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter", keyCode: 13 });
  expect(heard).toHaveBeenCalledOnce();
});

it("lets an editor that is no field hear them", () => {
  fireEvent.keyDown(put("div"), { key: "Enter", isComposing: true });
  expect(heard).toHaveBeenCalledOnce();
});

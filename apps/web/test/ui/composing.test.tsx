import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CommandPalette } from "../../src/ui/index.ts";

it("leaves the arrows and Enter to a letter being composed", () => {
  const [first, second] = [vi.fn(), vi.fn()];
  const commands = [
    { id: "1", label: "First", run: first },
    { id: "2", label: "Second", run: second },
  ];
  render(<CommandPalette open onOpenChange={() => {}} commands={commands} />);
  const field = screen.getByRole("combobox", { name: "Search and commands" });
  fireEvent.keyDown(field, { key: "ArrowDown", isComposing: true });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(second).not.toHaveBeenCalled();
  expect(first).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(first).toHaveBeenCalledOnce();
});

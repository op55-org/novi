import { describe, expect, it, vi } from "vitest";
import { createToaster } from "../../src/ui/index.ts";

/**
 * Toasts belong to the session they were shown in: when it ends they go,
 * one asked for afterwards is not shown, and an action someone still
 * holds (Undo on a toast drawn a moment ago) does nothing.
 */
describe("a toaster", () => {
  it("does not run the action of a toast whose session has ended", () => {
    const toaster = createToaster();
    const undo = vi.fn();
    toaster.show({ title: "Moved to the trash", action: { label: "Undo", onAction: undo } }, 0);
    const [held] = toaster.items();
    if (!held) throw new Error("No toast was shown.");

    toaster.setScope(1);
    expect(toaster.items()).toEqual([]);
    // The page that drew it is slow to go: its button is pressed all the same.
    toaster.act(held);
    expect(undo).not.toHaveBeenCalled();
  });

  it("runs the action of a toast of this session, and shows none asked for by an earlier one", () => {
    const toaster = createToaster();
    const undo = vi.fn();
    toaster.setScope(1);
    toaster.show({ title: "Late" }, 0);
    expect(toaster.items()).toEqual([]);
    toaster.show({ title: "Moved to the trash", action: { label: "Undo", onAction: undo } }, 1);
    const [shown] = toaster.items();
    if (!shown) throw new Error("No toast was shown.");
    toaster.act(shown);
    expect(undo).toHaveBeenCalledTimes(1);
  });
});

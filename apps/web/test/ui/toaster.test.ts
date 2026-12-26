import { describe, expect, it, vi } from "vitest";
import { createToaster } from "../../src/ui/index.ts";

/**
 * Toasts belong to the session they were shown in: when it ends they go,
 * one asked for afterwards is not shown, and an action someone still
 * holds (Undo on a toast drawn a moment ago) does nothing.
 */
describe("a toaster", () => {
  it("shows one confirmation at a time, and keeps failures beside it", () => {
    const toaster = createToaster();
    const titles = () => toaster.items().map((item) => item.title);
    const first = vi.fn();
    const second = vi.fn();
    toaster.show({ title: "Saved", description: "Total", tone: "success" }, 0);
    toaster.show(
      { title: "Saved", description: "Name", action: { label: "Undo", onAction: first } },
      0,
    );
    // The newer confirmation took the earlier one's place: they do not stack over the page.
    expect(toaster.items().map((item) => item.description)).toEqual(["Name"]);

    toaster.show({ title: "Could not save", tone: "error" }, 0);
    expect(titles()).toEqual(["Saved", "Could not save"]);
    // A confirmation gives way to the next one, and a failure stays to be read.
    toaster.show({ title: "Undone", action: { label: "Undo", onAction: second } }, 0);
    expect(titles()).toEqual(["Could not save", "Undone"]);
    const shown = toaster.items().find((item) => item.title === "Undone");
    if (!shown) throw new Error("No toast was shown.");
    toaster.act(shown);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    // Failures past three give way, oldest first; the confirmation stays.
    for (const title of ["Second", "Third", "Fourth"]) toaster.show({ title, tone: "error" }, 0);
    expect(titles()).toEqual(["Undone", "Second", "Third", "Fourth"]);
  });

  it("takes an action away once it can no longer be done, and keeps what the toast says", () => {
    const toaster = createToaster();
    const screen = new AbortController();
    const undo = vi.fn();
    toaster.show(
      {
        title: "Saved",
        description: "Total",
        action: { label: "Undo", onAction: undo, until: screen.signal },
      },
      0,
    );
    const [drawn] = toaster.items();
    if (!drawn?.action) throw new Error("No action was offered.");
    screen.abort();
    expect(toaster.items()).toMatchObject([{ title: "Saved", description: "Total", open: true }]);
    expect(toaster.items()[0]?.action).toBeUndefined();
    // Pressed on the toast as it was drawn a moment before.
    toaster.act(drawn);
    expect(undo).not.toHaveBeenCalled();
  });

  it("says quick confirmations that arrive together in one toast, once each", () => {
    vi.useFakeTimers();
    try {
      const toaster = createToaster();
      const titles = () => toaster.items().map((item) => item.title);
      toaster.show({ title: "Renamed", tone: "success" }, 0);
      toaster.show({ title: "Saved", tone: "success" }, 0);
      toaster.show({ title: "Saved", tone: "success" }, 0);
      expect(titles()).toEqual(["Renamed. Saved"]);
      // Later, a confirmation is a toast of its own.
      vi.advanceTimersByTime(2000);
      toaster.show({ title: "Moved to Sales", tone: "success" }, 0);
      expect(titles()).toEqual(["Moved to Sales"]);
      // One with an action takes the place of the one before: its Undo undoes it alone.
      toaster.show(
        { title: "Moved to the trash", action: { label: "Undo", onAction: vi.fn() } },
        0,
      );
      expect(titles()).toEqual(["Moved to the trash"]);
    } finally {
      vi.useRealTimers();
    }
  });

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

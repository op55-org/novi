import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Drawer } from "../../src/features/dashboards/Drawer.tsx";
import { ConfirmDialog, Dialog } from "../../src/ui/Dialog.tsx";
import { watchCoverage } from "../../src/ui/floating.tsx";
import { TooltipProvider } from "../../src/ui/Tooltip.tsx";

/**
 * A dialog that holds while what it sent is on its way: everyone can tell,
 * and nothing the person does closes it. The page still closes it once the
 * answer is taken.
 */

function Held({ held, closes }: { held: boolean; closes: boolean[] }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <Dialog
        open={open}
        held={held}
        onOpenChange={(next) => {
          closes.push(next);
          setOpen(next);
        }}
        title="Save question"
      >
        <input aria-label="Name" />
      </Dialog>
      <button type="button" onClick={() => setOpen(false)}>
        The page closes it
      </button>
    </>
  );
}

describe("a held dialog", () => {
  it("is busy, its close button is unavailable, and Escape and a click outside do nothing", async () => {
    const user = userEvent.setup();
    const closes: boolean[] = [];
    render(
      <TooltipProvider>
        <Held held closes={closes} />
      </TooltipProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Save question" });
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    const close = screen.getByRole("button", { name: "Close" }) as HTMLButtonElement;
    expect(close.disabled).toBe(true);

    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    await user.click(close);
    expect(closes).toEqual([]);
    expect(screen.getByRole("dialog", { name: "Save question" })).toBeDefined();
  });

  it("takes no input in its body, and gives the focus back once it no longer holds", () => {
    const shown = (held: boolean) => (
      <TooltipProvider>
        <Held held={held} closes={[]} />
      </TooltipProvider>
    );
    const { rerender } = render(shown(false));
    const dialog = screen.getByRole("dialog", { name: "Save question" });
    const name = screen.getByLabelText("Name");
    name.focus();
    rerender(shown(true));
    expect(name.closest("[inert]")).not.toBeNull();
    // Still in the dialog, so a key goes nowhere behind it.
    expect(document.activeElement).toBe(dialog);
    rerender(shown(false));
    expect(name.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(name);
  });

  it("holds all around a way to stop waiting, which can be pressed still", () => {
    const stopped: string[] = [];
    const shown = (held: boolean, line = "Sending") => (
      <TooltipProvider>
        <Dialog open onOpenChange={() => undefined} held={held} title="Make a link">
          <div>
            <input aria-label="Name" />
            <p>{line}</p>
            <div>
              {held ? (
                <button type="button" data-while-held="" onClick={() => stopped.push(line)}>
                  Stop
                </button>
              ) : null}
              <button type="submit">Make</button>
            </div>
          </div>
        </Dialog>
      </TooltipProvider>
    );
    const inert = (element: HTMLElement) => element.closest("[inert]") !== null;
    const { rerender } = render(shown(false));
    rerender(shown(true));
    const stop = screen.getByRole("button", { name: "Stop" });
    const parts = () => [
      inert(screen.getByLabelText("Name")),
      inert(screen.getByRole("button", { name: "Make", hidden: true })),
      inert(stop),
    ];
    expect(parts()).toEqual([true, true, false]);
    // Drawn again while the person is on it, it keeps the focus.
    stop.focus();
    rerender(shown(true, "Still sending"));
    expect(parts()).toEqual([true, true, false]);
    expect(document.activeElement).toBe(stop);
    fireEvent.click(stop);
    expect(stopped).toEqual(["Still sending"]);
    rerender(shown(false));
    expect(document.querySelector(".ui-dialog [inert]")).toBeNull();
  });

  it("closes as any dialog does once it no longer holds", async () => {
    const user = userEvent.setup();
    const closes: boolean[] = [];
    render(
      <TooltipProvider>
        <Held held={false} closes={closes} />
      </TooltipProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Save question" });
    expect(dialog.getAttribute("aria-busy")).toBeNull();
    await user.keyboard("{Escape}");
    expect(closes).toEqual([false]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("a confirmation whose action is on its way", () => {
  it("holds as a held dialog does", async () => {
    const user = userEvent.setup();
    const closes: boolean[] = [];
    let finish: () => void = () => undefined;
    render(
      <ConfirmDialog
        open
        onOpenChange={(next) => closes.push(next)}
        title="Move “Orders” to the trash?"
        description="You can restore it from the trash."
        confirmLabel="Move to trash"
        tone="danger"
        onConfirm={() =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
        }
      />,
    );
    await user.click(screen.getByRole("button", { name: "Move to trash" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    await user.keyboard("{Escape}");
    expect(closes).toEqual([]);
    finish();
    await waitFor(() => expect(closes).toEqual([false]));
  });

  it("takes no change of the choice it was given, until it is refused", async () => {
    const user = userEvent.setup();
    let refuse: (error: Error) => void = () => undefined;
    render(
      <ConfirmDialog
        open
        onOpenChange={() => undefined}
        title="Remove Ana?"
        description="This cannot be undone."
        confirmLabel="Remove"
        tone="danger"
        onConfirm={() =>
          new Promise<void>((_, reject) => {
            refuse = reject;
          })
        }
      >
        <input type="checkbox" aria-label="Keep what they made" />
      </ConfirmDialog>,
    );
    const choice = screen.getByRole("checkbox", { name: "Keep what they made" });
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(choice.closest("[inert]")).toBeNull();
    await user.click(remove);
    expect(choice.closest("[inert]")).not.toBeNull();
    // The button that works keeps the focus and says that it does.
    expect(remove.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(remove);
    refuse(new Error("Someone changed it."));
    expect((await screen.findByRole("alert")).textContent).toBe("Someone changed it.");
    expect(choice.closest("[inert]")).toBeNull();
  });
});

it("reports the layer covering the page, leaving the top drawer or dialog visible", async () => {
  const view = (drawer: boolean, dialog: boolean) => (
    <TooltipProvider>
      <div>Card</div>
      <Drawer open={drawer} onOpenChange={() => {}} title="Settings">
        <div>Controls</div>
      </Drawer>
      <Dialog open={dialog} onOpenChange={() => {}} title="Expanded">
        <div>Expanded answer</div>
      </Dialog>
    </TooltipProvider>
  );
  const { rerender } = render(view(true, false));
  const page: boolean[] = [];
  const drawer: boolean[] = [];
  const stopPage = watchCoverage(screen.getByText("Card"), (covered) => page.push(covered));
  const stopDrawer = watchCoverage(screen.getByText("Controls"), (covered) => drawer.push(covered));
  try {
    expect(page).toEqual([true]);
    expect(drawer).toEqual([false]);
    rerender(view(true, true));
    await waitFor(() => expect(drawer).toEqual([false, true]));
    rerender(view(true, false));
    await waitFor(() => expect(drawer).toEqual([false, true, false]));
    expect(page).toEqual([true]);
    rerender(view(false, false));
    await waitFor(() => expect(page).toEqual([true, false]));
  } finally {
    stopDrawer();
    stopPage();
  }
});

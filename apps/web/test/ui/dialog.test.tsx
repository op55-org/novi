import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Drawer } from "../../src/features/dashboards/Drawer.tsx";
import { ConfirmDialog, Dialog } from "../../src/ui/Dialog.tsx";
import { watchCoverage } from "../../src/ui/floating.tsx";
import { createToaster, ToastProvider } from "../../src/ui/Toast.tsx";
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

describe("Escape in a dialog while toasts show", () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  // `act` ends what React has left to do before a test goes on; these press keys before that.
  beforeEach(() => {
    environment.IS_REACT_ACT_ENVIRONMENT = false;
  });
  afterEach(() => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  });
  const failure = (title: string) => ({ title, tone: "error" as const });
  const pressEscape = () =>
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

  /** Runs `then` as soon as it is on the page, before React goes on. */
  function Shown({ then }: { then: () => void }) {
    useLayoutEffect(() => queueMicrotask(then), [then]);
    return null;
  }

  it.each(["dialog", "alertdialog"] as const)(
    "closes a %s a toast opened, pressed as soon as it is shown",
    async (role) => {
      const toaster = createToaster();
      const closes: boolean[] = [];
      let shown = 0;
      const press = () => {
        shown++;
        pressEscape();
      };
      let ask: () => void = () => undefined;
      function Page() {
        const [open, setOpen] = useState(false);
        ask = () => setOpen(true);
        const props = {
          open,
          onOpenChange: (next: boolean) => {
            closes.push(next);
            setOpen(next);
          },
          title: "Leave without saving?",
          description: "Your changes will be lost.",
          children: <Shown then={press} />,
        };
        return role === "dialog" ? (
          <Dialog {...props} />
        ) : (
          <ConfirmDialog {...props} confirmLabel="Leave" onConfirm={async () => undefined} />
        );
      }
      render(
        <TooltipProvider>
          <ToastProvider toaster={toaster}>
            <Page />
          </ToastProvider>
        </TooltipProvider>,
      );
      toaster.show(failure("Novi could not read the filters"), 0);
      toaster.show(
        {
          ...failure("Novi could not save the dashboard"),
          // The router asks before leaving once the press is over.
          action: { label: "Open it", onAction: () => window.setTimeout(ask, 0) },
        },
        0,
      );
      const opener = await screen.findByRole("button", { name: "Open it" });
      opener.focus();
      opener.click();
      await waitFor(() => expect(shown).toBe(1));
      await waitFor(() => expect(screen.queryByRole(role)).toBeNull());
      expect(closes).toEqual([false]);
      expect(screen.getByText("Novi could not read the filters")).toBeTruthy();
    },
  );

  it("closes the dialog and leaves a toast that came after it, which the next press puts away", async () => {
    const toaster = createToaster();
    const closes: boolean[] = [];
    render(
      <TooltipProvider>
        <ToastProvider toaster={toaster}>
          <Held held={false} closes={closes} />
        </ToastProvider>
      </TooltipProvider>,
    );
    toaster.show(failure("Novi could not save “Sales”"), 0);
    await screen.findByText("Novi could not save “Sales”");
    const settled = () => new Promise((done) => window.setTimeout(done, 50));
    await settled();
    pressEscape();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(closes).toEqual([false]);
    expect(screen.getByText("Novi could not save “Sales”")).toBeTruthy();
    await settled();
    pressEscape();
    await waitFor(() => expect(screen.queryByText("Novi could not save “Sales”")).toBeNull());
  });

  it("closes the dialog once, pressed while the keyboard is still in the toast", async () => {
    const toaster = createToaster();
    const closes: boolean[] = [];
    render(
      <TooltipProvider>
        <ToastProvider toaster={toaster}>
          <Held held={false} closes={closes} />
        </ToastProvider>
      </TooltipProvider>,
    );
    toaster.show(failure("Novi could not save “Sales”"), 0);
    // Hidden from assistive technology, as all the page is under a dialog.
    const dismiss = await screen.findByRole("button", { name: "Dismiss", hidden: true });
    await new Promise((done) => window.setTimeout(done, 50));
    dismiss.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(closes).toEqual([false]);
    expect(screen.getByText("Novi could not save “Sales”")).toBeTruthy();
  });

  it("does nothing while the dialog holds, and leaves the toast", async () => {
    const toaster = createToaster();
    const closes: boolean[] = [];
    render(
      <TooltipProvider>
        <ToastProvider toaster={toaster}>
          <Held held closes={closes} />
        </ToastProvider>
      </TooltipProvider>,
    );
    toaster.show(failure("Novi could not save “Sales”"), 0);
    await screen.findByText("Novi could not save “Sales”");
    await new Promise((done) => window.setTimeout(done, 50));
    pressEscape();
    await new Promise((done) => window.setTimeout(done, 50));
    expect(closes).toEqual([]);
    expect(screen.getByRole("dialog", { name: "Save question" })).toBeTruthy();
    expect(screen.getByText("Novi could not save “Sales”")).toBeTruthy();
  });
});

describe("focus after a confirmation removes what opened it", () => {
  /** Rows removed after a confirmation, in a dialog or on the page itself. */
  function Removing({ inDialog }: { inDialog: boolean }) {
    const [kept, setKept] = useState(true);
    const [asking, setAsking] = useState(false);
    const rows = (
      <>
        {kept ? (
          <button type="button" onClick={() => setAsking(true)}>
            Remove filter
          </button>
        ) : null}
        <button type="button">Save</button>
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title="Remove the filter?"
          description="The report may include more rows."
          confirmLabel="Remove"
          onConfirm={async () => setKept(false)}
        />
      </>
    );
    return (
      <TooltipProvider>
        <main tabIndex={-1}>{inDialog ? null : rows}</main>
        <Dialog open={inDialog} onOpenChange={() => {}} title="Edit subscription">
          {rows}
        </Dialog>
      </TooltipProvider>
    );
  }
  const remove = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove filter" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    return user;
  };

  it("stays in the dialog that is still open, never on the page hidden behind it", async () => {
    render(<Removing inDialog />);
    const user = await remove();
    expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Edit subscription" }));
    // The keyboard carries on from there.
    await user.tab();
    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
  });

  it("goes to the page's main area when no dialog covers it", async () => {
    render(<Removing inDialog={false} />);
    await remove();
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });
});

it("does not report as covered what is inert beside a panel and still looked at", () => {
  render(
    <>
      <div inert data-in-view="">
        <p>Beside</p>
      </div>
      <div inert>
        <p>Under</p>
      </div>
    </>,
  );
  const said: Record<string, boolean> = {};
  for (const name of ["Beside", "Under"]) {
    watchCoverage(screen.getByText(name), (covered) => {
      said[name] = covered;
    })();
  }
  expect(said).toEqual({ Beside: false, Under: true });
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

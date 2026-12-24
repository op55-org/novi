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

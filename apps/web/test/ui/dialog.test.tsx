import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { ConfirmDialog, Dialog } from "../../src/ui/Dialog.tsx";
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

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { describe, expect, it } from "vitest";
import { Dialog } from "../../src/ui/Dialog.tsx";
import { IconButton } from "../../src/ui/IconButton.tsx";
import { Menu } from "../../src/ui/Menu.tsx";
import { TooltipProvider } from "../../src/ui/Tooltip.tsx";

/**
 * A card's menu button, with a tooltip, beside a button before it; a
 * choice that opens a dialog; and "k" opening the dialog from anywhere, as
 * a shortcut does.
 */
function Card() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "k") setOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <TooltipProvider>
      <button type="button">Before</button>
      <Menu
        trigger={<IconButton label="Options for Orders" icon={<span aria-hidden>…</span>} />}
        entries={[
          { label: "Refresh", onSelect: () => {} },
          { label: "Expand", onSelect: () => setOpen(true) },
        ]}
      />
      <Dialog open={open} onOpenChange={setOpen} title="Orders">
        <button type="button">Inside</button>
      </Dialog>
    </TooltipProvider>
  );
}

/** The tooltip drawn, if any: a modal dialog hides what is outside it from assistive technology, not from sight. */
const tooltip = () => screen.queryByRole("tooltip", { hidden: true });

describe("a tooltip", () => {
  it("opens on focus the keyboard moved there, and not on focus a closing menu hands back", async () => {
    render(<Card />);
    const user = userEvent.setup();
    screen.getByRole("button", { name: "Before" }).focus();
    await user.tab();
    expect((await screen.findByRole("tooltip")).textContent).toBe("Options for Orders");

    // Chosen from by the keyboard: focus comes back to the button, and no tooltip with it.
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Options for Orders" }));
    expect(tooltip()).toBeNull();

    // Closed by Escape: the same.
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Options for Orders" }));
    expect(tooltip()).toBeNull();

    // Moved away and back by the keyboard, it shows again.
    await user.tab({ shift: true });
    await user.tab();
    expect(await screen.findByRole("tooltip")).toBeTruthy();
  });

  it("does not open over a dialog when a choice opens one and the dialog hands focus back", async () => {
    render(<Card />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Options for Orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    await screen.findByRole("dialog", { name: "Orders" });
    expect(tooltip()).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tooltip()).toBeNull();
    // The menu again, by the keyboard from the button focus came back to.
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    await screen.findByRole("dialog", { name: "Orders" });
    expect(tooltip()).toBeNull();
  });

  it("closes when a dialog opens over it", async () => {
    render(<Card />);
    const user = userEvent.setup();
    await user.hover(screen.getByRole("button", { name: "Options for Orders" }));
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    await user.keyboard("k");
    await screen.findByRole("dialog", { name: "Orders" });
    await waitFor(() => expect(tooltip()).toBeNull());
  });

  it("shows while a finger rests on its control, whose press then does nothing else", async () => {
    render(<Card />);
    const control = screen.getByRole("button", { name: "Options for Orders" });
    const finger = { pointerType: "touch", button: 0 };
    fireEvent.pointerDown(control, finger);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Options for Orders");
    fireEvent.pointerUp(control, finger);
    fireEvent.click(control);
    expect(tooltip()).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();

    // Another finger lifted elsewhere ends nothing: this one still rests there.
    fireEvent.pointerDown(control, { ...finger, pointerId: 1 });
    fireEvent.pointerUp(document.body, { ...finger, pointerId: 2 });
    expect(await screen.findByRole("tooltip")).toBeTruthy();
    fireEvent.pointerUp(control, { ...finger, pointerId: 1 });
    expect(tooltip()).toBeNull();
    fireEvent.click(control);

    // A tap opens the menu, as the finger lifts and not before: it may be the start of a scroll.
    fireEvent.pointerDown(control, finger);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.pointerUp(control, finger);
    fireEvent.click(control);
    expect(await screen.findByRole("menu")).toBeDefined();
    expect(tooltip()).toBeNull();
  });
});

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Dialog } from "../../src/ui/Dialog.tsx";
import { FloatingContainer } from "../../src/ui/floating.tsx";
import { Menu } from "../../src/ui/Menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../src/ui/Popover.tsx";
import { TooltipProvider } from "../../src/ui/Tooltip.tsx";

/** A page part that provides itself as the container, with a popover, a menu, and a dialog in it. */
function Part() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Part" ref={setElement}>
      <FloatingContainer element={element}>
        <Popover>
          <PopoverTrigger>Filter</PopoverTrigger>
          <PopoverContent aria-label="Filter">Values</PopoverContent>
        </Popover>
        <Menu
          trigger={<button type="button">Options</button>}
          entries={[{ label: "Refresh", onSelect: () => {} }]}
        />
        <button type="button" onClick={() => setOpen(true)}>
          Rename
        </button>
        <Dialog open={open} onOpenChange={setOpen} title="Rename">
          <p>Name</p>
        </Dialog>
      </FloatingContainer>
    </section>
  );
}

describe("floating parts", () => {
  it("attach to the container a page provides, and take the keyboard there", async () => {
    render(
      <TooltipProvider>
        <Part />
      </TooltipProvider>,
    );
    const part = screen.getByRole("region", { name: "Part" });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Filter" }));
    const popover = await screen.findByRole("dialog", { name: "Filter" });
    expect(part.contains(popover)).toBe(true);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = await screen.findByRole("menu");
    expect(part.contains(menu)).toBe(true);
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename" });
    expect(part.contains(dialog)).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("attach to the body without one", async () => {
    render(
      <Popover>
        <PopoverTrigger>Filter</PopoverTrigger>
        <PopoverContent aria-label="Filter">Values</PopoverContent>
      </Popover>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    const popover = await screen.findByRole("dialog", { name: "Filter" });
    expect(popover.closest("body > div")?.parentElement).toBe(document.body);
  });

  it("bring a menu's control fully into view before the menu opens, by pointer or key", async () => {
    render(
      <Menu
        trigger={<button type="button">Add</button>}
        entries={[{ label: "Heading", onSelect: () => {} }]}
      />,
    );
    const control = screen.getByRole("button", { name: "Add" });
    // The page has no layout here: what is asked of the control, and when, is what is seen.
    const asked: { options: unknown; open: boolean }[] = [];
    control.scrollIntoView = (options?: boolean | ScrollIntoViewOptions) => {
      asked.push({ options, open: screen.queryByRole("menu") !== null });
    };
    const user = userEvent.setup();

    await user.click(control);
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    control.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");

    const least = { block: "nearest", inline: "nearest" };
    expect(asked).toEqual([
      { options: least, open: false },
      { options: least, open: false },
    ]);
  });
});

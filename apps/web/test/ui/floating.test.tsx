import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog } from "../../src/ui/Dialog.tsx";
import { FloatingContainer } from "../../src/ui/floating.tsx";
import { Menu } from "../../src/ui/Menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../src/ui/Popover.tsx";
import { Select } from "../../src/ui/Select.tsx";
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

/** Shows an element full screen, or nothing, as a browser does: one taken from the page is not shown. */
function showFullScreen(element: Element | null) {
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => (element?.isConnected ? element : null),
  });
  act(() => void document.dispatchEvent(new Event("fullscreenchange")));
}
afterEach(() => {
  Reflect.deleteProperty(document, "fullscreenElement");
});

describe("floating parts", () => {
  it.each([
    { what: "full screen", ended: false },
    { what: "full screen before", ended: true },
  ])(
    "keep a dialog of the app's own open and working when another page takes the place of one $what",
    async ({ ended }) => {
      let open: (page: string) => void = () => {};
      function App() {
        const [page, setPage] = useState("Dashboard");
        const [searching, setSearching] = useState(false);
        open = setPage;
        return (
          <TooltipProvider>
            <section key={page} aria-label={page}>
              <button type="button" onClick={() => setSearching(true)}>
                Search
              </button>
            </section>
            <Dialog open={searching} onOpenChange={setSearching} title="Search">
              <p>Names</p>
            </Dialog>
          </TooltipProvider>
        );
      }
      render(<App />);
      const user = userEvent.setup();
      const dashboard = screen.getByRole("region", { name: "Dashboard" });
      showFullScreen(dashboard);
      await user.click(screen.getByRole("button", { name: "Search" }));
      expect(dashboard.contains(await screen.findByRole("dialog", { name: "Search" }))).toBe(true);
      if (ended) showFullScreen(null);

      act(() => open("Home"));
      if (!ended) act(() => void document.dispatchEvent(new Event("fullscreenchange")));
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      expect(dialog.isConnected).toBe(true);
      await user.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
      // The page is let go: its button is heard, and shown to assistive technology.
      await user.click(screen.getByRole("button", { name: "Search" }));
      expect(await screen.findByRole("dialog", { name: "Search" })).toBeDefined();
    },
  );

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

/** A condition and the value it needs, as a filter asks for them. */
function Condition() {
  const [condition, setCondition] = useState("between");
  return (
    <>
      <Select
        aria-label="Condition"
        value={condition}
        onValueChange={setCondition}
        options={[
          { value: "between", label: "is between" },
          { value: "over", label: "is more than" },
        ]}
      />
      <input aria-label="Value" />
    </>
  );
}

describe("a select's list, once an option is chosen", () => {
  /** Chooses "is more than", and returns at once: before the list gives focus back. */
  async function choose() {
    render(<Condition />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Condition" }));
    const option = await screen.findByRole("option", { name: "is more than" });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter" });
    expect(screen.queryByRole("listbox")).toBeNull();
  }

  it("gives focus back to its button", async () => {
    await choose();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Condition" })),
    );
  });

  it("leaves focus where a key moved it before then", async () => {
    await choose();
    const value = screen.getByRole("textbox", { name: "Value" });
    value.focus();
    // Asked for after the list asked for its own turn, so it comes after it.
    await new Promise((next) => setTimeout(next, 0));
    expect(document.activeElement).toBe(value);
  });
});

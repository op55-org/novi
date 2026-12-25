import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { Dialog } from "../../src/ui/Dialog.tsx";
import { FloatingContainer } from "../../src/ui/floating.tsx";
import { Menu } from "../../src/ui/Menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../src/ui/Popover.tsx";
import { Select } from "../../src/ui/Select.tsx";
import { TooltipProvider } from "../../src/ui/Tooltip.tsx";
import { useValueFocus } from "../../src/ui/valueFocus.ts";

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

  /** The same, in a form that says where the value goes: a field for one condition, two for the other. */
  function Leading({ start = "between" }: { start?: string | null }) {
    const [condition, setCondition] = useState(start);
    const form = useValueFocus<HTMLFormElement>();
    return (
      <form ref={form}>
        <Select
          aria-label="Condition"
          value={condition}
          onValueChange={setCondition}
          leadsTo={form}
          options={[
            { value: "between", label: "is between" },
            { value: "over", label: "is more than" },
            { value: "none", label: "is missing" },
          ]}
        />
        {condition === "between" ? <input key="from" aria-label="From" /> : null}
        {condition === "over" ? <input key="value" aria-label="Value" /> : null}
      </form>
    );
  }

  it("hands the keyboard to the field that takes its value before another key can come", async () => {
    render(<Leading />);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "From" }));
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Condition" }));
    const option = await screen.findByRole("option", { name: "is more than" });
    option.focus();
    // What a screen reader is told of: hidden, as all but an open list is, it would be told of nothing.
    const reached: string[] = [];
    document.addEventListener("focusin", ({ target }) => {
      if (
        target instanceof Element &&
        target.localName === "input" &&
        !target.closest("[aria-hidden]")
      )
        reached.push(target.getAttribute("aria-label") ?? "");
    });
    const enter = createEvent.keyDown(option, { key: "Enter" });
    fireEvent(option, enter);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Value" }));
    expect(reached).toEqual(["Value"]);
    // Otherwise the page goes on with the key where focus is now, and sends the form.
    expect(enter.defaultPrevented).toBe(true);
    await new Promise((next) => setTimeout(next, 0));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Value" }));
  });

  it("hands it on after a first choice too, where nothing was chosen before", async () => {
    render(<Leading start={null} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Condition" }));
    const option = await screen.findByRole("option", { name: "is more than" });
    option.focus();
    fireEvent.keyDown(option, { key: "Enter" });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Value" }));
  });

  it("keeps the keyboard when no field takes a value, or nothing was chosen from the list", async () => {
    render(<Leading />);
    const user = userEvent.setup();
    const condition = screen.getByRole("combobox", { name: "Condition" });
    await user.click(condition);
    await user.click(await screen.findByRole("option", { name: "is missing" }));
    await waitFor(() => expect(document.activeElement).toBe(condition));
    await user.click(condition);
    await user.click(await screen.findByRole("option", { name: "is between" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "From" })),
    );
    await user.click(condition);
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(condition));
    // A letter typed on the closed select changes it, and the next letter is typed there too.
    fireEvent.keyDown(condition, { key: "i" });
    await screen.findByRole("textbox", { name: "Value" });
    expect(document.activeElement).toBe(condition);
  });
});

describe("a value chosen from a list that is read first", () => {
  /** A condition whose values are read once it is chosen; `read` says what has come of that. */
  function Listed({
    read,
    select = true,
  }: {
    read: "reading" | "some" | "none";
    select?: boolean;
  }) {
    const [condition, setCondition] = useState("between");
    const form = useValueFocus<HTMLFormElement>();
    const values = {
      reading: <p key="reading" role="status" aria-busy="true" />,
      some: <input key="some" type="checkbox" aria-label="Completed" />,
      none: <p key="none">No values to choose from.</p>,
    };
    return (
      <form ref={form}>
        {select ? (
          <Select
            aria-label="Condition"
            value={condition}
            onValueChange={setCondition}
            leadsTo={form}
            options={[
              { value: "between", label: "is between" },
              { value: "one of", label: "is one of" },
            ]}
          />
        ) : null}
        {condition === "between" ? <input aria-label="From" /> : values[read]}
        <button type="button">Add</button>
      </form>
    );
  }

  /** Chooses "is one of" while its values are being read. */
  async function choose(around = (form: ReactElement) => form) {
    const view = render(around(<Listed read="reading" />));
    const user = userEvent.setup();
    const condition = await screen.findByRole("combobox", { name: "Condition" });
    await user.click(condition);
    await user.click(await screen.findByRole("option", { name: "is one of" }));
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("status"));
    return { view, user, condition };
  }
  /** Asked for after a closed list and a page that changed asked for theirs, so it comes after them. */
  const settled = () => new Promise((next) => setTimeout(next, 0));

  it("has the keyboard once it can be chosen; the select has it back where there is none", async () => {
    const some = await choose();
    // What else changes meanwhile is not the end of the reading.
    some.condition.closest("form")?.append(document.createElement("p"));
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("status"));
    some.view.rerender(<Listed read="some" />);
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Completed" }));
    some.view.unmount();

    const none = await choose();
    none.view.rerender(<Listed read="none" />);
    await settled();
    expect(document.activeElement).toBe(none.condition);
  });

  it("has it in a dialog too, which takes the keyboard itself when what had it goes", async () => {
    const inDialog = (form: ReactElement) => (
      <TooltipProvider>
        <Dialog open onOpenChange={() => {}} title="Limit rows">
          {form}
        </Dialog>
      </TooltipProvider>
    );
    const { view } = await choose(inDialog);
    view.rerender(inDialog(<Listed read="some" />));
    await settled();
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "Completed" }));
  });

  it.each(["some", "none"] as const)(
    "takes nothing from a person who went elsewhere first, with %s to choose from",
    async (read) => {
      const { view, user } = await choose();
      await user.tab();
      const add = screen.getByRole("button", { name: "Add" });
      expect(document.activeElement).toBe(add);
      view.rerender(<Listed read={read} />);
      await settled();
      expect(document.activeElement).toBe(add);
      view.unmount();

      // Nor from one who then left the page's controls altogether.
      const left = await choose();
      screen.getByRole("button", { name: "Add" }).focus();
      screen.getByRole("button", { name: "Add" }).blur();
      left.view.rerender(<Listed read={read} />);
      await settled();
      expect(document.activeElement).toBe(document.body);
    },
  );

  it("does not have it once the select has left the page", async () => {
    const { view } = await choose();
    view.rerender(<Listed read="reading" select={false} />);
    view.rerender(<Listed read="some" select={false} />);
    await settled();
    expect(document.activeElement).toBe(document.body);
  });
});

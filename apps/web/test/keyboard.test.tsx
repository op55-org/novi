import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  Button,
  Combobox,
  type Command,
  CommandPalette,
  type CommandSearch,
  ConfirmDialog,
  Dialog,
  DialogFooter,
  Field,
  Menu,
  Phrase,
  PhraseAdd,
  Select,
  Sentence,
  TextField,
  TooltipProvider,
  useCommandPaletteShortcut,
} from "../src/ui/index.ts";

const wrap = (node: ReactNode) => render(<TooltipProvider>{node}</TooltipProvider>);

describe("Phrase", () => {
  function Question({ onRemove }: { onRemove?: () => void }) {
    return (
      <Sentence>
        <Phrase kind="Measure" editor={<button type="button">Sum</button>}>
          Sum of Total
        </Phrase>{" "}
        from{" "}
        <Phrase kind="Filter" editor={<p>Status is Paid</p>} onRemove={onRemove}>
          Status is Paid
        </Phrase>{" "}
        <PhraseAdd label="Add a filter" editor={<p>Choose a field</p>} />
      </Sentence>
    );
  }

  it("is reached with Tab and is announced with its role in the sentence", async () => {
    const user = userEvent.setup();
    wrap(<Question />);
    await user.tab();
    const phrase = screen.getByRole("button", { name: "Measure: Sum of Total" });
    expect(document.activeElement).toBe(phrase);
    const hint = document.getElementById(phrase.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("Measure");
  });

  it("opens its editor on Enter and on Space, and Escape returns focus to it", async () => {
    const user = userEvent.setup();
    wrap(<Question />);
    const phrase = screen.getByRole("button", { name: "Measure: Sum of Total" });
    phrase.focus();
    await user.keyboard("{Enter}");
    const editor = await screen.findByRole("dialog", { name: "Measure" });
    expect(editor).toBeTruthy();
    expect(phrase.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(phrase);

    await user.keyboard(" ");
    expect(await screen.findByRole("dialog", { name: "Measure" })).toBeTruthy();
  });

  it("opens its editor when clicked", async () => {
    const user = userEvent.setup();
    wrap(<Question />);
    await user.click(screen.getByRole("button", { name: "Filter: Status is Paid" }));
    expect(await screen.findByRole("dialog", { name: "Filter" })).toBeTruthy();
  });

  it("removes its part on Delete, or from the editor's Remove", async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    wrap(<Question onRemove={onRemove} />);
    const phrase = screen.getByRole("button", { name: "Filter: Status is Paid" });
    expect(phrase.getAttribute("aria-keyshortcuts")).toBe("Delete");
    phrase.focus();
    await user.keyboard("{Delete}");
    expect(onRemove).toHaveBeenCalledTimes(1);

    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    expect(onRemove).toHaveBeenCalledTimes(2);
  });

  it("does nothing on Delete when its part cannot be removed", async () => {
    const user = userEvent.setup();
    wrap(<Question />);
    const phrase = screen.getByRole("button", { name: "Measure: Sum of Total" });
    phrase.focus();
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(phrase.getAttribute("aria-keyshortcuts")).toBeNull();
  });

  it("offers to add a part with a named button", async () => {
    const user = userEvent.setup();
    wrap(<Question />);
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    expect(await screen.findByRole("dialog", { name: "Add a filter" })).toBeTruthy();
  });
});

describe("Combobox", () => {
  function Pick() {
    const [value, setValue] = useState<string | null>(null);
    return (
      <Combobox
        aria-label="Column of Orders"
        searchLabel="Search columns"
        value={value}
        onValueChange={setValue}
        options={[
          { value: "id", label: "ID" },
          { value: "customer", label: "Customer ID" },
        ]}
      />
    );
  }

  it("opens a list named as it is, chooses with the keyboard, and returns focus to it", async () => {
    wrap(<Pick />);
    const user = userEvent.setup();
    await user.tab();
    const trigger = screen.getByRole("combobox", { name: "Column of Orders" });
    expect(document.activeElement).toBe(trigger);
    await user.keyboard("{ArrowDown}");
    const list = await screen.findByRole("dialog", { name: "Column of Orders" });
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Search columns" }));
    expect(list.contains(document.activeElement)).toBe(true);
    await user.keyboard("cust{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe("Customer ID");
  });
});

/**
 * What assistive technology is told of a select-only combobox's trigger
 * (WAI-ARIA APG), beside the name a lookup by role and name checks: its
 * value, the text it shows apart from icons hidden from it; whether its
 * popup is open; the popup it names while open; and the kind of popup.
 */
function told(trigger: HTMLElement) {
  const shown = trigger.cloneNode(true) as HTMLElement;
  for (const hidden of shown.querySelectorAll("[aria-hidden='true']")) hidden.remove();
  return {
    value: shown.textContent?.trim(),
    expanded: trigger.getAttribute("aria-expanded"),
    controls: trigger.getAttribute("aria-controls"),
    popup: trigger.getAttribute("aria-haspopup"),
  };
}

describe("a select-only combobox: the shared combobox and the app's select", () => {
  function Both() {
    const [column, setColumn] = useState<string | null>(null);
    const [condition, setCondition] = useState<string | null>("between");
    return (
      <>
        <Field label="Column of Orders">
          <Combobox
            value={column}
            onValueChange={setColumn}
            placeholder="Choose a column"
            searchLabel="Search columns"
            options={[
              { value: "id", label: "ID" },
              { value: "customer", label: "Customer ID" },
            ]}
          />
        </Field>
        <Field label="Condition">
          <Select
            value={condition}
            onValueChange={setCondition}
            options={[
              { value: "between", label: "is between" },
              { value: "over", label: "is more than" },
            ]}
          />
        </Field>
      </>
    );
  }

  it("is named by its label, with the chosen option's label as its value, and names its popup while open", async () => {
    wrap(<Both />);
    const user = userEvent.setup();
    const column = screen.getByRole("combobox", { name: "Column of Orders" });
    const condition = screen.getByRole("combobox", { name: "Condition" });
    // Nothing chosen: the placeholder.
    expect(told(column)).toEqual({
      value: "Choose a column",
      expanded: "false",
      controls: null,
      popup: "dialog",
    });
    expect(told(condition)).toMatchObject({
      value: "is between",
      expanded: "false",
      controls: null,
    });
    await user.tab();
    expect(document.activeElement).toBe(column);
    await user.keyboard("{ArrowDown}");
    const popup = await screen.findByRole("dialog", { name: "Column of Orders" });
    // The search inside is a combobox of its own, named apart from the trigger.
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Search columns" }));
    expect(told(column)).toEqual({
      value: "Choose a column",
      expanded: "true",
      controls: popup.id,
      popup: "dialog",
    });
    await user.keyboard("cust{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(told(column)).toEqual({
      value: "Customer ID",
      expanded: "false",
      controls: null,
      popup: "dialog",
    });
  });
});

describe("Menu", () => {
  function Actions({ onRename, onTrash }: { onRename: () => void; onTrash: () => void }) {
    return (
      <Menu
        trigger={<Button>Actions</Button>}
        entries={[
          { label: "Rename", onSelect: onRename },
          { label: "Duplicate", onSelect: () => {}, disabled: true },
          { kind: "separator" },
          { label: "Move to trash", onSelect: onTrash, danger: true },
        ]}
      />
    );
  }

  it("opens from the keyboard, moves with the arrows, skips what is disabled, and chooses with Enter", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    const onTrash = vi.fn();
    wrap(<Actions onRename={onRename} onTrash={onTrash} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(menu).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Rename"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("Move to trash");
    await user.keyboard("{Enter}");
    expect(onTrash).toHaveBeenCalledTimes(1);
    expect(onRename).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Escape and returns focus to its button", async () => {
    const user = userEvent.setup();
    wrap(<Actions onRename={() => {}} onTrash={() => {}} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe("Dialog", () => {
  function Rename() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Rename</Button>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="Rename collection"
          description="People see the new name."
        >
          <Field label="Name">
            <TextField defaultValue="Sales" />
          </Field>
          <DialogFooter>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary">Save</Button>
          </DialogFooter>
        </Dialog>
      </>
    );
  }

  it("starts on its first field, keeps focus inside, and Escape returns to what opened it", async () => {
    const user = userEvent.setup();
    wrap(<Rename />);
    const opener = screen.getByRole("button", { name: "Rename" });
    opener.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    expect(dialog.getAttribute("aria-describedby")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Name" })),
    );
    // Tab cycles through the dialog's controls and never leaves it.
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("returns focus to the menu's button when a menu item opened it", async () => {
    function FromMenu() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button>Elsewhere</Button>
          <Menu
            trigger={<Button>Actions</Button>}
            entries={[{ label: "Rename", onSelect: () => setOpen(true) }]}
          />
          <Dialog open={open} onOpenChange={setOpen} title="Rename collection">
            <Field label="Name">
              <TextField defaultValue="Sales" />
            </Field>
          </Dialog>
        </>
      );
    }
    const user = userEvent.setup();
    wrap(<FromMenu />);
    // Something else had focus last: the dialog must still return to the menu's button.
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    await screen.findByRole("dialog", { name: "Rename collection" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  describe("confirmation", () => {
    function Trash({ onConfirm }: { onConfirm: () => Promise<unknown> }) {
      const [open, setOpen] = useState(true);
      return (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          tone="danger"
          title="Move “Sales” to the trash?"
          description="It and everything in it move to the trash."
          confirmLabel="Move to trash"
          onConfirm={onConfirm}
        />
      );
    }

    it("names what will happen, and has Cancel focused so Enter alone destroys nothing", async () => {
      const user = userEvent.setup();
      const onConfirm = vi.fn(async () => {});
      wrap(<Trash onConfirm={onConfirm} />);
      const dialog = await screen.findByRole("alertdialog", { name: "Move “Sales” to the trash?" });
      expect(dialog.textContent).toContain("It and everything in it move to the trash.");
      await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it("runs the action from its named button and closes when it is done", async () => {
      const user = userEvent.setup();
      const onConfirm = vi.fn(async () => {});
      wrap(<Trash onConfirm={onConfirm} />);
      await user.click(await screen.findByRole("button", { name: "Move to trash" }));
      expect(onConfirm).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("stays open and says why when the action fails", async () => {
      const user = userEvent.setup();
      wrap(
        <Trash
          onConfirm={async () =>
            Promise.reject(new Error("You can no longer edit this collection."))
          }
        />,
      );
      await user.click(await screen.findByRole("button", { name: "Move to trash" }));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "You can no longer edit this collection.",
      );
      expect(screen.getByRole("alertdialog")).toBeTruthy();
    });
  });
});

describe("CommandPalette", () => {
  function Palette({
    commands,
    searches,
  }: {
    commands: Command[];
    searches?: CommandSearch[];
  }) {
    const [open, setOpen] = useState(false);
    useCommandPaletteShortcut(setOpen);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Search</Button>
        <CommandPalette
          open={open}
          onOpenChange={setOpen}
          commands={commands}
          searches={searches}
        />
      </>
    );
  }

  const commands = (run: (id: string) => void): Command[] =>
    ["Home", "Browse data", "New question", "New dashboard"].map((label) => ({
      id: label,
      label,
      group: label.startsWith("New") ? "Create" : "Go to",
      run: () => run(label),
    }));

  it("opens with Ctrl K, moves with the arrows, and runs a command with Enter", async () => {
    const user = userEvent.setup();
    const run = vi.fn();
    wrap(<Palette commands={commands(run)} />);
    await user.keyboard("{Control>}k{/Control}");
    const input = await screen.findByRole("combobox", { name: "Search and commands" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    const active = () =>
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent;
    expect(active()).toBe("Home");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(active()).toBe("New question");
    await user.keyboard("{ArrowUp}");
    expect(active()).toBe("Browse data");
    await user.keyboard("{Enter}");
    expect(run).toHaveBeenCalledWith("Browse data");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("wraps from the last command to the first", async () => {
    const user = userEvent.setup();
    wrap(<Palette commands={commands(() => {})} />);
    await user.click(screen.getByRole("button", { name: "Search" }));
    const input = await screen.findByRole("combobox");
    await user.keyboard("{ArrowUp}");
    expect(
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent,
    ).toBe("New dashboard");
    await user.keyboard("{ArrowDown}");
    expect(
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent,
    ).toBe("Home");
  });

  it("narrows the commands as you type and says when nothing matches", async () => {
    const user = userEvent.setup();
    wrap(<Palette commands={commands(() => {})} />);
    await user.keyboard("{Meta>}k{/Meta}");
    await user.type(await screen.findByRole("combobox"), "new dash");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "New dashboard",
    ]);
    await user.clear(screen.getByRole("combobox"));
    await user.type(screen.getByRole("combobox"), "zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByRole("status").textContent).toContain("Nothing matches");
  });

  it("lists search results, and aborts a search the next keystroke replaces", async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    const search = vi.fn(async (text: string, signal: AbortSignal) => {
      signals.push(signal);
      return [{ id: `q:${text}`, label: `Revenue by ${text}`, group: "Found", run: () => {} }];
    });
    wrap(<Palette commands={commands(() => {})} searches={[search]} />);
    await user.keyboard("{Control>}k{/Control}");
    const input = await screen.findByRole("combobox");
    await user.type(input, "month");
    expect(await screen.findByRole("option", { name: "Revenue by month" })).toBeTruthy();
    // Typing pauses before searching, so one search ran for the whole word.
    expect(search).toHaveBeenLastCalledWith("month", expect.anything());
    await user.type(input, "s");
    await screen.findByRole("option", { name: "Revenue by months" });
    expect(signals.slice(0, -1).every((signal) => signal.aborted)).toBe(true);
  });

  it("lists what each search finds as it answers, in order, and asks only one that failed again", async () => {
    const user = userEvent.setup();
    const found = (label: string, group: string): Command[] => [
      { id: label, label, group, run: () => {} },
    ];
    let answerTables: (results: Command[]) => void = () => {};
    const content = vi
      .fn<CommandSearch>()
      .mockRejectedValueOnce(new Error("Search is down."))
      .mockResolvedValue(found("Revenue by month", "Found"));
    const tables = vi.fn<CommandSearch>(
      () =>
        new Promise((resolve) => {
          answerTables = resolve;
        }),
    );
    wrap(<Palette commands={commands(() => {})} searches={[content, tables]} />);
    await user.keyboard("{Control>}k{/Control}");
    const input = await screen.findByRole("combobox");
    await user.type(input, "rev");
    // One failed while the other is still asked for: neither hides the other.
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("status").textContent).toBe("Searching…");
    act(() => answerTables(found("Revenue", "Tables")));
    expect(await screen.findByRole("option", { name: "Revenue" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("");

    await user.click(retry);
    expect(await screen.findByRole("option", { name: "Revenue by month" })).toBeTruthy();
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Revenue by month",
      "Revenue",
    ]);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(content).toHaveBeenCalledTimes(2);
    expect(tables).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and returns focus to what opened it", async () => {
    const user = userEvent.setup();
    wrap(<Palette commands={commands(() => {})} />);
    const opener = screen.getByRole("button", { name: "Search" });
    opener.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("combobox");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { describe, expect, it } from "vitest";
import { Drawer } from "../../src/features/dashboards/Drawer.tsx";
import {
  Button,
  Combobox,
  CommandPalette,
  ContextMenu,
  createToaster,
  Dialog,
  Menu,
  PhraseAdd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  type Toaster,
  ToastProvider,
  TooltipProvider,
} from "../../src/ui/index.ts";
import { FakeDashboardApi, openDashboard } from "../dashboards/harness.tsx";

/**
 * Escape closes what is on top of the page, once: a toast that shows over
 * it meanwhile stays, whatever is on top, and goes only when nothing else
 * is open.
 */

const settled = () => act(() => new Promise((done) => setTimeout(done, 50)));

/** Shows a toast over what is open, and waits until the page has taken it in. */
async function late(
  toaster: Toaster,
  title = "Created “Weekly”",
  tone: "success" | "error" = "success",
) {
  act(() => toaster.show({ title, tone }, toaster.scope()));
  await screen.findByText(title);
  await settled();
  return () => screen.queryByText(title);
}

function show(children: ReactNode) {
  const toaster = createToaster();
  render(
    <TooltipProvider>
      <ToastProvider toaster={toaster}>{children}</ToastProvider>
    </TooltipProvider>,
  );
  return { toaster, user: userEvent.setup() };
}

/** A surface the page opens and closes. */
function Opened({ of }: { of: (open: boolean, change: (open: boolean) => void) => ReactNode }) {
  const [open, setOpen] = useState(true);
  return of(open, setOpen);
}

const options = [
  { value: "a", label: "Orders" },
  { value: "b", label: "Customers" },
];
const entries = [{ label: "Rename", onSelect: () => undefined }];
const none = () => undefined;

type Role = "dialog" | "listbox" | "menu";
interface Surface {
  name: string;
  role: Role;
  draw: () => ReactNode;
  /** What opens it, where it is not open from the start. */
  by?: "button" | "combobox" | "place";
}

const surfaces: Surface[] = [
  {
    name: "a dialog",
    role: "dialog",
    draw: () => (
      <Opened
        of={(open, change) => (
          <Dialog open={open} onOpenChange={change} title="Move">
            <input aria-label="Name" />
          </Dialog>
        )}
      />
    ),
  },
  {
    name: "a panel beside the page",
    role: "dialog",
    draw: () => (
      <Opened
        of={(open, change) => (
          <Drawer open={open} onOpenChange={change} title="Status">
            <input aria-label="Name" />
          </Drawer>
        )}
      />
    ),
  },
  {
    name: "the command palette",
    role: "dialog",
    draw: () => (
      <Opened
        of={(open, change) => <CommandPalette open={open} onOpenChange={change} commands={[]} />}
      />
    ),
  },
  {
    name: "a popover the page does not follow",
    role: "dialog",
    by: "button",
    draw: () => (
      <Popover>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent aria-label="Status">Paid</PopoverContent>
      </Popover>
    ),
  },
  {
    name: "a part of the sentence",
    role: "dialog",
    by: "button",
    draw: () => <PhraseAdd label="Add a filter" editor="Fields" />,
  },
  {
    name: "a list that is searched",
    role: "dialog",
    by: "combobox",
    draw: () => <Combobox aria-label="Table" value={null} onValueChange={none} options={options} />,
  },
  {
    name: "a short list",
    role: "listbox",
    by: "combobox",
    draw: () => <Select aria-label="Table" value={null} onValueChange={none} options={options} />,
  },
  {
    name: "a menu",
    role: "menu",
    by: "button",
    draw: () => <Menu trigger={<Button>Open</Button>} entries={entries} />,
  },
  {
    name: "a menu of a place",
    role: "menu",
    by: "place",
    draw: () => (
      <ContextMenu entries={entries}>
        <p>Place</p>
      </ContextMenu>
    ),
  },
];

describe("Escape while a toast shows", () => {
  it.each(surfaces)("closes $name, then the toast", async ({ role, draw, by }) => {
    const { toaster, user } = show(draw());
    if (by === "place") fireEvent.contextMenu(screen.getByText("Place"));
    else if (by) await user.click(screen.getByRole(by));
    await screen.findByRole(role);
    await settled();
    const toast = await late(toaster);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole(role)).toBeNull());
    expect(toast()).not.toBeNull();
    await settled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(toast()).toBeNull());
  });

  it("closes what is open in a dialog before the dialog", async () => {
    const { toaster, user } = show(
      <Opened
        of={(open, change) => (
          <Dialog open={open} onOpenChange={change} title="New dashboard">
            <Popover>
              <PopoverTrigger>Shop</PopoverTrigger>
              <PopoverContent aria-label="Collections">Shop</PopoverContent>
            </Popover>
            <Menu trigger={<Button>More</Button>} entries={entries} />
          </Dialog>
        )}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "New dashboard" });
    for (const [opener, role, name] of [
      ["Shop", "dialog", "Collections"],
      ["More", "menu", "More"],
    ] as const) {
      await user.click(within(dialog).getByRole("button", { name: opener }));
      await screen.findByRole(role, { name });
      // Failures stay beside each other; a confirmation takes the place of the one before.
      const toast = await late(toaster, `Novi could not save “${opener}”`, "error");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole(role, { name })).toBeNull());
      expect(dialog.isConnected).toBe(true);
      expect(toast()).not.toBeNull();
      await settled();
    }
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it("is left to what took it inside the surface on top", async () => {
    const { toaster, user } = show(
      <Opened
        of={(open, change) => (
          <Dialog open={open} onOpenChange={change} title="Formula">
            <input aria-label="Formula" />
          </Dialog>
        )}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    const toast = await late(toaster);
    // As a list of completions does, before anything on the document hears the key.
    const keep = (event: Event) => event.preventDefault();
    window.addEventListener("keydown", keep, { capture: true, once: true });
    await user.keyboard("{Escape}");
    await settled();
    expect(dialog.isConnected).toBe(true);
    expect(toast()).not.toBeNull();
  });

  it("closes the phone's menu", async () => {
    type Happy = Window & {
      happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
    };
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const { toaster } = openDashboard(new FakeDashboardApi());
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Open menu" }));
      await screen.findByRole("dialog", { name: "Menu" });
      await settled();
      const toast = await late(toaster);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull());
      expect(toast()).not.toBeNull();
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

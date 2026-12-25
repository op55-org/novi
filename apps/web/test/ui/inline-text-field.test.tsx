import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { InlineTextField } from "../../src/ui/InlineTextField.tsx";
import { scrollFieldsToTheirEnd } from "../scrolled.ts";

/** A name saved as "Orders", edited in place, with a button after it to leave to. */
function Harness({ saves, multiline = false }: { saves: string[]; multiline?: boolean }) {
  const [saved, setSaved] = useState("Orders");
  const [draft, setDraft] = useState(saved);
  return (
    <>
      <InlineTextField
        aria-label="Name"
        value={draft}
        multiline={multiline}
        onChange={setDraft}
        onSave={(text) => {
          saves.push(text);
          setSaved(text);
        }}
        onDrop={() => setDraft(saved)}
      />
      <button type="button">After</button>
    </>
  );
}

function field(multiline = false) {
  const saves: string[] = [];
  render(<Harness saves={saves} multiline={multiline} />);
  const input = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
  return { saves, input };
}

describe("InlineTextField", () => {
  it("saves on Enter, keeps the focus, and does not save it again on leaving", async () => {
    const user = userEvent.setup();
    const { saves, input } = field();
    await user.click(input);
    await user.clear(input);
    await user.keyboard("Sales{Enter}");
    expect(saves).toEqual(["Sales"]);
    expect(document.activeElement).toBe(input);
    await user.tab();
    expect(saves).toEqual(["Sales"]);
  });

  it("shows its text from the start until someone types in it", () => {
    scrollFieldsToTheirEnd();
    const named = (name: string) => (
      <InlineTextField
        aria-label="Name"
        value={name}
        onChange={() => {}}
        onSave={() => {}}
        onDrop={() => {}}
      />
    );
    const { rerender } = render(named("Orders of every kind"));
    const input = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    expect(input.scrollLeft).toBe(0);
    rerender(named("Orders of every kind, by month"));
    expect(input.scrollLeft).toBe(0);
    act(() => input.focus());
    rerender(named("Orders of every kind, by month and region"));
    expect(input.scrollLeft).toBeGreaterThan(0);
  });

  it("saves on leaving", async () => {
    const user = userEvent.setup();
    const { saves, input } = field();
    await user.click(input);
    await user.keyboard(" orders");
    await user.tab();
    expect(saves).toEqual(["Orders orders"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After" }));
  });

  it("drops what was typed on Escape, and saves nothing as it leaves", async () => {
    const user = userEvent.setup();
    const { saves, input } = field();
    await user.click(input);
    await user.clear(input);
    await user.keyboard("Typo{Escape}");
    expect(input.value).toBe("Orders");
    expect(document.activeElement).not.toBe(input);
    expect(saves).toEqual([]);

    // Coming back and leaving untouched saves what is there, not what was dropped.
    await user.click(input);
    await user.tab();
    expect(saves).toEqual(["Orders"]);
  });

  it("takes Enter as a new line when it has several, and saves on Ctrl+Enter", async () => {
    const user = userEvent.setup();
    const { saves, input } = field(true);
    await user.click(input);
    await user.keyboard("{Enter}Shop{Control>}{Enter}{/Control}");
    expect(saves).toEqual(["Orders\nShop"]);
  });

  it("sends one save while the one it was given is on its way, decided at the press", async () => {
    const saves: string[] = [];
    let answer: (() => void) | undefined;
    render(
      <InlineTextField
        aria-label="Name"
        value="Orders"
        onChange={() => {}}
        onSave={(text) => {
          saves.push(text);
          return new Promise<void>((resolve) => {
            answer = resolve;
          });
        }}
        onDrop={() => {}}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    const enter = () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    // Two presses and a blur before the field is drawn again.
    act(() => {
      enter();
      enter();
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(saves).toEqual(["Orders"]);
    expect(input.readOnly).toBe(true);
    await act(async () => answer?.());
    expect(input.readOnly).toBe(false);
    act(() => enter());
    expect(saves).toEqual(["Orders", "Orders"]);
  });

  it("keeps a failed save's text, says why, and sends it again on Retry", async () => {
    const user = userEvent.setup();
    const saves: string[] = [];
    function Failing() {
      const [draft, setDraft] = useState("Orders");
      return (
        <InlineTextField
          aria-label="Name"
          value={draft}
          onChange={setDraft}
          onSave={(text) => {
            saves.push(text);
            return saves.length === 1
              ? Promise.reject(new Error("The server could not be reached."))
              : Promise.resolve();
          }}
          onDrop={() => setDraft("Orders")}
        />
      );
    }
    render(<Failing />);
    const input = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await user.click(input);
    await user.clear(input);
    await user.keyboard("Sales{Enter}");
    expect(await screen.findByText("The server could not be reached.")).toBeDefined();
    expect(input.value).toBe("Sales");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(saves).toEqual(["Sales", "Sales"]);
    await act(async () => {});
    expect(screen.queryByText("The server could not be reached.")).toBeNull();
  });
});

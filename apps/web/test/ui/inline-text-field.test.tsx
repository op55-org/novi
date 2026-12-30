import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { InlineTextField } from "../../src/ui/InlineTextField.tsx";

/** A name saved as "Orders", edited in place, with a button after it to leave to. */
function Harness({ saves, ...kind }: { saves: string[]; multiline?: boolean; wraps?: boolean }) {
  const [saved, setSaved] = useState("Orders");
  const [draft, setDraft] = useState(saved);
  return (
    <>
      <InlineTextField
        aria-label="Name"
        value={draft}
        {...kind}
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

  it("says nothing more of a failed save once the page finds nothing to save", async () => {
    const user = userEvent.setup();
    const sent: string[] = [];
    function Reverting() {
      const [draft, setDraft] = useState("Orders");
      return (
        <InlineTextField
          aria-label="Name"
          value={draft}
          onChange={setDraft}
          onSave={(text) => {
            // As a page that saves only what differs from what is saved.
            if (text === "Orders") return;
            sent.push(text);
            return Promise.reject(new Error("The server could not be reached."));
          }}
          onDrop={() => setDraft("Orders")}
        />
      );
    }
    render(<Reverting />);
    const input = screen.getByRole("textbox", { name: "Name" });
    await user.clear(input);
    await user.keyboard("Sales{Enter}");
    await screen.findByText("The server could not be reached.");
    await user.clear(input);
    await user.keyboard("Orders");
    await user.tab();
    expect(screen.queryByText("The server could not be reached.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(sent).toEqual(["Sales"]);
  });

  it("drops a failure at once when what is typed is what is saved, and does not bring it back", async () => {
    const user = userEvent.setup();
    function Comparing() {
      const [draft, setDraft] = useState("Orders");
      return (
        <InlineTextField
          aria-label="Name"
          value={draft}
          changed={draft !== "Orders"}
          onChange={setDraft}
          onSave={() => Promise.reject(new Error("The server could not be reached."))}
          onDrop={() => setDraft("Orders")}
        />
      );
    }
    render(<Comparing />);
    const input = screen.getByRole("textbox", { name: "Name" });
    await user.type(input, "!{Enter}");
    await screen.findByText("The server could not be reached.");
    await user.keyboard("{Backspace}");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByText("The server could not be reached.")).toBeNull();
    // What is typed next has not failed.
    await user.keyboard("?");
    expect(screen.queryByText("The server could not be reached.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("holds one line that wraps: Enter saves it, and pasted lines become one", async () => {
    const user = userEvent.setup();
    const saves: string[] = [];
    render(<Harness saves={saves} wraps />);
    await user.click(screen.getByRole("textbox", { name: "Name" }));
    await user.paste(" by month\r\nand status");
    await user.keyboard("{Enter}");
    expect(saves).toEqual(["Orders by month and status"]);
  });
});

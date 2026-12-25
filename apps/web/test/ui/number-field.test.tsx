import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { holdsUnreadNumber, NumberField } from "../../src/ui/NumberField.tsx";

/**
 * A number field tells its form the number typed, whole, or none of it:
 * "1.5" of a whole number is not 1, and "25k" is not 25.
 */

let setFromOutside: (value: number | null) => void;

/** A form that saves the number it holds, starting from 30, with a button that is not its own. */
function Harness({
  saved,
  integer = true,
  noValidate = true,
}: {
  saved: (number | null)[];
  integer?: boolean;
  noValidate?: boolean;
}) {
  const [value, setValue] = useState<number | null>(30);
  setFromOutside = setValue;
  return (
    <form
      aria-label="Settings"
      noValidate={noValidate}
      onSubmit={(event) => {
        event.preventDefault();
        saved.push(value);
      }}
    >
      <NumberField aria-label="Days" value={value} onValueChange={setValue} integer={integer} />
      <output>{String(value)}</output>
      <button type="submit">Save</button>
      <button type="button">Other</button>
    </form>
  );
}

function form(options: { integer?: boolean; noValidate?: boolean } = {}) {
  const saved: (number | null)[] = [];
  render(<Harness saved={saved} {...options} />);
  const input = screen.getByRole("spinbutton", { name: "Days" }) as HTMLInputElement;
  return { saved, input, held: () => screen.getByRole("status").textContent };
}

describe("NumberField", () => {
  it.each([
    ["1.5", "Write a whole number."],
    ["25k", "Write a whole number."],
    ["3.5", "Write a whole number."],
    ["1e3", "Write a whole number."],
    ["7 days", "Write a whole number."],
    ["-", "Write a whole number."],
    // One more than the last whole number a JavaScript number holds exactly.
    ["9007199254740993", "This number is too large."],
  ])(
    "refuses %s of a whole number where it was typed, by Enter and by the button",
    async (typed, why) => {
      const user = userEvent.setup();
      const { saved, input, held } = form();
      await user.clear(input);
      await user.type(input, typed);
      // No part of it is the value: that is what it was before.
      expect(held()).toBe("30");
      expect(screen.queryByRole("alert")).toBeNull();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("alert").textContent).toBe(why);
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(saved).toEqual([]);
      expect(input.value).toBe(typed);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(
        document.getElementById(input.getAttribute("aria-describedby") ?? "")?.textContent,
      ).toBe(why);
      expect(document.activeElement).toBe(input);

      await user.clear(input);
      await user.type(input, "45");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(input.getAttribute("aria-invalid")).toBeNull();
      await user.keyboard("{Enter}");
      expect(saved).toEqual([45]);
    },
  );

  it("says so once it is left, and tells whoever sends the form's values otherwise", async () => {
    const user = userEvent.setup();
    const { input } = form();
    const element = screen.getByRole("form", { name: "Settings" }) as HTMLFormElement;
    expect(holdsUnreadNumber(element)).toBe(false);
    await user.type(input, "k");
    expect(holdsUnreadNumber(element)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Other" }));
    expect(screen.getByRole("alert").textContent).toBe("Write a whole number.");
    expect(input.value).toBe("30k");
  });

  it("says it itself in a form the browser checks", async () => {
    const user = userEvent.setup();
    const { saved, input } = form({ noValidate: false });
    await user.type(input, ".5");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toBe("Write a whole number.");
    expect(saved).toEqual([]);
  });

  it("takes a number that is not whole where it may be one, and text where it may not", async () => {
    const user = userEvent.setup();
    const { saved, input, held } = form({ integer: false });
    await user.clear(input);
    await user.type(input, "2.75{Enter}");
    expect(saved).toEqual([2.75]);
    await user.type(input, "x{Enter}");
    expect(screen.getByRole("alert").textContent).toBe("Write a number.");
    expect([saved, held()]).toEqual([[2.75], "30"]);
  });

  it("drops what is no number on Escape, and gives way to a value from outside", async () => {
    const user = userEvent.setup();
    const { input, held } = form();
    await user.type(input, "k{Escape}");
    expect([input.value, held()]).toEqual(["30", "30"]);
    await user.type(input, "k");
    act(() => setFromOutside(7));
    expect([input.value, held()]).toEqual(["7", "7"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps an emptied field empty, and steps by the arrows", async () => {
    const user = userEvent.setup();
    const { saved, input, held } = form();
    await user.clear(input);
    await user.keyboard("{Enter}");
    expect([input.value, saved]).toEqual(["", [null]]);
    act(() => setFromOutside(3));
    await user.type(input, "{ArrowUp}{ArrowUp}{ArrowDown}");
    expect([input.value, held()]).toEqual(["4", "4"]);
  });
});

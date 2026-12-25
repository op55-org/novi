import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type FormEvent, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  holdsUnreadNumber,
  NumberField,
  type NumberFieldProps,
} from "../../src/ui/NumberField.tsx";

/** A page keeping a number, starting at `start`, every value it was given, and those its form saved. */
function setup(start: number | null, props: Partial<NumberFieldProps> = {}) {
  const given: (number | null)[] = [];
  const saved: (number | null)[] = [];
  let set: (value: number | null) => void = () => {};
  const submitted = vi.fn((event: FormEvent) => event.preventDefault());
  function Page() {
    const [value, setValue] = useState(start);
    set = setValue;
    return (
      <form
        aria-label="Page"
        onSubmit={(event) => {
          submitted(event);
          saved.push(value);
        }}
      >
        <NumberField
          aria-label="Amount"
          value={value}
          onValueChange={(next) => {
            given.push(next);
            setValue(next);
          }}
          {...props}
        />
        <button type="submit">Save</button>
        <button type="button">Test</button>
        <output>{String(value)}</output>
      </form>
    );
  }
  render(<Page />);
  return {
    user: userEvent.setup(),
    field: screen.getByRole<HTMLInputElement>("spinbutton", { name: "Amount" }),
    given,
    saved,
    submitted,
    /** The value the page holds. */
    held: () => screen.getByRole("status").textContent,
    /** The page changes the value itself. */
    change: (value: number | null) => act(() => set(value)),
  };
}

const PLAIN = "Type the number with digits only, like 1000 or 0.5.";
const COUNT = "Type the number with digits only, like 1000.";
const WHOLE = "Type a whole number, like 1000.";
const TOO_MANY = "This has too many digits to keep. Type up to 15.";

describe("a number field", () => {
  it("gives each number on the way to one, and shows it as it was typed until it is left", async () => {
    const { user, field, given, held } = setup(5);
    await user.clear(field);
    await user.type(field, "1e3");
    // "1e" is no number yet: what was there stands meanwhile, and nothing is said of it.
    expect(given).toEqual([null, 1, 5, 1000]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(field.value).toBe("1e3");
    await user.tab();
    expect(field.value).toBe("1000");
    expect(held()).toBe("1000");
  });

  it("puts back the value from before the edit, not the last number on the way", async () => {
    const { user, field, held } = setup(5);
    await user.clear(field);
    await user.type(field, "600");
    expect(held()).toBe("600");
    await user.type(field, "K");
    expect(held()).toBe("5");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const problem = screen.getByRole("alert");
    expect(problem.textContent).toBe(PLAIN);
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(problem.id);
    await user.tab();
    // Left as it was typed, to be mended where it is wrong; the page still holds what it held.
    expect(field.value).toBe("600K");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(PLAIN);
    expect(held()).toBe("5");
    await user.type(field, "{Backspace}");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(held()).toBe("600");
  });

  it.each(["1 000", "1,000", "$600", "1\u00a0000", "1\u202f000", "15%"])(
    "leaves %s, pasted, in the field, and says what to type",
    async (pasted) => {
      const { user, field, held, given } = setup(5);
      await user.clear(field);
      await user.paste(pasted);
      expect(field.value).toBe(pasted);
      expect(screen.getByRole("alert").textContent).toBe(PLAIN);
      await user.tab();
      expect(field.value).toBe(pasted);
      expect(screen.getByRole("alert").textContent).toBe(PLAIN);
      expect(held()).toBe("5");
      // Emptied, then put back: no part of what was pasted.
      expect(given).toEqual([null, 5]);
    },
  );

  it("says a beginning is no number once the field is left, not on the way", async () => {
    const { user, field, held } = setup(5);
    await user.clear(field);
    await user.type(field, "-");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.tab();
    expect(field.value).toBe("-");
    expect(screen.getByRole("alert").textContent).toBe(PLAIN);
    await user.type(field, "3");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(held()).toBe("-3");
  });

  it("drops the edit on Escape, whatever was typed on the way", async () => {
    const { user, field, held } = setup(5);
    await user.clear(field);
    await user.type(field, "42");
    await user.keyboard("{Escape}");
    expect(field.value).toBe("5");
    expect(held()).toBe("5");
    await user.type(field, "x{Escape}");
    expect(field.value).toBe("5");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves Escape to what is around it once there is nothing to drop", async () => {
    const heard: boolean[] = [];
    const listen = (event: KeyboardEvent) => heard.push(event.defaultPrevented);
    // As a popover hears it: on the document, on the way down to the field.
    document.addEventListener("keydown", listen, { capture: true });
    try {
      const { field } = setup(5);
      field.focus();
      fireEvent.change(field, { target: { value: "6" } });
      fireEvent.keyDown(field, { key: "Escape" });
      fireEvent.keyDown(field, { key: "Escape" });
      expect(heard).toEqual([true, false]);
    } finally {
      document.removeEventListener("keydown", listen, { capture: true });
    }
  });

  it("does not send the form around it for an entry that is no number", async () => {
    const { user, field, submitted } = setup(5);
    await user.type(field, "K{Enter}");
    expect(submitted).not.toHaveBeenCalled();
    expect(field.value).toBe("5K");
    // Nor from its button, which would send the value from before the edit.
    const save = screen.getByRole("button", { name: "Save" });
    await user.click(save);
    expect(submitted).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole("alert").textContent).toBe(PLAIN);
    await user.clear(field);
    await user.type(field, "6{Enter}");
    expect(submitted).toHaveBeenCalledOnce();
    await user.type(field, "-");
    await user.keyboard("{Escape}");
    await user.click(save);
    expect(submitted).toHaveBeenCalledTimes(2);
  });

  it("starts the next edit from the number Enter finished", async () => {
    const { user, field, held } = setup(5);
    await user.clear(field);
    await user.type(field, "600{Enter}");
    await user.type(field, "K");
    expect(field.value).toBe("600K");
    expect(held()).toBe("600");
    await user.keyboard("{Escape}");
    expect(field.value).toBe("600");
  });

  const DIGITS = "This has too many digits to keep. Type up to 15.";
  const SIZE = "This is too large, or too close to zero, to keep.";
  it.each([
    ["9007199254740993", "past 2^53", DIGITS],
    ["0.12345678901234567891", "more digits than a double holds", DIGITS],
    ["12345678901234567890e2", "digits before an exponent", DIGITS],
    ["1e999", "past the largest", SIZE],
    ["1.7976931348623159e308", "just past the largest", SIZE],
    ["1e-999", "below the smallest", SIZE],
    ["4e-324", "nearest to 5e-324", SIZE],
    ["6e-324", "nearest to 5e-324 too", SIZE],
    ["-1.23456e-320", "where digits run out", SIZE],
  ])("does not take %s, which it could not keep as written (%s)", async (typed, _, says) => {
    const { user, field, held } = setup(5);
    await user.clear(field);
    await user.type(field, typed);
    expect(field.value).toBe(typed);
    expect(held()).toBe("5");
    expect(screen.getByRole("alert").textContent).toBe(says);
  });

  it.each([
    ["-0.5", "-0.5"],
    ["+7", "7"],
    ["0012.50", "12.5"],
    ["0.30000000000000004", "0.30000000000000004"],
    ["90000000000000000000", "90000000000000000000"],
    ["0.0000001", "1e-7"],
    ["1.00e-3", "0.001"],
    ["5e-324", "5e-324"],
    ["1.7976931348623157e+308", "1.7976931348623157e+308"],
    ["-0.000", "0"],
    [" 42 ", "42"],
  ])("takes %s", async (typed, held) => {
    const page = setup(5);
    fireEvent.change(page.field, { target: { value: typed } });
    expect(page.held()).toBe(held);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for a whole number where it takes only those", async () => {
    const { user, field, held } = setup(5, { integer: true });
    await user.clear(field);
    await user.type(field, "1.5");
    expect(held()).toBe("5");
    expect(screen.getByRole("alert").textContent).toBe("Type a whole number, like 1000.");
    await user.clear(field);
    await user.paste("1 000");
    expect(screen.getByRole("alert").textContent).toBe(
      "Type the number with digits only, like 1000.",
    );
  });

  it.each([
    ["1.5", WHOLE],
    ["1.", WHOLE],
    [".5", WHOLE],
    ["1e3", COUNT],
    ["25k", COUNT],
    ["7 days", COUNT],
    ["1 2", COUNT],
    ["9\t2", COUNT],
    ["-", COUNT],
    // One more than the last whole number a JavaScript number holds exactly, and a larger one it does hold.
    ["9007199254740993", TOO_MANY],
    ["90000000000000000000", TOO_MANY],
  ])("saves no part of %j as a whole number, by Enter or by the button", async (typed, why) => {
    const { user, field, held, saved } = setup(30, { integer: true });
    await user.clear(field);
    await user.paste(typed);
    expect(held()).toBe("30");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("alert").textContent).toBe(why);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(saved).toEqual([]);
    expect(field.value).toBe(typed);
    expect(document.activeElement).toBe(field);

    await user.clear(field);
    await user.type(field, "45{Enter}");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(saved).toEqual([45]);
  });

  it.each([
    [" 12 ", 12],
    ["\u00a012", 12],
    ["0012", 12],
    ["-3", -3],
    ["9007199254740991", 9007199254740991],
  ])("saves %j as the whole number it is", async (typed, whole) => {
    const { user, field, saved } = setup(30, { integer: true });
    await user.clear(field);
    await user.paste(typed);
    await user.keyboard("{Enter}");
    expect(saved).toEqual([whole]);
  });

  it("goes back on Escape to what Enter saved, and saves that again", async () => {
    const { user, field, saved } = setup(30, { integer: true });
    await user.clear(field);
    await user.type(field, "600{Enter}");
    await user.type(field, "k{Escape}{Enter}");
    expect(field.value).toBe("600");
    // A number typed after it is dropped by Escape as well.
    await user.type(field, "1{Escape}{Enter}");
    expect(saved).toEqual([600, 600, 600]);
  });

  it("tells a button that sends the page's values of an entry that is no number", async () => {
    const { user, field } = setup(5);
    const page = screen.getByRole<HTMLFormElement>("form", { name: "Page" });
    expect(holdsUnreadNumber(page)).toBe(false);
    await user.type(field, "-");
    expect(holdsUnreadNumber(page)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Test" }));
    // Left by the press, it says why as well.
    expect(screen.getByRole("alert").textContent).toBe(PLAIN);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    await user.type(field, "{Escape}");
    expect(holdsUnreadNumber(page)).toBe(false);
    expect(holdsUnreadNumber(null)).toBe(false);
  });

  it("steps from what is typed, within its bounds", async () => {
    const { user, field, held } = setup(5, { max: 11 });
    await user.clear(field);
    await user.type(field, "10{ArrowUp}{ArrowUp}");
    expect(held()).toBe("11");
    expect(field.value).toBe("11");
    await user.keyboard("{ArrowDown}");
    expect(held()).toBe("10");
  });

  it("follows a value changed from outside, and drops what was being typed", async () => {
    const { user, field, change } = setup(5);
    await user.type(field, "K");
    change(8);
    expect(field.value).toBe("8");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops an entry it can no longer be mended in, and lets the form go", () => {
    const sent = vi.fn((event: FormEvent) => event.preventDefault());
    const page = (disabled: boolean) => (
      <form onSubmit={sent}>
        <NumberField
          aria-label="Amount"
          value={null}
          onValueChange={() => {}}
          disabled={disabled}
        />
        <button type="submit">Save</button>
      </form>
    );
    const { rerender } = render(page(false));
    const field = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Amount" });
    fireEvent.change(field, { target: { value: "600K" } });
    expect(screen.getByRole("alert").textContent).toBe(PLAIN);
    rerender(page(true));
    expect(field.value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(sent).toHaveBeenCalledOnce();
  });

  it("puts back all a page held, where it holds more than the number", async () => {
    const back = vi.fn();
    const hold = vi.fn(() => back);
    const { user, field, given } = setup(5, { hold });
    await user.clear(field);
    await user.type(field, "6");
    expect(back).not.toHaveBeenCalled();
    await user.type(field, "K");
    expect(hold).toHaveBeenCalledOnce();
    expect(back).toHaveBeenCalledOnce();
    expect(given).toEqual([null, 6]);
  });

  it("gives only what is finished to a page that saves each value", async () => {
    const { user, field, given } = setup(5, { finished: true });
    await user.clear(field);
    await user.type(field, "12");
    expect(given).toEqual([]);
    await user.keyboard("{Enter}");
    expect(given).toEqual([12]);
    await user.clear(field);
    await user.type(field, "12K");
    await user.tab();
    expect(given).toEqual([12]);
    expect(field.value).toBe("12K");
    await user.clear(field);
    await user.tab();
    expect(given).toEqual([12, null]);
  });
});

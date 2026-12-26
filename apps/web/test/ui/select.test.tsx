import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Select } from "../../src/ui/index.ts";

/**
 * A select's list costs a screen nothing until someone reaches the select:
 * what it holds is counted by an icon that counts its own renders. What a
 * closed select says and does is the same before it was reached as after.
 */

const LEVELS = ["No access", "View", "Build", "Build and SQL"];

/** Options whose icons count how often any of them is drawn. */
function levels() {
  const drawn = vi.fn();
  const Icon = () => {
    drawn();
    return null;
  };
  const options = LEVELS.map((label, index) => ({ value: `${index}`, label, icon: <Icon /> }));
  return { drawn, options };
}

/** A select that takes what is chosen, as a screen's does. */
function Held(props: { options: ReturnType<typeof levels>["options"]; onChange?: () => void }) {
  const [value, setValue] = useState("1");
  return (
    <Select
      aria-label="Access"
      value={value}
      onValueChange={(next) => {
        props.onChange?.();
        setValue(next);
      }}
      options={props.options}
    />
  );
}

describe("a closed select", () => {
  it("draws no option on a screen of many, and says what is chosen", () => {
    const { drawn, options } = levels();
    render(
      <>
        {Array.from({ length: 200 }, (_, index) => (
          <Select
            key={index}
            aria-label={`Access ${index}`}
            value="2"
            onValueChange={() => {}}
            options={options}
          />
        ))}
        <Select
          aria-label="None"
          value={null}
          onValueChange={() => {}}
          options={options}
          placeholder="Choose"
        />
        <Select
          aria-label="Lowered"
          value="3"
          shown="Build"
          onValueChange={() => {}}
          options={options}
        />
        <Select aria-label="Gone" value="9" onValueChange={() => {}} options={options} />
      </>,
    );
    expect(drawn).not.toHaveBeenCalled();
    const said = (name: string) => screen.getByRole("combobox", { name }).textContent;
    expect(said("Access 0")).toBe("Build");
    expect(said("None")).toBe("Choose");
    expect(said("Lowered")).toBe("Build");
    expect(said("Gone")).toBe("");
  });

  it("takes a letter typed as it is reached from the keyboard, as before it was reached", async () => {
    const { drawn, options } = levels();
    render(<Held options={options} />);
    const user = userEvent.setup();
    await user.tab();
    const select = screen.getByRole("combobox", { name: "Access" });
    expect(document.activeElement).toBe(select);
    expect(drawn).toHaveBeenCalled();
    await user.keyboard("n");
    expect(select.textContent).toBe("No access");
    expect(select.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens its list on the choice from the keyboard, and takes another", async () => {
    const { options } = levels();
    render(<Held options={options} />);
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter}");
    const listed = await screen.findAllByRole("option");
    expect(listed.map((option) => option.textContent)).toEqual(LEVELS);
    expect(listed.map((option) => option.getAttribute("data-state"))).toEqual([
      "unchecked",
      "checked",
      "unchecked",
      "unchecked",
    ]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByRole("combobox", { name: "Access" }).textContent).toBe("Build");
  });

  it("opens at a press that comes with nothing before it, as assistive technology sends", async () => {
    const { options } = levels();
    render(<Held options={options} />);
    act(() => screen.getByRole("combobox", { name: "Access" }).click());
    expect(await screen.findAllByRole("option")).toHaveLength(LEVELS.length);
  });

  it("in a form, tells its screen nothing when the screen itself changes the value", () => {
    const { options } = levels();
    const onValueChange = vi.fn();
    const at = (value: string) => (
      <form>
        <Select aria-label="Access" value={value} onValueChange={onValueChange} options={options} />
      </form>
    );
    const { rerender } = render(at("1"));
    rerender(at("3"));
    expect(screen.getByRole("combobox", { name: "Access" }).textContent).toBe("Build and SQL");
    expect(onValueChange.mock.calls.filter(([value]) => value !== "3")).toEqual([]);
  });
});

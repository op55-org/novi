import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "../../src/ui/Button.tsx";

/**
 * The selectors of the button's styles that answer the pointer or a press,
 * each on one line, as the tests' DOM reads them. Each takes `data-force`
 * too, which stands for both here.
 */
const answers = [
  ...readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src/ui/Button.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{}]+)\{/g),
].flatMap(([, selector = ""]) =>
  /:hover|:active/.test(selector) ? [selector.trim().replace(/\s+/g, " ")] : [],
);

/** A form with one field and a submit button, counting what it sends. */
function form(loading: boolean) {
  const sent = vi.fn((event: SubmitEvent) => event.preventDefault());
  const clicked = vi.fn();
  render(
    <form aria-label="Rename" onSubmit={(event) => sent(event.nativeEvent as SubmitEvent)}>
      <input aria-label="Name" defaultValue="Orders" />
      <Button type="submit" loading={loading} onClick={clicked}>
        Save
      </Button>
    </form>,
  );
  return { sent, clicked, button: screen.getByRole("button", { name: "Save" }) };
}

describe("Button", () => {
  it("sends its form when it is not working", async () => {
    const { sent, clicked, button } = form(false);
    await userEvent.click(button);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("does nothing while it is working, clicked or pressed", async () => {
    const user = userEvent.setup();
    const { sent, clicked, button } = form(true);
    await user.click(button);
    await user.click(button);
    expect(sent).not.toHaveBeenCalled();

    button.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(sent).not.toHaveBeenCalled();

    // Enter in the form's field sends it through its submit button: not while that works.
    screen.getByRole("textbox", { name: "Name" }).focus();
    await user.keyboard("{Enter}");
    expect(sent).not.toHaveBeenCalled();
    expect(clicked).not.toHaveBeenCalled();
  });

  it("reads as busy while it works, and keeps the focus", () => {
    const { button } = form(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it.each(["primary", "secondary", "quiet", "danger"] as const)(
    "looks no different under the pointer or pressed while a %s one is off or working",
    (variant) => {
      for (const force of ["hover", "active"] as const) {
        const { container } = render(
          <>
            <Button variant={variant} data-force={force}>
              On
            </Button>
            <Button variant={variant} data-force={force} disabled>
              Off
            </Button>
            <Button variant={variant} data-force={force} loading>
              Working
            </Button>
          </>,
        );
        const [on, off, working] = container.querySelectorAll("button");
        const lit = (button: Element | undefined) =>
          answers.filter((rule) => button?.matches(rule));
        expect(lit(on)).toHaveLength(1);
        expect(lit(off)).toEqual([]);
        expect(lit(working)).toEqual([]);
      }
    },
  );
});

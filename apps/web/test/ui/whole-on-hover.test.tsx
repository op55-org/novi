import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { wholeOnHover } from "../../src/ui/index.ts";

/** Words cut short: 400 pixels of them in a box of 240. */
function hovered(): HTMLElement {
  const over = wholeOnHover("h2");
  render(
    <div onPointerOver={over}>
      <h2>
        Orders <b>in October</b>
      </h2>
    </div>,
  );
  const heading = screen.getByRole("heading");
  Object.defineProperty(heading, "scrollWidth", { configurable: true, value: 400 });
  Object.defineProperty(heading, "clientWidth", { configurable: true, value: 240 });
  fireEvent.pointerOver(heading);
  expect(heading.title).toBe("Orders in October");
  return heading;
}

describe("a title that shows cut words whole", () => {
  it("goes as the pointer leaves, and comes back with it", () => {
    const heading = hovered();
    fireEvent.pointerOver(screen.getByText("in October"));
    expect(heading.title).toBe("Orders in October");
    fireEvent.pointerLeave(heading);
    expect(heading.hasAttribute("title")).toBe(false);
    fireEvent.pointerOver(heading);
    expect(heading.title).toBe("Orders in October");
  });

  it("goes as a drag begins, and stays away while a button is held over it", () => {
    const heading = hovered();
    fireEvent.pointerDown(screen.getByText("in October"));
    expect(heading.hasAttribute("title")).toBe(false);
    fireEvent.pointerOver(heading, { buttons: 1 });
    expect(heading.hasAttribute("title")).toBe(false);
  });

  it("goes as the words change, and is the new words' at the next hover", async () => {
    const heading = hovered();
    screen.getByText("in October").textContent = "in November";
    await waitFor(() => expect(heading.hasAttribute("title")).toBe(false));
    fireEvent.pointerOver(heading);
    expect(heading.title).toBe("Orders in November");
  });
});

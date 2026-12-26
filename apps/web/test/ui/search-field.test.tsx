import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { SearchField, TooltipProvider } from "../../src/ui/index.ts";
import { SOURCE, sourceFiles, styleOf } from "../styles.ts";

function Searching({ first = "" }: { first?: string }) {
  const [words, setWords] = useState(first);
  return (
    <TooltipProvider>
      <SearchField value={words} onValueChange={setWords} aria-label="Search tables" />
      <output>{words}</output>
    </TooltipProvider>
  );
}

const field = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Search tables" });
const clear = () => screen.queryByRole("button", { name: "Clear the search" });

/** Each rule of a stylesheet's text, as its selector and what it sets. */
const rules = (css: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = "", sets = ""]) => ({
    selector: selector.trim(),
    sets,
  }));

describe("a search field", () => {
  it("offers to clear what was typed, and keeps the keyboard when it does", async () => {
    const user = userEvent.setup();
    render(<Searching />);
    expect(clear()).toBeNull();
    await user.type(field(), "cust");
    const button = clear();
    if (!button) throw new Error("Nothing clears the search.");
    await user.click(button);
    expect(field().value).toBe("");
    expect(screen.getByRole("status").textContent).toBe("");
    expect(clear()).toBeNull();
    expect(document.activeElement).toBe(field());
    await user.keyboard("ord");
    expect(field().value).toBe("ord");
  });

  it("hides the browser's own control beside its own", () => {
    render(<Searching first="cust" />);
    const native = "::-webkit-search-cancel-button";
    const hidden = rules(styleOf("ui/SearchField.css")).filter(
      ({ selector, sets }) =>
        selector.endsWith(native) &&
        field().matches(selector.slice(0, -native.length)) &&
        /display: ?none/.test(sets),
    );
    expect(hidden).toHaveLength(1);
  });

  it("clears at a finger's size on a touch screen", () => {
    render(<Searching first="cust" />);
    const [, touch = ""] = styleOf("ui/SearchField.css").split("@media (pointer: coarse) {");
    const large = rules(touch).filter(
      ({ selector, sets }) =>
        clear()?.matches(selector) &&
        /min-width: ?44px/.test(sets) &&
        /min-height: ?44px/.test(sets),
    );
    expect(large).toHaveLength(1);
  });

  it("is the only one the app draws", () => {
    const own = sourceFiles(".tsx").filter((path) =>
      /type=["{]+search/.test(readFileSync(join(SOURCE, path), "utf8")),
    );
    expect(own).toEqual(["ui/SearchField.tsx"]);
  });
});

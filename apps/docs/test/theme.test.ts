// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keepDrawer } from "../theme/drawer.ts";

/*
 * What the theme adds to the generator's, on the generator's own class
 * names and sheets. That the generator still makes these elements is for
 * a browser on the built site to say.
 */

const RESULT_SHEET = readFileSync(
  createRequire(import.meta.url).resolve(
    "@rspress/core/dist/theme/components/Search/SuggestItem.css",
  ),
  "utf8",
);
const OWN_SHEET = readFileSync(join(import.meta.dirname, "../theme/index.css"), "utf8");

type TestWindow = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.className = "";
});

describe("a search result can be read", () => {
  const PARTS = ["link", "icon", "statement", "mark", "title", "action-icon"];

  const luminance = (hex: string) => {
    const wide = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, "$&$&") : hex;
    const [r = 0, g = 0, b = 0] = [1, 3, 5]
      .map((at) => Number.parseInt(wide.slice(at, at + 2), 16) / 255)
      .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (one: string, other: string) => {
    const [light = 0, dark = 0] = [luminance(one), luminance(other)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  };

  const cases = ["light", "dark"].flatMap((theme) =>
    ["the generator's sheet first", "the generator's sheet last"].flatMap((order) =>
      [true, false].map((chosen) => ({ theme, order, chosen })),
    ),
  );
  it.each(cases)("$theme, $order, chosen: $chosen", ({ theme, order, chosen }) => {
    const sheets = [RESULT_SHEET, OWN_SHEET];
    for (const text of order.endsWith("last") ? sheets.reverse() : sheets) {
      const sheet = document.createElement("style");
      sheet.textContent = text;
      document.head.append(sheet);
    }
    document.documentElement.className = theme === "dark" ? "rp-dark" : "";
    document.body.innerHTML = `<ul><li class="rp-suggest-item ${chosen ? "rp-suggest-item--current" : ""}">
      <a class="rp-suggest-item__link">${PARTS.slice(1)
        .map((part) => `<span class="rp-suggest-item__${part}">${part}</span>`)
        .join("")}</a></li></ul>`;
    const colorOf = (part: string, name: "color" | "background-color") => {
      const element = document.querySelector(`.rp-suggest-item__${part}`);
      if (element === null) throw new Error(`There is no ${part}.`);
      return getComputedStyle(element).getPropertyValue(name);
    };
    const behind = colorOf("link", "background-color");
    expect(behind).toMatch(/^#/);
    const faint = PARTS.map((part) => ({
      part,
      contrast: contrast(colorOf(part, "color"), behind),
    })).filter((found) => !(found.contrast >= 4.5));
    expect(faint).toEqual([]);
  });
});

describe("the pages as a drawer on a phone", () => {
  let undo = () => {};

  /** The generator's bar, panel, and backdrop, opened and closed as it does it. */
  const element = (selector: string): HTMLElement => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) throw new Error(`There is no ${selector}.`);
    return found;
  };
  const settled = () => new Promise((done) => setTimeout(done, 0));
  const set = async (open: boolean) => {
    element("aside").classList.toggle("rp-doc-layout__sidebar--open", open);
    element("#masks").innerHTML = open ? '<div class="rp-sidebar-menu__mask"></div>' : "";
    document
      .querySelector(".rp-sidebar-menu__mask")
      ?.addEventListener("click", () => void set(false));
    await settled();
  };
  const press = (key: string, shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event.defaultPrevented;
  };
  const width = (pixels: number) =>
    (window as TestWindow).happyDOM?.setViewport({ width: pixels, height: 844 });

  beforeEach(() => {
    width(390);
    document.body.innerHTML = `
      <input id="search">
      <button class="rp-sidebar-menu__left">Menu</button>
      <aside class="rp-doc-layout__sidebar"><nav>
        <details open><summary id="first">One</summary><a href="/a">A</a><a href="/b" aria-current="page">B</a></details>
        <details><summary id="last">Two</summary><a href="/c">C</a></details>
      </nav></aside>
      <main><a href="/d">D</a></main>
      <div id="masks"></div>`;
    undo = keepDrawer(element("nav"));
  });
  afterEach(() => undo());

  it("takes focus to the page being read, and says it is open", async () => {
    expect(element("button").getAttribute("aria-expanded")).toBe("false");
    element("button").focus();
    await set(true);
    expect(document.activeElement).toBe(element('[href="/b"]'));
    expect(element("button").getAttribute("aria-expanded")).toBe("true");
    expect(element("aside").getAttribute("aria-modal")).toBe("true");
  });

  it("keeps Tab inside, passing over the links of a closed group", async () => {
    await set(true);
    expect(press("Tab")).toBe(false);
    element("#last").focus();
    expect(press("Tab")).toBe(true);
    expect(document.activeElement).toBe(element("#first"));
    expect(press("Tab", true)).toBe(true);
    expect(document.activeElement).toBe(element("#last"));
    element("#last").blur();
    expect(press("Tab")).toBe(true);
    expect(document.activeElement).toBe(element("#first"));
  });

  it("closes on Escape, and gives focus back to the button", async () => {
    await set(true);
    expect(press("Escape")).toBe(true);
    await settled();
    expect(element("aside").className).not.toContain("--open");
    expect(element("aside").hasAttribute("aria-modal")).toBe(false);
    expect(document.activeElement).toBe(element("button"));
  });

  it("opens again with the page's group closed: focus goes to its heading, and the keys work", async () => {
    // As a browser: what a closed group hides takes no focus, but for its heading.
    for (const link of document.querySelectorAll<HTMLElement>("details a")) {
      const focus = link.focus.bind(link);
      link.focus = () => {
        if (link.closest("details:not([open])") === null) focus();
      };
    }
    element("button").focus();
    await set(true);
    element("details").removeAttribute("open");
    element("#first").focus();
    expect(press("Escape")).toBe(true);
    await settled();
    expect(document.activeElement).toBe(element("button"));

    await set(true);
    expect(document.activeElement).toBe(element("#first"));
    expect(press("Tab", true)).toBe(true);
    expect(document.activeElement).toBe(element("#last"));
    expect(press("Escape")).toBe(true);
    await settled();
    expect(document.activeElement).toBe(element("button"));
  });

  it("leaves the keys and focus to a search opened over it", async () => {
    await set(true);
    element("#search").focus();
    expect(press("Escape")).toBe(false);
    expect(press("Tab")).toBe(false);
    await set(false);
    expect(document.activeElement).toBe(element("#search"));
  });

  it("does nothing while closed, or where the pages are always shown", async () => {
    expect(press("Escape")).toBe(false);
    expect(press("Tab")).toBe(false);
    width(1024);
    element("main a").focus();
    await set(true);
    expect(document.activeElement).toBe(element("main a"));
    expect(press("Tab")).toBe(false);
  });
});

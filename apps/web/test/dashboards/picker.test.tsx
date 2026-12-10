import { newId } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, question, shownOf } from "./harness.tsx";

/**
 * The question picker reads the person's questions a part at a time, on
 * past a part that holds none, and asks for the next as the list's end
 * comes into view. A part arriving never moves the list or the focus: the
 * list scrolls only when the keyboard moves the choice.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Intersection observers the test fires itself. */
function observers() {
  const made: { callback: IntersectionObserverCallback; elements: Element[] }[] = [];
  const Observer = class {
    readonly #entry: { callback: IntersectionObserverCallback; elements: Element[] };
    constructor(callback: IntersectionObserverCallback) {
      this.#entry = { callback, elements: [] };
      made.push(this.#entry);
    }
    observe(element: Element) {
      this.#entry.elements.push(element);
    }
    unobserve() {}
    disconnect() {
      this.#entry.elements = [];
    }
    takeRecords() {
      return [];
    }
  };
  return {
    Observer,
    /** Brings the element matching `selector` into view, for whoever observes it. */
    show(selector: string) {
      for (const entry of made) {
        const element = entry.elements.find((each) => each.matches(selector));
        if (!element) continue;
        entry.callback(
          [{ target: element, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      }
    },
  };
}

/** Records every scroll of an element into view, with the element. */
function watchScrolls() {
  const original = Element.prototype.scrollIntoView;
  const scrolled = vi.fn();
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this);
  };
  onTestFinished(() => {
    Element.prototype.scrollIntoView = original;
  });
  return scrolled;
}

describe("the question picker", () => {
  useBoxes(1200, 800);

  it("reads its questions a part at a time, and a part arriving never moves the list or the focus", async () => {
    const api = new FakeDashboardApi();
    api.board = dashboard({
      cards: [
        questionCard(
          shownOf(QUESTIONS.orders.question),
          { x: 0, y: 0, w: 8, h: 4 },
          { questionId: QUESTIONS.orders.question.id },
        ),
      ],
    });
    for (let index = 1; index <= 61; index++) {
      const made = question(
        newId(),
        `Report ${String(index).padStart(2, "0")}`,
        QUESTIONS.orders.question.query,
      );
      api.questions.set(made.id, made);
    }
    const total = api.questions.size;
    // The server judged a first batch the person may see none of.
    api.searchEmptyFirst = true;
    const seen = observers();
    openDashboard(api, `/dashboard/${DASHBOARD_ID}`, seen.Observer);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    const picker = await screen.findByRole("dialog", { name: "Add a question" });
    const options = () => within(picker).queryAllByRole("option");
    await waitFor(() => expect(options()).toHaveLength(50));
    const searches = () =>
      api
        .callsTo("GET", /^\/api\/v1\/search/)
        .map((call) => call.path.match(/cursor=([^&]+)/)?.[1]);
    expect(searches()).toEqual([undefined, "at-0"]);

    // The keyboard moves the choice, and the list shows it.
    const field = within(picker).getByRole("combobox", { name: "Search questions" });
    expect(document.activeElement).toBe(field);
    const scrolled = watchScrolls();
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    expect(scrolled.mock.calls[0]?.[0]).toBe(options()[1]);

    // Scrolled to the end, which asks for the next part: it lands below, and nothing moves.
    scrolled.mockClear();
    const list = within(picker).getByRole("listbox");
    list.scrollTop = 1624;
    act(() => seen.show(".ui-load-more"));
    await waitFor(() => expect(options()).toHaveLength(total));
    expect(searches()).toEqual([undefined, "at-0", "at-50"]);
    expect(scrolled).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(1624);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-activedescendant")).toBe(options()[1]?.id);
  });
});

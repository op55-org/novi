import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A card is busy only while its answer is asked for. One that has not been
 * asked for yet (it is far from the window) shows the skeleton of what it
 * will draw, quietly: nothing says it is loading. Coming into view, it is
 * asked for, and busy until its answer comes.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Intersection observers that report only what the test brings into view. */
class Observers {
  readonly made: { callback: IntersectionObserverCallback; elements: Element[] }[] = [];

  /** The constructor the page is given. */
  readonly constructor_: unknown;

  constructor() {
    const made = this.made;
    this.constructor_ = class {
      readonly #entry: { callback: IntersectionObserverCallback; elements: Element[] };
      constructor(callback: IntersectionObserverCallback) {
        this.#entry = { callback, elements: [] };
        made.push(this.#entry);
      }
      observe(element: Element) {
        this.#entry.elements.push(element);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
  }

  /** Every element observed, in the order the page asked. */
  observed(): Element[] {
    return [...new Set(this.made.flatMap((entry) => entry.elements))];
  }

  /** Every observer sees `element` come into view. */
  show(element: Element): void {
    for (const entry of this.made) {
      if (!entry.elements.includes(element)) continue;
      entry.callback(
        [{ target: element, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
  }
}

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 8, h: 4 },
        {
          questionId: QUESTIONS.orders.question.id,
        },
      ),
      questionCard(
        shownOf(QUESTIONS.byStatus.question),
        { x: 0, y: 4, w: 8, h: 4 },
        {
          questionId: QUESTIONS.byStatus.question.id,
        },
      ),
    ],
  });
  return api;
}

const drawingOf = (card: HTMLElement) => card.querySelector(".viz");

describe("a card not asked for yet", () => {
  useBoxes(1200, 800);

  it("shows its skeleton and is not busy; once in view it is asked for, and busy until its answer", async () => {
    const api = shop();
    const observers = new Observers();
    api.runsGate.close();
    openDashboard(api, `/dashboard/${DASHBOARD_ID}`, observers.constructor_);
    const orders = await screen.findByRole("region", { name: "Orders" });
    const byStatus = screen.getByRole("region", { name: "Orders by status" });
    await waitFor(() => expect(observers.observed()).toHaveLength(2));
    await waitFor(() => {
      for (const card of [orders, byStatus]) {
        expect(card.querySelector(".viz-skeleton")).not.toBeNull();
      }
    });

    expect(api.runs).toHaveLength(0);
    for (const card of [orders, byStatus]) {
      expect(drawingOf(card)?.getAttribute("data-state")).toBe("waiting");
      expect(card.querySelector("[aria-busy=true]")).toBeNull();
      expect(card.querySelector("[role=status]:not(:empty)")).toBeNull();
      expect(card.querySelector(".viz-skeleton")).not.toBeNull();
    }

    const [first] = observers.observed();
    if (!first) throw new Error("No card was observed.");
    act(() => observers.show(first));
    await waitFor(() => expect(api.runs).toHaveLength(1));
    const asked = orders.contains(first) ? orders : byStatus;
    const other = asked === orders ? byStatus : orders;
    await waitFor(() => expect(drawingOf(asked)?.getAttribute("aria-busy")).toBe("true"));
    expect(drawingOf(asked)?.getAttribute("data-state")).toBe("loading");
    expect(drawingOf(other)?.getAttribute("data-state")).toBe("waiting");
    expect(other.querySelector("[aria-busy=true]")).toBeNull();

    api.runsGate.release();
    await waitFor(() => expect(drawingOf(asked)?.getAttribute("aria-busy")).toBeNull());
    expect(drawingOf(other)?.getAttribute("data-state")).toBe("waiting");
  });
});

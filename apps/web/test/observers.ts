/**
 * Intersection observers a test fires itself, for lists that read more as
 * their end comes into view: stub the global with `Observer`, then `show`
 * what the test scrolls to.
 */

/** Intersection observers the test fires itself. */
export function observers() {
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

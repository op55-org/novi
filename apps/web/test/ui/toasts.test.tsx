import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createToaster, ToastProvider } from "../../src/ui/index.ts";

/**
 * Toasts never cover what they must not: a bar at the bottom of the window
 * with the page's primary action marks itself, and toasts rise above it.
 */

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

describe("toasts over a page", () => {
  it("rise above a bar with the page's primary action at the bottom of the window", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const toaster = createToaster();
      render(
        <ToastProvider toaster={toaster}>
          <section data-toast-clear="" aria-label="Changes not saved">
            <button type="button">Save changes</button>
          </section>
        </ToastProvider>,
      );
      const bar = screen.getByRole("region", { name: "Changes not saved" });
      bar.getBoundingClientRect = () =>
        ({ top: 764, bottom: 828, left: 16, right: 374, width: 358, height: 64 }) as DOMRect;
      act(() => toaster.show({ title: "Saved", tone: "success" }, 0));
      await screen.findByText("Saved");
      const viewport = document.querySelector<HTMLElement>(".ui-toast__viewport");
      await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
      expect(viewport?.style.bottom).toBe("80px");

      // A panel down the side, beside the column toasts stand in, is not in their way.
      bar.getBoundingClientRect = () =>
        ({ top: 400, bottom: 844, left: 391, right: 700, width: 309, height: 444 }) as DOMRect;
      await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
      expect(viewport?.style.bottom).toBe("");
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button, createToaster, ToastProvider } from "../../src/ui/index.ts";

/**
 * Toasts never cover what they must not: the page's primary action, or a
 * bar at the bottom of the window that holds it, which marks itself; toasts
 * rise above it.
 */

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

describe("toasts over a page", () => {
  it("rise above the page's primary action low in the window, and not above a dialog's", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const toaster = createToaster();
      render(
        <ToastProvider toaster={toaster}>
          <form aria-label="Add a SQLite data source">
            <Button type="submit" variant="primary">
              Connect
            </Button>
          </form>
          <div role="dialog" aria-label="Save question">
            <Button variant="primary">Save</Button>
          </div>
        </ToastProvider>,
      );
      const connect = screen.getByRole("button", { name: "Connect" });
      const save = screen.getByRole("button", { name: "Save" });
      save.getBoundingClientRect = () =>
        ({ top: 790, bottom: 830, left: 16, right: 374, width: 358, height: 40 }) as DOMRect;
      connect.getBoundingClientRect = () =>
        ({ top: 764, bottom: 796, left: 16, right: 374, width: 358, height: 32 }) as DOMRect;
      act(() => toaster.show({ title: "Novi is set up", tone: "success" }, 0));
      await screen.findByText("Novi is set up");
      const viewport = document.querySelector<HTMLElement>(".ui-toast__viewport");
      await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
      expect(viewport?.style.bottom).toBe("80px");

      // Scrolled up to the top of the window, it is out of the toasts' way.
      connect.getBoundingClientRect = () =>
        ({ top: 120, bottom: 152, left: 16, right: 374, width: 358, height: 32 }) as DOMRect;
      await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
      expect(viewport?.style.bottom).toBe("");
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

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

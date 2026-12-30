import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Button, createToaster, ToastProvider } from "../../src/ui/index.ts";

/**
 * Toasts never cover a control, nor a bar at the bottom of the window that
 * marks itself: they stay at the bottom where it is clear, and rise to the
 * lowest band as tall as they are that holds none.
 */

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

/** A box at a place in a 390 by 844 window, across the column toasts stand in. */
const at = (top: number, bottom: number) =>
  ({ top, bottom, left: 16, right: 374, width: 358, height: bottom - top }) as DOMRect;

/** The toasts' region, once one shows: one toast and the space around it, 88 pixels tall. */
function region(): HTMLElement {
  const viewport = document.querySelector<HTMLElement>(".ui-toast__viewport");
  if (!viewport) throw new Error("No toasts' region.");
  viewport.getBoundingClientRect = () => at(756, 844);
  return viewport;
}

const nextFrame = () =>
  act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));

describe("the toasts' region", () => {
  it("says the key that leads to it, and each toast what it is", async () => {
    const toaster = createToaster();
    render(<ToastProvider toaster={toaster}>{null}</ToastProvider>);
    expect(screen.getByRole("region", { name: "Notifications (F8)" })).toBeDefined();
    act(() => toaster.show({ title: "Saved", tone: "success" }, 0));
    const told = await screen.findByText(/^Notification Saved/);
    expect(told.textContent).not.toContain("hotkey");
  });
});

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
      const viewport = region();
      await nextFrame();
      expect(viewport.style.bottom).toBe("80px");

      // Scrolled up to the top of the window, it is out of the toasts' way.
      connect.getBoundingClientRect = () =>
        ({ top: 120, bottom: 152, left: 16, right: 374, width: 358, height: 32 }) as DOMRect;
      await nextFrame();
      expect(viewport.style.bottom).toBe("");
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
      const viewport = region();
      await nextFrame();
      expect(viewport.style.bottom).toBe("80px");

      // A panel down the side, beside the column toasts stand in, is not in their way.
      bar.getBoundingClientRect = () =>
        ({ top: 400, bottom: 844, left: 391, right: 700, width: 309, height: 444 }) as DOMRect;
      await nextFrame();
      expect(viewport.style.bottom).toBe("");
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

  it("stay below a form's buttons where the bottom is clear, and cover none of its controls", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const toaster = createToaster();
      render(
        <ToastProvider toaster={toaster}>
          <form aria-label="Shop">
            <button type="button">Advanced options</button>
            <button type="button">Test connection</button>
            <Button type="submit" variant="primary">
              Save changes
            </Button>
          </form>
        </ToastProvider>,
      );
      // As a phone shows a data source just connected: a disclosure, then the form's buttons.
      screen.getByRole("button", { name: "Advanced options" }).getBoundingClientRect = () =>
        at(620, 652);
      screen.getByRole("button", { name: "Test connection" }).getBoundingClientRect = () =>
        at(696, 728);
      screen.getByRole("button", { name: "Save changes" }).getBoundingClientRect = () =>
        at(696, 728);
      act(() => toaster.show({ title: "Connected “Shop”", tone: "success" }, 0));
      await screen.findByText("Connected “Shop”");
      const viewport = region();
      await nextFrame();
      expect(viewport.style.bottom).toBe("");
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

  it("rise past controls in their way to the lowest band that holds none", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const toaster = createToaster();
      render(
        <ToastProvider toaster={toaster}>
          <a href="/settings">Settings</a>
          <button type="button">Advanced options</button>
          <button type="button">Test connection</button>
          <button type="button">Remove</button>
        </ToastProvider>,
      );
      screen.getByRole("link", { name: "Settings" }).getBoundingClientRect = () => at(400, 432);
      screen.getByRole("button", { name: "Advanced options" }).getBoundingClientRect = () =>
        at(560, 592);
      screen.getByRole("button", { name: "Test connection" }).getBoundingClientRect = () =>
        at(696, 728);
      screen.getByRole("button", { name: "Remove" }).getBoundingClientRect = () => at(800, 832);
      act(() => toaster.show({ title: "Saved", tone: "success" }, 0));
      await screen.findByText("Saved");
      const viewport = region();
      await nextFrame();
      // Above Remove, then Test connection; between Advanced options and Test connection there
      // are 104 pixels, room for its 88.
      expect(viewport.style.bottom).toBe(`${844 - 696}px`);

      // Scrolled so that the bottom is clear: back to the bottom.
      for (const name of ["Advanced options", "Test connection", "Remove"]) {
        screen.getByRole("button", { name }).getBoundingClientRect = () => at(100, 132);
      }
      await nextFrame();
      expect(viewport.style.bottom).toBe("");
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

it("take a press as soon as they are drawn, though Radix has yet to count them", async () => {
  const toaster = createToaster();
  const pressed: string[] = [];
  render(<ToastProvider toaster={toaster}>{null}</ToastProvider>);
  const action = { label: "Open", onAction: () => pressed.push("Open") };
  act(() => toaster.show({ title: "Saved", action }, 0));
  const button = screen.getByRole("button", { name: "Open" });
  // The region as it is until then, which on a busy machine is a while.
  const counting = button.closest<HTMLElement>("[role=region]");
  if (!counting) throw new Error("The toast stands in no region.");
  counting.style.pointerEvents = "none";
  await userEvent.setup().click(button);
  expect(pressed).toEqual(["Open"]);
});

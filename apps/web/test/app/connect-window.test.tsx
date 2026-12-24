import { CONNECT_PATH, connectRoutes } from "@novi/core";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goAway, loadPage } from "../../src/features/auth/away.ts";
import { ALLOW_WAIT_MS, useSettled } from "../../src/features/connect/settled.ts";
import { FakeBrowserNovi, newId } from "./fake.ts";
import { openTab, signIn, signOut } from "./harness.tsx";

/**
 * The page that answers an app, in a window another site may have opened
 * and may keep a hold of: a click meant for that site does not land on
 * Allow, and nothing of the rest of Novi is ever drawn in that window's
 * document.
 */

vi.mock("../../src/features/auth/away.ts", () => ({
  goAway: vi.fn(() => true),
  loadPage: vi.fn(),
}));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(goAway).mockClear();
  vi.mocked(loadPage).mockClear();
});

const QUESTION = { name: "Let an app use Novi as you?" };
const ANSWER = /^\/api\/v1\/agents\/connect\/answer$/;

/** Ana, signed in, at the page an app sent her to. */
function asked() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  api.signedIn = ana.id;
  const tab = openTab(api, api.addAppRequest());
  return { api, ana, tab };
}

describe("a click meant for another window", () => {
  beforeEach(() => {
    // Time goes on by itself, no faster than the clock, and a test may move it on.
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  const allow = () => screen.getByRole("button", { name: "Allow" });
  const waits = () => allow().getAttribute("aria-disabled") === "true";
  /** What the page sent as its answers. */
  const answers = (api: FakeBrowserNovi) =>
    api.wire
      .callsTo("POST", ANSWER)
      .map((call) => connectRoutes.answer.body?.parse(call.body).allow);

  it("lands on nothing as the page appears, by the mouse or by Enter", async () => {
    const { api } = asked();
    await screen.findByRole("heading", QUESTION);
    const password = screen.getByLabelText("Your password");
    fireEvent.change(password, { target: { value: "correct horse" } });
    expect(waits()).toBe(true);
    fireEvent.click(allow());
    const form = allow().closest("form");
    if (!form) throw new Error("Allow is in no form.");
    fireEvent.submit(form);
    expect(answers(api)).toEqual([]);

    pass(ALLOW_WAIT_MS);
    expect(waits()).toBe(false);
    fireEvent.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(answers(api)).toHaveLength(1);
  });

  it("lands on nothing when the window is returned to, and says nothing of it", async () => {
    const { api } = asked();
    await screen.findByRole("heading", QUESTION);
    pass(ALLOW_WAIT_MS);
    expect(waits()).toBe(false);
    // The first click closed the window in front; the second is this page's.
    act(() => {
      window.dispatchEvent(new Event("focus"));
      fireEvent.click(allow());
    });
    expect(waits()).toBe(true);
    // Not even judged: nobody pressed Allow, so nothing is said to be missing.
    expect(screen.queryByText("Enter your password.")).toBeNull();
    expect(answers(api)).toEqual([]);
    pass(ALLOW_WAIT_MS);
    fireEvent.click(allow());
    expect(screen.getByText("Enter your password.")).toBeTruthy();
  });

  it("may land on Decline, which gives nothing", async () => {
    const { api } = asked();
    await screen.findByRole("heading", QUESTION);
    expect(waits()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(answers(api)).toEqual([null]);
  });

  it("is told from one meant for the page by the time since it was last returned to", () => {
    const { result } = renderHook(() => useSettled(1_000));
    const settled = () => {
      expect(result.current.isSettled()).toBe(result.current.settled);
      return result.current.settled;
    };
    const returned: [string, () => void][] = [
      ["drawn", () => {}],
      ["given the focus", () => window.dispatchEvent(new Event("focus"))],
      ["shown from the history", () => window.dispatchEvent(new Event("pageshow"))],
      ["shown again", () => document.dispatchEvent(new Event("visibilitychange"))],
    ];
    for (const [what, happens] of returned) {
      act(happens);
      expect(settled(), what).toBe(false);
      pass(900);
      expect(settled(), what).toBe(false);
      pass(100);
      expect(settled(), what).toBe(true);
    }
    // Each return begins the wait anew.
    act(() => window.dispatchEvent(new Event("focus")));
    pass(900);
    act(() => window.dispatchEvent(new Event("focus")));
    pass(900);
    expect(settled()).toBe(false);
  });

  it("is given longer than a double click takes", () => {
    expect(ALLOW_WAIT_MS).toBeGreaterThanOrEqual(900);
  });
});

describe("a document loaded at the page", () => {
  /** Every address of the app, by its route's own path. */
  const addresses = (tab: ReturnType<typeof openTab>) =>
    Object.keys(tab.app.router().routesByPath).map((path) =>
      path
        .replaceAll(/\$[a-zA-Z]+/g, newId())
        .replace(/\$$/, "nowhere")
        .replace(/(?<=.)\/$/, ""),
    );

  it("holds the question and signing in, and opens every other page as a document of its own", async () => {
    const { tab } = asked();
    await screen.findByRole("heading", QUESTION);
    const others = addresses(tab).filter(
      (path) => path !== CONNECT_PATH && path !== "/auth/sign-in",
    );
    expect(others).toEqual(
      expect.arrayContaining(["/", "/account", "/admin/agents", "/setup", "/auth/reset-password"]),
    );
    tab.view.unmount();
    tab.app.close();

    for (const path of others) {
      vi.mocked(loadPage).mockClear();
      const { api, tab } = asked();
      await screen.findByRole("heading", QUESTION);
      const before = api.wire.calls.length;
      void tab.app.router().navigate({ href: path });
      await waitFor(() => expect(loadPage, path).toHaveBeenCalledExactlyOnceWith(path));
      // Nothing of it was asked for or drawn: the question stays until the browser has left.
      expect(api.wire.calls, path).toHaveLength(before);
      expect(screen.getByRole("heading", QUESTION), path).toBeTruthy();
      tab.view.unmount();
      tab.app.close();
    }
  });

  it("leaves for no page that is only prepared, as one a pointer passes over is", async () => {
    const { api, tab } = asked();
    await screen.findByRole("heading", QUESTION);
    const before = api.wire.calls.length;
    void tab.app.router().preloadRoute({ to: "/account" });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(loadPage).not.toHaveBeenCalled();
    expect(api.wire.calls).toHaveLength(before);
    expect(screen.getByRole("heading", QUESTION)).toBeTruthy();
  });

  it("signs someone in and goes on to the question, in the one document", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const tab = openTab(api, api.addAppRequest());
    await signIn(user, tab, ana);
    expect(await screen.findByRole("heading", QUESTION)).toBeTruthy();
    expect(loadPage).not.toHaveBeenCalled();
  });

  it("does not go home in it when someone else signs in elsewhere", async () => {
    const user = userEvent.setup();
    const { api, tab } = asked();
    const bo = api.addPerson("Bo");
    await tab.page().findByRole("heading", QUESTION);
    const other = openTab(api, "/account");
    await signOut(user, other);
    await tab.page().findByRole("heading", { name: /^Sign in to/ });
    expect(loadPage).not.toHaveBeenCalled();
    await signIn(user, other, bo);
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/"));
    expect(tab.page().queryByRole("heading", { name: /^Hello/ })).toBeNull();
    expect(tab.page().queryByRole("navigation")).toBeNull();
  });

  it("is the only one so kept: elsewhere the app's pages follow each other", async () => {
    const { api, tab } = asked();
    tab.view.unmount();
    tab.app.close();
    const ordinary = openTab(api, "/account");
    await ordinary.page().findByRole("button", { name: "New token" });
    await act(() => ordinary.app.router().navigate({ href: api.addAppRequest() }));
    await screen.findByRole("heading", QUESTION);
    await act(() => ordinary.app.router().navigate({ href: "/" }));
    expect(await screen.findByRole("heading", { name: /^Hello/ })).toBeTruthy();
    expect(loadPage).not.toHaveBeenCalled();
  });
});

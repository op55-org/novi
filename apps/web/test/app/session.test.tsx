import { authRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { call } from "../../src/api/index.ts";
import { FakeBrowserNovi } from "./fake.ts";
import {
  cached,
  expectNowhere,
  keptInTab,
  openTab,
  signIn,
  signOut,
  type Tab,
} from "./harness.tsx";

/**
 * Everything a page holds belongs to one session: when it ends or changes,
 * in this tab or another, the page drops its cached answers, stops its
 * requests and disowns their answers, takes its toasts away, and starts
 * clean. Drafts kept in the browser are the person's: a session that ends
 * without their asking keeps them for their next sign-in; their own
 * sign-out, or anyone else's sign-in, forgets them.
 */

function browser() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  const bo = api.addPerson("Bo");
  const secret = api.addCollection("Ana's plans", ROOT_COLLECTION_ID);
  api.grant(ana.id, secret, "edit");
  api.grant(bo.id, ROOT_COLLECTION_ID, "view");
  api.grant(bo.id, secret, "none");
  const question = api.addThing("question", "Margins by region", secret);
  api.signedIn = ana.id;
  return { api, ana, bo, secret, question };
}

const open = (api: FakeBrowserNovi, path: string): Tab => openTab(api, path);

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe("the first page", () => {
  it("opens on the one answer that says who is signed in", async () => {
    const { api, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("button", { name: /^Account menu for Ana/ });
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    expect(api.callsTo("GET", /^\/api\/v1\/auth\/status$/)).toHaveLength(1);
    expect(api.callsTo("GET", /^\/api\/v1\/me$/)).toHaveLength(0);
  });
});

describe("who the first answer named", () => {
  const STATUS = /^\/api\/v1\/auth\/status$/;
  const accountOf = (tab: Tab, name: string) =>
    tab.page().findByRole("button", { name: new RegExp(`^Account menu for ${name}`) });

  it.each([
    [
      "they sign out",
      async (api: FakeBrowserNovi, tab: Tab) => {
        await signOut(userEvent.setup(), tab);
        expect(api.signedIn).toBeNull();
      },
    ],
    [
      "a request finds their session over",
      async (api: FakeBrowserNovi, tab: Tab) => {
        api.signedIn = null;
        await act(() => tab.app.queryClient().invalidateQueries());
      },
    ],
    [
      "they sign out in another tab",
      async (api: FakeBrowserNovi) => {
        const other = open(api, "/");
        await other.page().findByRole("heading", { name: "Hello, Ana" });
        await act(async () => {
          await call(authRoutes.signOut);
          await other.app.session.signedOut();
        });
      },
    ],
  ])("is nowhere in the page once %s, nor when the next person signs in", async (_, end) => {
    const user = userEvent.setup();
    const { api, ana, bo } = browser();
    const tab = open(api, "/");
    await accountOf(tab, "Ana");
    // Ana is held twice: in the sign-in state, and as the person signed in.
    expect(cached(tab).split(ana.email).length - 1).toBe(2);

    await end(api, tab);
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    await tab.page().findByLabelText("Email");
    expect(cached(tab)).not.toContain(ana.email);
    expect(cached(tab)).not.toContain(ana.id);

    await signIn(user, tab, bo);
    await accountOf(tab, "Bo");
    expect(cached(tab)).not.toContain(ana.email);
    expect(cached(tab)).not.toContain(ana.id);
    expectNowhere(/Ana/);
  });

  it("gives way to whoever another tab signs in while the answer is on its way", async () => {
    const { api, ana, bo } = browser();
    const answer = api.wire.hold("GET", STATUS);
    const tab = open(api, "/");
    await waitFor(() => expect(answer.count()).toBe(1));

    // The answer names Ana; Bo signs in elsewhere before it comes.
    api.signedIn = bo.id;
    const other = open(api, "/auth/sign-in");
    await act(() => other.app.session.signedIn(api.me(bo), "/"));
    answer.end();

    await accountOf(tab, "Bo");
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    expect(cached(tab)).not.toContain(ana.email);
  });
});

describe("in one tab", () => {
  it("shows the next person nothing the first one loaded, kept, or was told", async () => {
    const user = userEvent.setup();
    const { api, ana, bo, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });

    // Ana trashes a question: a toast offers Undo.
    await user.click(tab.page().getByRole("button", { name: "Actions for Margins by region" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await user.click(await screen.findByRole("button", { name: "Move to trash" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();

    // A draft kept in the tab, and a request on its way when she signs out.
    tab.app.keep().put("dashboard-edit.x", { by: ana.name });
    const items = api.wire.hold("GET", /^\/api\/v1\/trash$/);
    await user.click(tab.page().getByRole("link", { name: "Trash" }));
    await waitFor(() => expect(items.count()).toBe(1));

    await signOut(user, tab);
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    expect(items.count()).toBe(0);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(keptInTab()).toEqual([]);
    expect(tab.app.keep().get("dashboard-edit.x")).toBeUndefined();

    await signIn(user, tab, bo);
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    items.end();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expectNowhere(/Ana/);
    expectNowhere("Margins by region");
    expect(cached(tab)).not.toMatch(/Ana|Margins/);
    expect(api.callsTo("POST", /restore$/)).toEqual([]);
  });

  it("drops what it holds but drafts when a request finds the session over, and comes back after", async () => {
    const user = userEvent.setup();
    const { api, ana, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.keep().put("question-draft.y", { by: ana.name });

    // The session ends on the server; the next request finds out.
    api.signedIn = null;
    await userEvent.setup().click(tab.page().getByRole("link", { name: "Trash" }));
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    expect(cached(tab)).not.toMatch(/Ana's plans/);
    // Her draft, and whose it is, wait for her.
    expect(keptInTab().sort()).toEqual(["novi.owner", "novi.question-draft.y"]);

    await signIn(user, tab, ana);
    await waitFor(() => expect(tab.path()).toBe("/trash"));
    expect(tab.app.keep().get("question-draft.y")).toEqual({ by: ana.name });
  });

  it("forgets the drafts of a session that ended unasked when someone else signs in", async () => {
    const user = userEvent.setup();
    const { api, ana, bo, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.keep().put("question-draft.y", { by: ana.name });

    api.signedIn = null;
    await user.click(tab.page().getByRole("link", { name: "Trash" }));
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    await signIn(user, tab, bo);
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    expect(keptInTab()).toEqual(["novi.owner"]);
    expect(tab.app.keep().get("question-draft.y")).toBeUndefined();
    expect(sessionStorage.getItem("novi.owner")).toContain(bo.id);
  });

  it("sends someone else who signs in after it to their own home, not the page left behind", async () => {
    const user = userEvent.setup();
    const { api, bo, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });

    api.signedIn = null;
    await user.click(tab.page().getByRole("link", { name: "Trash" }));
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));

    await signIn(user, tab, bo);
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    expect(tab.path()).toBe("/");
    expectNowhere(/Ana/);
  });

  it("starts clean when it finds the browser signed in as someone else", async () => {
    const { api, bo, secret } = browser();
    const tab = open(api, `/collection/${secret}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });

    // Another tab, which this one did not hear, signed Bo in.
    api.signedIn = bo.id;
    await act(() => tab.app.queryClient().invalidateQueries());
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    expect(tab.path()).toBe("/");
    expectNowhere(/Ana/);
    expect(cached(tab)).not.toMatch(/Ana/);
  });
});

describe("across tabs", () => {
  it("sends every tab to sign in when one signs out, with what each held dropped", async () => {
    const user = userEvent.setup();
    const { api, secret } = browser();
    const first = open(api, `/collection/${secret}`);
    const second = open(api, "/");
    await first.page().findByRole("heading", { name: "Ana's plans" });
    await second.page().findByRole("heading", { name: "Hello, Ana" });

    await signOut(user, second);
    await waitFor(() => expect(second.path()).toBe("/auth/sign-in"));
    await waitFor(() => expect(first.path()).toBe("/auth/sign-in"));
    expect(cached(first)).not.toMatch(/Ana's plans/);
    expect(first.page().queryByText("Ana's plans")).toBeNull();
  });

  it("keeps each tab's drafts when one finds the session over, and forgets them when one signs out", async () => {
    const user = userEvent.setup();
    const { api, ana, secret } = browser();
    const first = open(api, `/collection/${secret}`);
    const second = open(api, "/");
    await first.page().findByRole("heading", { name: "Ana's plans" });
    await second.page().findByRole("heading", { name: "Hello, Ana" });
    first.app.keep().put("question-draft.first", { by: ana.name });

    // The session ends on the server; the second tab's next request finds out.
    api.signedIn = null;
    await act(() => second.app.queryClient().invalidateQueries());
    await waitFor(() => expect(second.path()).toBe("/auth/sign-in"));
    await waitFor(() => expect(first.path()).toBe("/auth/sign-in"));
    expect(first.app.keep().get("question-draft.first")).toEqual({ by: ana.name });

    // Back as herself, and then she signs out by her own act: every tab forgets.
    await signIn(user, first, ana);
    await waitFor(() => expect(first.path()).toBe(`/collection/${secret}`));
    await waitFor(() => expect(second.path()).not.toBe("/auth/sign-in"));
    expect(first.app.keep().get("question-draft.first")).toEqual({ by: ana.name });
    await signOut(user, second);
    await waitFor(() => expect(first.path()).toBe("/auth/sign-in"));
    expect(first.app.keep().get("question-draft.first")).toBeUndefined();
    expect(keptInTab()).toEqual([]);
  });

  it("forgets the drafts a tab kept at sign-in when the person signs out in another", async () => {
    const { api, ana, secret } = browser();
    const first = open(api, `/collection/${secret}`);
    await first.page().findByRole("heading", { name: "Ana's plans" });
    first.app.keep().put("question-draft.first", { by: ana.name });
    api.signedIn = null;
    await act(() => first.app.queryClient().invalidateQueries());
    await waitFor(() => expect(first.path()).toBe("/auth/sign-in"));
    expect(first.app.keep().get("question-draft.first")).toEqual({ by: ana.name });

    // Another tab, signed in again, signs out by her own act; this one did not hear the sign-in.
    const second = open(api, "/auth/sign-in");
    await act(() => second.app.session.signedOut());
    await waitFor(() => expect(first.app.keep().get("question-draft.first")).toBeUndefined());
    expect(first.path()).toBe("/auth/sign-in");
  });

  it("starts a tab clean as the new person when another tab signs someone else in", async () => {
    const user = userEvent.setup();
    const { api, bo, secret } = browser();
    const first = open(api, `/collection/${secret}`);
    const second = open(api, "/");
    await first.page().findByRole("heading", { name: "Ana's plans" });
    await second.page().findByRole("heading", { name: "Hello, Ana" });

    // The first tab has a dialog open with something typed in it.
    await user.click(first.page().getAllByRole("button", { name: "New" })[0] as HTMLElement);
    await user.click(await screen.findByRole("menuitem", { name: "Collection" }));
    await user.type(await screen.findByLabelText("Name"), "Ana's draft");

    // The second tab signs out. (In this test both tabs share one document, where
    // the first tab's dialog hides the second from the pointer: sign out as its
    // menu does.)
    await act(async () => {
      await call(authRoutes.signOut);
      await second.app.session.signedOut();
    });
    await waitFor(() => expect(first.path()).toBe("/auth/sign-in"));
    expect(screen.queryByDisplayValue("Ana's draft")).toBeNull();

    await signIn(user, second, bo);
    await second.page().findByRole("heading", { name: "Hello, Bo" });
    await first.page().findByRole("heading", { name: "Hello, Bo" });
    expect(first.path()).toBe("/");
    expect(screen.queryByDisplayValue("Ana's draft")).toBeNull();
    expectNowhere(/Ana/);
    expect(cached(first)).not.toMatch(/Ana/);
  });
});

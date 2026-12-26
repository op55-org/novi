import { ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { goAway } from "../../src/features/auth/away.ts";
import { FakeBrowserNovi, newId } from "./fake.ts";
import { openTab, remembered, signIn, signOut, type Tab } from "./harness.tsx";

/**
 * The sign-in page: signing in through a provider, which leaves for the
 * provider and comes back where the person was going; what it says when a
 * sign-in through a provider did not sign them in; no password form while
 * single sign-on is required; and, when the person is there because their
 * session ended, a line that says so, and that their unsaved work waits.
 */

vi.mock("../../src/features/auth/away.ts", () => ({ goAway: vi.fn(() => true) }));

const ENDED = "Your session ended. Sign in to go on.";
const KEPT = "Your unsaved changes are kept.";

function browser() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  const bo = api.addPerson("Bo");
  const okta = { id: newId(), name: "Okta", enabled: true };
  api.providers.push(okta);
  const plans = api.addCollection("Ana's plans", ROOT_COLLECTION_ID);
  api.grant(ana.id, plans, "edit");
  return { api, ana, bo, okta, plans };
}

/** Ends the session on the server, and has the tab find out by its next request. */
async function endSession(api: FakeBrowserNovi, tab: Tab) {
  api.signedIn = null;
  await userEvent.setup().click(tab.page().getByRole("link", { name: "Trash" }));
  await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
}

/** Long enough for an answer to have done whatever it does. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(goAway).mockClear();
});

describe("when the session ended", () => {
  it("says so, and that the unsaved work a page held is kept", async () => {
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    // A page holding unsaved work, as a question or a dashboard being changed does.
    tab.app.session.keepOnEnd(() => {
      tab.app.keep().put("question-draft.y", { by: ana.name });
      return true;
    });

    await endSession(api, tab);
    const status = await tab.page().findByRole("status");
    expect(status.textContent).toBe(`${ENDED} ${KEPT}`);
  });

  it("says only that it ended when no page held unsaved work", async () => {
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.session.keepOnEnd(() => false);

    await endSession(api, tab);
    expect((await tab.page().findByRole("status")).textContent).toBe(ENDED);
  });

  it("says so in a tab opened again after the session expired, without claiming work", async () => {
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const first = openTab(api, `/collection/${plans}`);
    await first.page().findByRole("heading", { name: "Ana's plans" });
    first.view.unmount();
    first.app.close();

    // The tab is reloaded after the session expired: its store is still Ana's.
    api.signedIn = null;
    const again = openTab(api, `/collection/${plans}`);
    await waitFor(() => expect(again.path()).toBe("/auth/sign-in"));
    expect((await again.page().findByRole("status")).textContent).toBe(ENDED);
  });

  it("says nothing after the person's own sign-out", async () => {
    const user = userEvent.setup();
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.session.keepOnEnd(() => true);

    await signOut(user, tab);
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    await tab.page().findByRole("button", { name: "Sign in" });
    expect(screen.queryByText(ENDED, { exact: false })).toBeNull();
    expect(screen.queryByText(KEPT, { exact: false })).toBeNull();
  });

  it("says nothing to someone who opens the sign-in page in a new tab", async () => {
    const { api } = browser();
    const tab = openTab(api, "/auth/sign-in");
    await tab.page().findByRole("button", { name: "Sign in" });
    expect(screen.queryByText(ENDED, { exact: false })).toBeNull();
  });

  it("stops saying so once the same person signs in, and their work is back", async () => {
    const user = userEvent.setup();
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.session.keepOnEnd(() => {
      tab.app.keep().put("question-draft.y", { by: ana.name });
      return true;
    });
    await endSession(api, tab);

    await signIn(user, tab, ana);
    await waitFor(() => expect(tab.path()).toBe("/trash"));
    expect(tab.app.keep().get("question-draft.y")).toEqual({ by: ana.name });
    expect(tab.app.keep().waiting()).toEqual({ person: ana.id, work: false });
  });
});

describe("signing in through a provider", () => {
  it("goes to the provider once, asking to come back where the person was going", async () => {
    const user = userEvent.setup();
    const { api, okta } = browser();
    const tab = openTab(api, "/auth/sign-in?next=%2Fcollection%2Fabc%3Fx%3D1");
    const button = await tab.page().findByRole("button", { name: "Continue with Okta" });

    await user.click(button);
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(goAway).toHaveBeenCalledWith(
      "https://login.example.com/authorize?client_id=novi&state=s1",
    );
    expect(api.starts).toEqual([{ providerId: okta.id, returnTo: "/collection/abc?x=1" }]);

    // On its way: pressing again starts nothing.
    await user.click(button);
    expect(api.callsTo("POST", /\/start$/)).toHaveLength(1);
    expect(goAway).toHaveBeenCalledTimes(1);
  });

  it("brings the person back where they were, with their draft, after their session ended", async () => {
    const user = userEvent.setup();
    const { api, ana, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.session.keepOnEnd(() => {
      tab.app.keep().put("question-draft.y", { by: ana.name });
      return true;
    });
    await endSession(api, tab);
    expect((await tab.page().findByRole("status")).textContent).toBe(`${ENDED} ${KEPT}`);

    await user.click(tab.page().getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(goAway).toHaveBeenCalled());
    expect(api.starts.at(-1)?.returnTo).toBe("/trash");

    // The tab leaves for the provider and is loaded again at the address the server sends it to.
    tab.view.unmount();
    tab.app.close();
    const back = openTab(api, api.providerSignedIn(ana));
    await waitFor(() => expect(back.path()).toBe("/trash"));
    await back.page().findByRole("heading", { name: "Trash" });
    expect(back.app.keep().get("question-draft.y")).toEqual({ by: ana.name });
  });

  it("forgets the draft when someone else comes back through the provider", async () => {
    const { api, ana, bo, plans } = browser();
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${plans}`);
    await tab.page().findByRole("heading", { name: "Ana's plans" });
    tab.app.keep().put("question-draft.y", { by: ana.name });
    await endSession(api, tab);
    await userEvent.setup().click(tab.page().getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(goAway).toHaveBeenCalled());

    tab.view.unmount();
    tab.app.close();
    const back = openTab(api, api.providerSignedIn(bo));
    await back.page().findByRole("heading", { name: "Trash" });
    expect(back.app.keep().get("question-draft.y")).toBeUndefined();
    expect(sessionStorage.getItem("novi.owner")).toContain(bo.id);
  });

  it("says why it did not sign them in, in Novi's words, naming the provider", async () => {
    const { api, okta } = browser();
    // What every refusal by the provider's rules is told, whether or not an account has the address.
    const tab = openTab(api, `/auth/sign-in?failed=not-admitted&provider=${okta.id}`);
    const alert = await tab.page().findByRole("alert");
    expect(alert.textContent).toBe(
      "Okta signed you in, but that does not give you an account here. Ask an administrator to add you, or to connect your account to Okta.",
    );
  });

  it("says it of a provider it cannot name, as a sentence", async () => {
    const { api } = browser();
    // A provider since turned off or deleted is not among the ways to sign in.
    const tab = openTab(api, "/auth/sign-in?failed=not-admitted&provider=gone");
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Your organization's provider signed you in, but that does not give you an account here. Ask an administrator to add you, or to connect your account to your organization's provider.",
    );
  });

  it("says to start again when Novi could not finish a sign-in", async () => {
    const { api, okta } = browser();
    const tab = openTab(api, `/auth/sign-in?failed=interrupted&provider=${okta.id}`);
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Novi could not finish signing you in. Start again.",
    );
  });

  it("says to start here when the provider's own page began it", async () => {
    const { api, okta } = browser();
    const tab = openTab(api, `/auth/sign-in?failed=started-elsewhere&provider=${okta.id}`);
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Signing in starts here, not at Okta. Choose Okta below.",
    );
  });

  it("says nothing of a failure the address names that Novi does not know", async () => {
    const { api } = browser();
    const tab = openTab(api, "/auth/sign-in?failed=%3Cb%3Eoops%3C%2Fb%3E&provider=x");
    await tab.page().findByRole("button", { name: "Continue with Okta" });
    expect(tab.page().queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/oops/)).toBeNull();
  });

  it("drops the failure once another attempt starts", async () => {
    const user = userEvent.setup();
    const { api, okta } = browser();
    const tab = openTab(api, `/auth/sign-in?failed=cancelled&provider=${okta.id}`);
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Signing in with Okta was cancelled.",
    );
    await user.click(tab.page().getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(tab.page().queryByRole("alert")).toBeNull());
  });

  it("says when the address has tried too often", async () => {
    const user = userEvent.setup();
    const { api } = browser();
    api.startsLeft = 0;
    const tab = openTab(api, "/auth/sign-in");
    await user.click(await tab.page().findByRole("button", { name: "Continue with Okta" }));
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Too many attempts to sign in. Try again in 10 minutes.",
    );
    expect(goAway).not.toHaveBeenCalled();
  });

  it("offers no password form while single sign-on is required", async () => {
    const { api } = browser();
    api.ssoRequired = true;
    const tab = openTab(api, "/auth/sign-in");
    await tab.page().findByRole("button", { name: "Continue with Okta" });
    expect(tab.page().queryByLabelText("Password")).toBeNull();
    expect(tab.page().queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(screen.queryByText("Forgot your password? Ask an administrator.")).toBeNull();
  });
});

describe("signing in with a name and password a provider checks", () => {
  function withDirectory() {
    const all = browser();
    const acme = { id: newId(), name: "Acme", enabled: true, shape: "credentials" as const };
    all.api.providers.push(acme);
    all.api.directory.set("bo", { password: "from the directory", personId: all.bo.id });
    return { ...all, acme };
  }

  it("opens its own form in place of the others, and goes where the person was going", async () => {
    const user = userEvent.setup();
    const { api, acme } = withDirectory();
    const tab = openTab(api, "/auth/sign-in?next=%2Ftrash");
    await user.click(await tab.page().findByRole("button", { name: "Continue with Acme" }));
    await tab.page().findByRole("heading", { name: "Sign in with Acme" });
    expect(tab.page().queryByLabelText("Email")).toBeNull();
    expect(tab.page().queryByRole("button", { name: "Continue with Okta" })).toBeNull();

    await user.type(tab.page().getByLabelText("User name"), " bo ");
    await user.type(tab.page().getByLabelText("Password"), "from the directory");
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(tab.path()).toBe("/trash"));
    expect(api.callsTo("POST", /\/sign-in$/).map(({ path, body }) => [path, body])).toEqual([
      [`/api/v1/auth/providers/${acme.id}/sign-in`, { name: "bo", password: "from the directory" }],
    ]);
  });

  it("sends nothing without a password, and says the same of a wrong one as of a wrong name", async () => {
    const user = userEvent.setup();
    const { api } = withDirectory();
    const tab = openTab(api, "/auth/sign-in");
    await user.click(await tab.page().findByRole("button", { name: "Continue with Acme" }));
    await user.type(await tab.page().findByLabelText("User name"), "bo");
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    expect(tab.page().getByText("Enter your password.")).toBeTruthy();
    expect(api.callsTo("POST", /\/sign-in$/)).toHaveLength(0);

    const said = [];
    for (const name of ["bo", "nobody"]) {
      await user.clear(tab.page().getByLabelText("User name"));
      await user.type(tab.page().getByLabelText("User name"), name);
      await user.clear(tab.page().getByLabelText("Password"));
      await user.type(tab.page().getByLabelText("Password"), "wrong");
      await user.click(tab.page().getByRole("button", { name: "Sign in" }));
      await waitFor(() => expect(api.callsTo("POST", /\/sign-in$/)).toHaveLength(said.length + 1));
      said.push((await tab.page().findByRole("alert")).textContent);
    }
    expect(said[0]).toMatch(/^Acme does not take that name and password\./);
    expect(said[1]).toBe(said[0]);
  });

  it("says how long to wait after too many attempts", async () => {
    const user = userEvent.setup();
    const { api } = withDirectory();
    api.guessesLeft = 0;
    const tab = openTab(api, "/auth/sign-in");
    await user.click(await tab.page().findByRole("button", { name: "Continue with Acme" }));
    await user.type(await tab.page().findByLabelText("User name"), "bo");
    await user.type(tab.page().getByLabelText("Password"), "x");
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Too many attempts to sign in. Try again in 10 minutes.",
    );
  });

  it("goes back to the other ways", async () => {
    const user = userEvent.setup();
    const { api } = withDirectory();
    const tab = openTab(api, "/auth/sign-in");
    await user.click(await tab.page().findByRole("button", { name: "Continue with Acme" }));
    await user.click(await tab.page().findByRole("button", { name: "Sign in another way" }));
    expect(tab.page().getByLabelText("Email")).toBeTruthy();
    expect(tab.page().getByRole("button", { name: "Continue with Okta" })).toBeTruthy();
  });

  /** Opens Acme's form at `path`, fills it in as Bo, and sends it. */
  async function signInWithAcme(tab: Tab, password = "from the directory") {
    const user = userEvent.setup();
    await user.click(await tab.page().findByRole("button", { name: "Continue with Acme" }));
    await user.type(await tab.page().findByLabelText("User name"), "bo");
    await user.type(tab.page().getByLabelText("Password"), password);
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    return user;
  }

  it("keeps the password nowhere once it is sent", async () => {
    const { api } = withDirectory();
    api.guessesLeft = 0;
    const tab = openTab(api, "/auth/sign-in");
    const held = api.wire.hold("POST", /\/sign-in$/);
    const user = await signInWithAcme(tab);
    await waitFor(() => expect(held.count()).toBe(1));
    const field = () => tab.page().getByLabelText("Password") as HTMLInputElement;
    // On its way, answered, and left.
    expect(field().value).toBe("");
    held.end();
    await tab.page().findByRole("alert");
    expect(field().value).toBe("");
    expect(remembered(tab)).not.toContain("from the directory");
    await user.click(tab.page().getByRole("button", { name: "Sign in another way" }));
    expect(field().value).toBe("");
    expect(remembered(tab)).not.toContain("from the directory");
  });

  it("sends someone whose password must be changed to where it is changed", async () => {
    const { api, bo } = withDirectory();
    api.directory.set("bo", {
      password: "from the directory",
      personId: bo.id,
      mustChange: true,
    });
    const tab = openTab(api, "/auth/sign-in");
    await signInWithAcme(tab);
    expect((await tab.page().findByRole("alert")).textContent).toBe(
      "Acme wants your password changed before you sign in with it. Change it there, then sign in here with the new one.",
    );
    expect(api.signedIn).toBeNull();
  });

  it("does nothing with the answer to a sign-in the person left for another way", async () => {
    const { api } = withDirectory();
    const tab = openTab(api, "/auth/sign-in?next=%2Ftrash");
    const held = api.wire.hold("POST", /\/sign-in$/);
    const user = await signInWithAcme(tab);
    await waitFor(() => expect(held.count()).toBe(1));
    await user.click(tab.page().getByRole("button", { name: "Sign in another way" }));
    await tab.page().findByLabelText("Email");
    held.end();
    await settle();
    expect(tab.path()).toBe("/auth/sign-in");
    expect(tab.page().getByRole("heading", { name: "Sign in to Novi" })).toBeTruthy();
    expect(tab.page().queryByRole("alert")).toBeNull();
  });

  it("says nothing of a way that failed on the one chosen after it", async () => {
    const { api } = withDirectory();
    const tab = openTab(api, "/auth/sign-in");
    const user = await signInWithAcme(tab, "wrong");
    await tab.page().findByRole("alert");
    await user.click(tab.page().getByRole("button", { name: "Sign in another way" }));
    expect(tab.page().queryByRole("alert")).toBeNull();
  });

  it("has one sign-in on its way at a time, whatever the way", async () => {
    const user = userEvent.setup();
    const { api, ana, bo } = withDirectory();
    const door = { id: newId(), name: "Front door", enabled: true, shape: "per-request" as const };
    api.providers.push(door);
    api.carried = bo.id;
    api.signedOutHere = true;
    const tab = openTab(api, "/auth/sign-in");
    const held = api.wire.hold("POST", /\/(start|continue|sign-in)$/);
    await user.type(await tab.page().findByLabelText("Email"), ana.email);
    await user.type(tab.page().getByLabelText("Password"), ana.password);
    await user.click(tab.page().getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(held.count()).toBe(1));

    await user.click(tab.page().getByRole("button", { name: "Continue with Front door" }));
    await user.click(tab.page().getByRole("button", { name: "Continue with Acme" }));
    await user.click(tab.page().getByRole("button", { name: "Continue with Okta" }));
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    await settle();
    expect(held.count()).toBe(1);
    // What was typed was not sent, so it is still there.
    expect((tab.page().getByLabelText("Password") as HTMLInputElement).value).toBe(ana.password);
    expect(api.signedIn).toBeNull();
    held.end();
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
  });

  it("tells Novi's own form from a provider's by its shape, whatever the server calls it", async () => {
    const user = userEvent.setup();
    const { api, ana } = withDirectory();
    api.ownMethod = { id: "novi-accounts", name: "Novi accounts" };
    const tab = openTab(api, "/auth/sign-in");
    await tab.page().findByRole("button", { name: "Continue with Acme" });
    expect(tab.page().queryByRole("button", { name: "Continue with Novi accounts" })).toBeNull();

    await user.type(tab.page().getByLabelText("Email"), ana.email);
    await user.type(tab.page().getByLabelText("Password"), "not it");
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    // Said once, in the form it was typed in.
    const said = await tab
      .page()
      .findAllByText(
        "That email and password do not match an active account. Check them and try again.",
      );
    expect(said.map((each) => each.closest("form") !== null)).toEqual([true]);

    await user.type(tab.page().getByLabelText("Password"), ana.password);
    await user.click(tab.page().getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(tab.path()).toBe("/"));
  });

  it("shows its form at once where it is the only form there is", async () => {
    const { api } = withDirectory();
    api.ssoRequired = true;
    const tab = openTab(api, "/auth/sign-in");
    expect(await tab.page().findByLabelText("User name")).toBeTruthy();
    expect(tab.page().queryByRole("button", { name: "Continue with Acme" })).toBeNull();
    expect(tab.page().getByRole("button", { name: "Continue with Okta" })).toBeTruthy();
    expect(tab.page().getByRole("heading", { name: "Sign in to Novi" })).toBeTruthy();
  });
});

describe("a proxy that has signed the person in already", () => {
  function behindProxy() {
    const all = browser();
    const door = { id: newId(), name: "Front door", enabled: true, shape: "per-request" as const };
    all.api.providers.push(door);
    all.api.carried = all.bo.id;
    return { ...all, door };
  }

  it("never meets the sign-in page: it goes on by itself, once, by a request the server guards", async () => {
    const { api, bo, door } = behindProxy();
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("heading", { name: "Trash" });
    expect(api.signedIn).toBe(bo.id);
    expect(api.callsTo("POST", /\/continue$/).map(({ path, body }) => [path, body])).toEqual([
      [`/api/v1/auth/providers/${door.id}/continue`, { asked: false }],
    ]);
  });

  it("goes on from the sign-in page to where they were going", async () => {
    const { api } = behindProxy();
    const tab = openTab(api, "/auth/sign-in?next=%2Ftrash");
    await tab.page().findByRole("heading", { name: "Trash" });
  });

  it("does not go on by itself after a sign-out the page has not heard of", async () => {
    const { api } = behindProxy();
    const held = api.wire.hold("GET", /auth\/status$/);
    const tab = openTab(api, "/trash");
    await waitFor(() => expect(held.count()).toBe(1));
    // Answered before they signed out in another tab, and read after.
    api.signedOutHere = true;
    held.end();
    // Asked again, the server offers it and no longer says to go on: the page only offers it too.
    await tab.page().findByRole("button", { name: "Continue with Front door" });
    expect(tab.page().queryByRole("alert")).toBeNull();
    expect(api.signedIn).toBeNull();
  });

  it("stays signed out after signing out, until they go on", async () => {
    const user = userEvent.setup();
    const { api, bo } = behindProxy();
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("heading", { name: "Trash" });
    await signOut(user, tab);
    await waitFor(() => expect(tab.path()).toBe("/auth/sign-in"));
    const go = await tab.page().findByRole("button", { name: "Continue with Front door" });
    expect(api.signedIn).toBeNull();
    await user.click(go);
    await waitFor(() => expect(tab.path()).toBe("/"));
    expect(api.signedIn).toBe(bo.id);
    expect(api.callsTo("POST", /\/continue$/).map(({ body }) => body)).toEqual([
      { asked: false },
      { asked: true },
    ]);
  });

  it("is told why it does not sign them in", async () => {
    const { api } = behindProxy();
    const refusal =
      "Front door knows you, but that does not give you an account here. Ask an administrator to add you, or to connect your account to Front door.";
    api.carriedRefused = refusal;
    const tab = openTab(api, "/trash");
    expect((await tab.page().findByRole("alert")).textContent).toBe(refusal);
    // Asked once: the refusal stands until they press to go on.
    expect(api.callsTo("POST", /\/continue$/)).toHaveLength(1);
    api.carriedRefused = null;
    await userEvent
      .setup()
      .click(tab.page().getByRole("button", { name: "Continue with Front door" }));
    await waitFor(() => expect(tab.path()).toBe("/trash"));
  });

  it("goes round no loop when only some requests say who they are from", async () => {
    const { api } = behindProxy();
    api.carriedAtFirstOnly = true;
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("heading", { name: "Sign in to Novi" });
    expect(tab.path()).toBe("/auth/sign-in");
    expect(api.callsTo("GET", /auth\/status$/).length).toBeLessThan(6);
    expect(api.callsTo("POST", /\/continue$/).length).toBeLessThan(4);
  });
});

describe("setting Novi up", () => {
  it("keeps the first password nowhere once it is sent, and takes another when it is refused", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    api.setupToken = "setup-token-0001";
    const tab = openTab(api, "/setup#token=setup-token-0001");
    await user.type(await tab.page().findByLabelText("Your name"), "Ada");
    await user.type(tab.page().getByLabelText("Email"), "ada@example.com");
    const field = tab.page().getByLabelText("Password") as HTMLInputElement;
    const send = () => user.click(tab.page().getByRole("button", { name: "Create administrator" }));

    const held = api.wire.hold("POST", /\/setup$/);
    await user.type(field, "baseball");
    await send();
    await waitFor(() => expect(held.count()).toBe(1));
    expect(field.value).toBe("");
    held.end();
    expect(await tab.page().findByText(/one of the most used/)).toBeTruthy();
    expect(tab.page().queryByText("A password needs at least 8 characters.")).toBeNull();
    expect(field.value).toBe("");
    expect(remembered(tab)).not.toContain("baseball");
    // What is no password stays as it was typed.
    expect((tab.page().getByLabelText("Email") as HTMLInputElement).value).toBe("ada@example.com");

    await user.type(field, "a long password");
    await send();
    await waitFor(() => expect(tab.path()).toBe("/"));
    expect([...api.people.values()]).toMatchObject([
      { name: "Ada", email: "ada@example.com", password: "a long password", isAdmin: true },
    ]);
    expect(remembered(tab)).not.toContain("a long password");
  });
});

describe("a link sent to someone", () => {
  const TOKEN = "invitation-token-0001";

  it.each([
    ["an invitation", "invitation", "/auth/invitation", "Set password and sign in"],
    ["a reset", "password-reset", "/auth/reset-password", "Save password and sign in"],
  ] as const)(
    "keeps the password nowhere once it is sent, and takes another when it is refused: %s",
    async (_name, kind, path, button) => {
      const user = userEvent.setup();
      const { api, bo } = browser();
      api.links.set(TOKEN, { kind, personId: bo.id });
      const tab = openTab(api, `${path}#token=${TOKEN}`);
      const field = (await tab.page().findByLabelText(/New password/)) as HTMLInputElement;
      const held = api.wire.hold("POST", /\/link\/complete$/);
      await user.type(field, "baseball");
      await user.click(tab.page().getByRole("button", { name: button }));
      await waitFor(() => expect(held.count()).toBe(1));
      const tooShort = () => tab.page().queryByText("A password needs at least 8 characters.");
      // On its way: Enter again asks for nothing more, and calls the empty field no mistake.
      expect(field.value).toBe("");
      await user.type(field, "{Enter}");
      expect(tooShort()).toBeNull();
      held.end();
      // Refused, in the server's words.
      expect(await tab.page().findByText(/one of the most used/)).toBeTruthy();
      expect(tooShort()).toBeNull();
      expect(field.value).toBe("");
      expect(remembered(tab)).not.toContain("baseball");
      expect(api.wire.calls.filter((call) => call.path.endsWith("/complete"))).toHaveLength(1);

      await user.type(field, "a long password");
      await user.click(tab.page().getByRole("button", { name: button }));
      await waitFor(() => expect(tab.path()).toBe("/"));
      expect(bo.password).toBe("a long password");
      expect(remembered(tab)).not.toContain("a long password");
    },
  );

  it("signs an invited person in at home, with no toast to say what the page does", async () => {
    const { api, bo } = browser();
    api.links.set(TOKEN, { kind: "invitation", personId: bo.id });
    const tab = openTab(api, `/auth/invitation#token=${TOKEN}`);
    const user = userEvent.setup();
    await tab.page().findByRole("heading", { name: "Welcome, Bo" });
    await user.type(tab.page().getByLabelText(/New password/), "a long password");
    await user.click(tab.page().getByRole("button", { name: "Set password and sign in" }));
    await waitFor(() => expect(tab.path()).toBe("/"));
    expect(api.links.has(TOKEN)).toBe(false);
    expect(document.querySelector(".ui-toast")).toBeNull();
  });

  it("says a new password was set, and what it did elsewhere", async () => {
    const { api, bo } = browser();
    api.links.set(TOKEN, { kind: "password-reset", personId: bo.id });
    const tab = openTab(api, `/auth/reset-password#token=${TOKEN}`);
    const user = userEvent.setup();
    await tab.page().findByRole("heading", { name: "Choose a new password" });
    await user.type(tab.page().getByLabelText(/New password/), "a long password");
    await user.click(tab.page().getByRole("button", { name: "Save password and sign in" }));
    expect(await screen.findByText("Password changed")).toBeTruthy();
    expect(screen.getByText("You were signed out everywhere else.")).toBeTruthy();
    // Bo had no tokens: nothing was offered about them.
    expect(screen.queryByRole("checkbox", { name: /tokens/ })).toBeNull();
  });

  it("offers, checked, to revoke the person's tokens, and does what it said", async () => {
    const { api, bo } = browser();
    api.addToken(bo, "Claude");
    api.addToken(bo, "Script");
    api.links.set(TOKEN, { kind: "password-reset", personId: bo.id });
    const tab = openTab(api, `/auth/reset-password#token=${TOKEN}`);
    const user = userEvent.setup();
    const choice = (await tab
      .page()
      .findByRole("checkbox", { name: "Revoke your 2 tokens for agents too" })) as HTMLInputElement;
    expect(choice.checked).toBe(true);
    await user.type(tab.page().getByLabelText(/New password/), "a long password");
    await user.click(tab.page().getByRole("button", { name: "Save password and sign in" }));
    expect(
      await screen.findByText("You were signed out everywhere else, and your tokens were revoked."),
    ).toBeTruthy();
    expect(api.liveTokens(bo)).toEqual([]);
    expect(api.wire.calls.find((call) => call.path === "/api/v1/auth/link/complete")?.body).toEqual(
      { token: TOKEN, password: "a long password", revokeTokens: true },
    );
  });

  it("keeps the person's tokens when they uncheck it", async () => {
    const { api, bo } = browser();
    api.addToken(bo, "Claude");
    api.links.set(TOKEN, { kind: "password-reset", personId: bo.id });
    const tab = openTab(api, `/auth/reset-password#token=${TOKEN}`);
    const user = userEvent.setup();
    await user.click(
      await tab.page().findByRole("checkbox", { name: "Revoke your token for agents too" }),
    );
    await user.type(tab.page().getByLabelText(/New password/), "a long password");
    await user.click(tab.page().getByRole("button", { name: "Save password and sign in" }));
    expect(await screen.findByText("You were signed out everywhere else.")).toBeTruthy();
    expect(api.liveTokens(bo).map((token) => token.name)).toEqual(["Claude"]);
  });
});

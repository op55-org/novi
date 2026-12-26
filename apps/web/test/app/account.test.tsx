import { ROOT_COLLECTION_ID, tokenRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { goAway } from "../../src/features/auth/away.ts";
import { pickCollection } from "../pick.ts";
import { refuse } from "../wire.ts";
import { FakeBrowserNovi, newId } from "./fake.ts";
import { openTab, remembered } from "./harness.tsx";

/**
 * The account page says how the person signs in, and offers a password
 * change only where the password is theirs. Making a token asks the person
 * to show it is them; signing out everywhere and changing the password
 * offer to revoke their tokens too.
 */

vi.mock("../../src/features/auth/away.ts", () => ({ goAway: vi.fn(() => true) }));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(goAway).mockClear();
});

describe("how a person signs in", () => {
  it("names their providers, and offers no password change without a password of theirs", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const okta = { id: newId(), name: "Okta", shape: "redirect" as const };
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [okta],
      sessionProvider: okta,
    });
    api.signedIn = ana.id;
    openTab(api, "/account");
    expect(await screen.findByText("Okta")).toBeTruthy();
    expect(screen.getByText("Signs in with")).toBeTruthy();
    expect(screen.queryByLabelText("Current password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Change password" })).toBeNull();
  });

  it("names their password beside their providers, and lets them change it", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signInWays.set(ana.id, {
      canChangePassword: true,
      password: true,
      providers: [{ id: newId(), name: "Okta", shape: "redirect" }],
      sessionProvider: null,
    });
    api.signedIn = ana.id;
    openTab(api, "/account");
    expect(await screen.findByText("Password and Okta")).toBeTruthy();
    expect(screen.getByLabelText("Current password")).toBeTruthy();
  });
});

/** The New token dialog, opened on the account page, with a name typed. */
async function newTokenDialog(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: "New token" }));
  const dialog = await screen.findByRole("dialog", { name: "New token" });
  await user.type(within(dialog).getByLabelText("Name"), name);
  return dialog;
}

describe("making a token", () => {
  it("asks someone who signs in with a password for it, and says when it is wrong", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");

    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    expect(within(dialog).getByText("Enter your password.")).toBeTruthy();
    expect(api.wire.calls.filter((call) => call.method === "POST")).toHaveLength(0);

    await user.type(within(dialog).getByLabelText("Your password"), "not it");
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    expect(await within(dialog).findByText("That password is not right.")).toBeTruthy();
    expect(api.liveTokens(ana)).toHaveLength(0);

    // Sent, it is not kept: it is typed again, and the rest of the form is as it was.
    const password = within(dialog).getByLabelText("Your password") as HTMLInputElement;
    expect(password.value).toBe("");
    expect(within(dialog).queryByText("Enter your password.")).toBeNull();
    await user.type(password, ana.password);
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    expect(await screen.findByRole("dialog", { name: "Claude" })).toBeTruthy();
    expect(api.liveTokens(ana).map((token) => token.name)).toEqual(["Claude"]);
  });

  it("shows the token it made, which is shown once, though the list cannot be read after it", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    await user.type(within(dialog).getByLabelText("Your password"), ana.password);

    const recover = api.wire.failWhile("GET", /^\/api\/v1\/me\/tokens$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    const made = await screen.findByRole("dialog", { name: "Claude" });
    await waitFor(() => expect(api.callsTo("GET", /\/me\/tokens$/).length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.contains(made)).toBe(true);
    expect(screen.getByText("Novi could not read this page again.")).toBeTruthy();
    await user.click(within(made).getByRole("button", { name: "Done" }));

    recover();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await within(await screen.findByRole("list", { name: "Tokens" })).findByText("Claude"),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
    );
  });

  it("sends someone without a password through their provider and back to the dialog", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const okta = { id: newId(), name: "Okta", shape: "redirect" as const };
    api.providers.push({ ...okta, enabled: true });
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [okta],
      sessionProvider: okta,
    });
    api.signedIn = ana.id;
    api.signedInRecently = false;
    const tab = openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    expect(within(dialog).queryByLabelText("Your password")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Sign in again to make a token");
    await user.click(within(alert).getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(api.starts).toEqual([{ providerId: okta.id, returnTo: "/account?token=new" }]);
    expect(api.liveTokens(ana)).toHaveLength(0);

    // The tab leaves for the provider and is loaded again where the server sends it.
    tab.view.unmount();
    tab.app.close();
    const back = openTab(api, api.providerSignedIn(ana));
    const again = await screen.findByRole("dialog", { name: "New token" });
    await waitFor(() => expect(back.app.location().search).toEqual({}));
    await user.type(within(again).getByLabelText("Name"), "Claude");
    await user.click(within(again).getByRole("button", { name: "Make token" }));
    expect(await screen.findByRole("dialog", { name: "Claude" })).toBeTruthy();
    expect(api.liveTokens(ana).map((token) => token.name)).toEqual(["Claude"]);
  });

  it("sends someone whose provider signs no one in any more through another of theirs", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const acme = { id: newId(), name: "Acme", shape: "redirect" as const };
    const okta = { id: newId(), name: "Okta", shape: "redirect" as const };
    api.providers.push({ ...okta, enabled: true });
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [okta],
      sessionProvider: acme,
    });
    api.signedIn = ana.id;
    api.signedInRecently = false;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    const alert = await within(dialog).findByRole("alert");
    expect(within(alert).queryByRole("button", { name: "Continue with Acme" })).toBeNull();
    await user.click(within(alert).getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(api.starts.map((start) => start.providerId)).toEqual([okta.id]);
  });

  it("offers to revoke none once the list is refused, though the next reading fails", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "Claude");
    api.signedIn = ana.id;
    const tab = openTab(api, "/account");
    await screen.findByText("Claude");
    const readAgain = () =>
      act(() => tab.app.queryClient().refetchQueries({ queryKey: apiKey(tokenRoutes.list) }));
    const route = /^\/api\/v1\/me\/tokens$/;
    const allowed = api.wire.failWhile("GET", route, () =>
      refuse(403, "forbidden", "Not for you."),
    );
    await readAgain();
    await screen.findByText("Novi could not load your tokens");
    allowed();
    const recover = api.wire.failWhile("GET", route, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await readAgain();
    await screen.findByText("Novi's server is restarting. Try again.");
    expect(screen.queryByText("Claude")).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
    recover();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Claude")).toBeTruthy();
  });

  it("asks for the name and password their provider checks, and keeps what is typed", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const acme = { id: newId(), name: "Acme", shape: "credentials" as const };
    api.providers.push({ ...acme, enabled: true });
    api.directory.set("ana", { password: "from the directory", personId: ana.id });
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [acme],
      sessionProvider: acme,
    });
    api.signedIn = ana.id;
    api.signedInRecently = false;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    await user.click(await within(dialog).findByRole("button", { name: "Continue with Acme" }));

    const asked = await screen.findByRole("dialog", { name: "Sign in with Acme" });
    await user.type(await within(asked).findByLabelText("User name"), "ana");
    await user.type(within(asked).getByLabelText("Password"), "wrong");
    await user.click(within(asked).getByRole("button", { name: "Sign in" }));
    expect((await within(asked).findByRole("alert")).textContent).toMatch(
      /does not take that name/,
    );
    await user.clear(within(asked).getByLabelText("Password"));
    await user.type(within(asked).getByLabelText("Password"), "from the directory");
    await user.click(within(asked).getByRole("button", { name: "Sign in" }));

    const again = await screen.findByRole("dialog", { name: "New token" });
    expect((within(again).getByLabelText("Name") as HTMLInputElement).value).toBe("Claude");
    expect(goAway).not.toHaveBeenCalled();
    await user.click(within(again).getByRole("button", { name: "Make token" }));
    expect(await screen.findByRole("dialog", { name: "Claude" })).toBeTruthy();
    expect(api.liveTokens(ana).map((token) => token.name)).toEqual(["Claude"]);
  });

  it("goes on in place with a provider that knows who the request is from", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const door = { id: newId(), name: "Front door", shape: "per-request" as const };
    api.providers.push({ ...door, enabled: true });
    api.carried = ana.id;
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [door],
      sessionProvider: door,
    });
    api.signedIn = ana.id;
    api.signedInRecently = false;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    await user.click(
      await within(dialog).findByRole("button", { name: "Continue with Front door" }),
    );
    await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    expect(await screen.findByRole("dialog", { name: "Claude" })).toBeTruthy();
  });

  it("says of a limit to a collection that it reaches those inside, where it is chosen and in the list", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const sales = api.addCollection("Sales", ROOT_COLLECTION_ID);
    api.grantEveryone(ROOT_COLLECTION_ID, "view");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const dialog = await newTokenDialog(user, "Claude");
    await user.click(within(dialog).getByRole("button", { name: "Advanced options" }));
    // No limit to a data source is said as the choice it is, not as nothing chosen.
    expect(within(dialog).getByRole("combobox", { name: "Data sources" }).textContent).toBe(
      "Every data source",
    );
    await user.click(
      within(dialog).getByRole("checkbox", { name: "Only one collection, and those inside it" }),
    );
    await user.click(within(dialog).getByRole("button", { name: /^Collection/ }));
    await pickCollection(user, ["Our analytics", "Sales"]);
    await user.type(within(dialog).getByLabelText("Your password"), ana.password);
    await user.click(within(dialog).getByRole("button", { name: "Make token" }));
    const made = await screen.findByRole("dialog", { name: "Claude" });
    expect(api.liveTokens(ana)[0]?.collections).toEqual([{ id: sales, name: "Sales" }]);
    expect(api.callsTo("POST", /^\/api\/v1\/me\/tokens$/).at(-1)?.body).toMatchObject({
      dataSourceIds: null,
      collectionIds: [sales],
    });
    await user.click(within(made).getByRole("button", { name: "Done" }));
    const row = (await screen.findByText("Claude")).closest("li");
    expect(row?.textContent).toContain("Only in Sales, and collections inside");
  });

  it("lists each token with when it was made and when it was last used", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "Claude");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const row = (await screen.findByText("Claude")).closest("li");
    expect(row?.textContent).toContain("Made Nov 20, 2026");
    expect(row?.textContent).toContain("Not used yet");
  });
});

describe("what a person does about a session someone took", () => {
  it("signing out everywhere offers, checked, to revoke their live tokens, and does what it said", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "Claude");
    api.addToken(ana, "Cursor");
    api.addToken(ana, "Old", { revoked: true });
    api.signedIn = ana.id;
    openTab(api, "/account");
    await screen.findByText("Cursor");

    await user.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    let dialog = await screen.findByRole("alertdialog");
    const choice = within(dialog).getByRole("checkbox", {
      name: "Revoke your 2 tokens for agents too",
    });
    expect((choice as HTMLInputElement).checked).toBe(true);
    // Unchecked, the tokens stay.
    await user.click(choice);
    await user.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));
    await waitFor(() => expect(api.signedIn).toBeNull());
    expect(api.liveTokens(ana)).toHaveLength(2);

    api.signedIn = ana.id;
    openTab(api, "/account");
    await screen.findByText("Cursor");
    await user.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));
    await waitFor(() => expect(api.signedIn).toBeNull());
    expect(api.liveTokens(ana)).toHaveLength(0);
  });

  it("does not offer to revoke tokens the person does not have", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "Old", { revoked: true });
    api.signedIn = ana.id;
    openTab(api, "/account");
    await screen.findByText("Old");
    await user.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Revoke your/ })).toBeNull();
  });

  it("changing the password revokes their tokens, unless they uncheck it", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "Claude");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const choice = await screen.findByRole("checkbox", {
      name: "Revoke your token for agents too",
    });
    expect((choice as HTMLInputElement).checked).toBe(true);

    await user.click(choice);
    await user.type(screen.getByLabelText("Current password"), ana.password);
    await user.type(screen.getByLabelText("New password"), "a longer password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("You were signed out everywhere else.")).toBeTruthy();
    expect(api.liveTokens(ana)).toHaveLength(1);

    // Checked again for the next change, which revokes it.
    const again = await screen.findByRole("checkbox", {
      name: "Revoke your token for agents too",
    });
    expect((again as HTMLInputElement).checked).toBe(true);
    await user.type(screen.getByLabelText("Current password"), "a longer password");
    await user.type(screen.getByLabelText("New password"), "another password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(
      await screen.findByText("You were signed out everywhere else, and your tokens were revoked."),
    ).toBeTruthy();
    expect(api.liveTokens(ana)).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: /Revoke your/ })).toBeNull());
  });
});

describe("a new password", () => {
  it("and the current one leave their fields as they are sent, and are typed again when refused", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signedIn = ana.id;
    const tab = openTab(api, "/account");
    const current = (await screen.findByLabelText("Current password")) as HTMLInputElement;
    const next = screen.getByLabelText("New password") as HTMLInputElement;
    const send = () => user.click(screen.getByRole("button", { name: "Change password" }));
    const typed = () => [current.value, next.value];

    const held = api.wire.hold("PUT", /\/me\/password$/);
    await user.type(current, "not the current one");
    await user.type(next, "a longer password");
    await send();
    await waitFor(() => expect(held.count()).toBe(1));
    expect(typed()).toEqual(["", ""]);
    held.end();
    expect(await screen.findByText("That is not your current password.")).toBeTruthy();
    expect(screen.queryByText("A password needs at least 8 characters.")).toBeNull();
    expect(typed()).toEqual(["", ""]);
    expect(remembered(tab)).not.toMatch(/not the current one|a longer password/);

    await user.type(current, ana.password);
    await user.type(next, "a longer password");
    await send();
    expect(await screen.findByText("Password changed")).toBeTruthy();
    expect(ana.password).toBe("a longer password");
    expect(typed()).toEqual(["", ""]);
  });

  it("among the most used is refused under its field, and nothing changes", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.signedIn = ana.id;
    openTab(api, "/account");
    await user.type(await screen.findByLabelText("Current password"), ana.password);
    await user.type(screen.getByLabelText("New password"), "baseball");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    const field = screen.getByLabelText("New password").closest(".ui-field");
    await waitFor(() =>
      expect(field?.textContent).toContain(
        "This password is one of the most used, so it is among the first anyone would try.",
      ),
    );
    expect(ana.password).toBe("correct horse");
  });
});

describe("drafts from agents", () => {
  it("are listed only when there is one, newest first, each opening its draft", async () => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const ben = api.addPerson("Ben");
    api.addDraft(ben, "Ben's own");
    api.signedIn = ana.id;
    const first = openTab(api, "/account");
    expect(await screen.findByRole("button", { name: "New token" })).toBeTruthy();
    await waitFor(() =>
      expect(api.wire.calls.some((call) => call.path === "/api/v1/drafts")).toBe(true),
    );
    // Nothing says there are none: not a list, not a word.
    expect(screen.queryByLabelText("Drafts from agents")).toBeNull();
    first.view.unmount();

    const older = api.addDraft(ana, "Orders by week");
    api.addDraft(ana, "Revenue", { id: newId(), name: "Revenue by month" });
    api.addDraft(ana, "Churn", { id: newId(), name: null });
    openTab(api, "/account");
    const list = await screen.findByRole("list", { name: "Drafts from agents" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => within(row).getByRole("link").textContent)).toEqual([
      "Churn",
      "Revenue",
      "Orders by week",
    ]);
    expect(rows[0]?.textContent).toContain("Replaces a question you no longer see");
    expect(rows[1]?.textContent).toContain("Replaces Revenue by month");
    expect(rows[2]?.textContent).toContain("New");
    expect(rows[2]?.textContent).toContain("Made Dec 1, 2026");
    expect(rows[2]?.textContent).toContain("Expires Dec 31, 2026");
    expect(within(list).getByRole("link", { name: "Orders by week" }).getAttribute("href")).toBe(
      `/drafts/${older.id}`,
    );
    expect(screen.queryByText("Ben's own")).toBeNull();
  });

  it("are discarded after one confirmation, and the list goes with the last", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const draft = api.addDraft(ana, "Orders by week");
    api.signedIn = ana.id;
    openTab(api, "/account");
    const list = await screen.findByRole("list", { name: "Drafts from agents" });
    await user.click(within(list).getByRole("button", { name: "Discard" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Discard “Orders by week”?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.wire.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);

    await user.click(within(list).getByRole("button", { name: "Discard" }));
    await user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Discard “Orders by week”?" }),
      ).getByRole("button", { name: "Discard" }),
    );
    await waitFor(() => expect(screen.queryByLabelText("Drafts from agents")).toBeNull());
    expect(
      api.wire.calls.filter((call) => call.method === "DELETE").map((call) => call.path),
    ).toEqual([`/api/v1/drafts/${draft.id}`]);
    expect(api.drafts).toEqual([]);
  });

  it("are read a part at a time", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    for (let index = 0; index < 52; index++) api.addDraft(ana, `Draft ${index}`);
    api.signedIn = ana.id;
    openTab(api, "/account");
    const list = await screen.findByRole("list", { name: "Drafts from agents" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(50);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(52));
    expect(within(list).getAllByRole("link").at(-1)?.textContent).toBe("Draft 0");
  });
});

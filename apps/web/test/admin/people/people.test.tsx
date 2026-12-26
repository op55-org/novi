import { ADMIN_GROUP_ID, EVERYONE_GROUP_ID, ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi, ME_ID, personalCollectionOf, tokenFor } from "./fake.ts";
import { whereHeld } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const rowOf = (name: string) => {
  const header = screen.getByRole("rowheader", { name: new RegExp(`^${name}`) });
  const row = header.closest("tr");
  if (!row) throw new Error(`No row for ${name}`);
  return row as HTMLElement;
};

describe("people", () => {
  it("invites someone into a group and shows their link once, to copy", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const analysts = api.group("Analysts");
    openApp("/admin/people", api);

    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    // Nothing typed: the name and the email are asked for, and nothing is sent.
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));
    expect(within(dialog).getByText("A name is needed.")).toBeTruthy();
    expect(api.callsTo("POST", /^\/api\/v1\/users$/)).toHaveLength(0);

    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Dario Ilić");
    await user.type(within(dialog).getByRole("textbox", { name: "Email" }), "dario@example.com");
    await user.click(within(dialog).getByRole("combobox", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Analysts" }));
    expect(within(dialog).getByRole("button", { name: "Remove from Analysts" })).toBeTruthy();
    const reads = api.hold("GET", /\/users$/);
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));

    const shown = await screen.findByRole("dialog", { name: "Invitation for Dario Ilić" });
    const link = within(shown).getByRole("textbox", {
      name: "Invitation link",
    }) as HTMLInputElement;
    expect(link.value).toMatch(/^http:\/\/novi\.test\/auth\/invitation#token=/);
    expect(link.readOnly).toBe(true);
    expect(within(shown).getByRole("button", { name: "Copy link" })).toBeTruthy();
    // It is theirs to copy at once, while the list behind it is read again.
    await waitFor(() => expect(reads.count()).toBeGreaterThan(0));
    expect(link.closest("[inert]")).toBeNull();
    reads.end();
    expect(api.callsTo("POST", /^\/api\/v1\/users$/).at(-1)?.body).toEqual({
      name: "Dario Ilić",
      email: "dario@example.com",
      groupIds: [analysts.id],
    });

    // Closed, the link is gone; the person is listed as invited.
    await user.click(within(shown).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("link", { name: "Dario Ilić" })).toBeTruthy();
    expect(within(rowOf("Dario Ilić")).getByText("Invited")).toBeTruthy();
    expect(screen.queryByDisplayValue(/invitation#token/)).toBeNull();
  });

  it("says what anyone invited may do in the shared collection, as the server says it, with the way to change it", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const everyone = (level: "edit" | "view" | "none") => {
      api.content.grants = [
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level },
      ];
    };
    const openInvite = async () => {
      await user.click(await screen.findByRole("button", { name: "Invite someone" }));
      return await screen.findByRole("dialog", { name: "Invite someone" });
    };
    const close = async (dialog: HTMLElement) => {
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };

    everyone("edit");
    openApp("/admin/people", api);
    let dialog = await openInvite();
    expect(
      await within(dialog).findByText(
        "They will be able to open and change what is in Our analytics.",
      ),
    ).toBeTruthy();
    const change = within(dialog).getByRole("link", {
      name: "Change what everyone may do in Our analytics",
    });
    expect(change.getAttribute("href")).toBe("/admin/permissions/collections");
    await close(dialog);

    // Changed since: the dialog asks again on opening, and says what is true now.
    everyone("view");
    dialog = await openInvite();
    expect(
      await within(dialog).findByText("They will be able to open what is in Our analytics."),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/open and change/)).toBeNull();
    await close(dialog);

    // Nothing there for everyone: no line at all.
    everyone("none");
    const asked = api.callsTo("GET", /^\/api\/v1\/invitations\/access$/).length;
    dialog = await openInvite();
    await waitFor(() =>
      expect(api.callsTo("GET", /^\/api\/v1\/invitations\/access$/).length).toBe(asked + 1),
    );
    // Its answer has had time to arrive, and says nothing.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(within(dialog).queryByText(/They will be able/)).toBeNull();
    expect(within(dialog).queryByRole("link", { name: /Change what everyone/ })).toBeNull();
  });

  it("says what someone invited into the chosen groups may do, asking again as they change, and never an answer for groups since changed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const analysts = api.group("Analysts");
    const readers = api.group("Readers");
    api.content.grants = [
      { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "none" },
      { groupId: analysts.id, collectionId: ROOT_COLLECTION_ID, level: "edit" },
      { groupId: readers.id, collectionId: ROOT_COLLECTION_ID, level: "view" },
    ];
    const OPEN = "They will be able to open what is in Our analytics.";
    const CHANGE = "They will be able to open and change what is in Our analytics.";
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    const choose = async (name: string) => {
      await user.click(within(dialog).getByRole("combobox", { name: "Add to a group" }));
      await user.click(await screen.findByRole("option", { name }));
    };

    // In Everyone alone they could open nothing there: nothing is said.
    await waitFor(() => expect(api.invitationAsks).toEqual([[]]));
    await settle();
    expect(within(dialog).queryByText(/They will be able/)).toBeNull();

    // A group that may open it: asked for it, and said once its answer comes.
    let held = api.hold("GET", /^\/api\/v1\/invitations\/access$/);
    await choose("Readers");
    await waitFor(() => expect(held.count()).toBe(1));
    expect(within(dialog).queryByText(/They will be able/)).toBeNull();
    // Another chosen before it came: the first question is stopped, and only the second answered.
    await choose("Analysts");
    await waitFor(() => expect(api.invitationAsks).toHaveLength(3));
    await waitFor(() => expect(held.count()).toBe(1));
    expect(api.invitationAsks.at(-1)).toEqual([analysts.id, readers.id].sort());
    held.end();
    expect(await within(dialog).findByText(CHANGE)).toBeTruthy();

    // An answer that arrives for groups since changed is not shown, even after it comes.
    held = api.hold("GET", /^\/api\/v1\/invitations\/access$/, { afterAbort: true });
    await user.click(within(dialog).getByRole("button", { name: "Remove from Analysts" }));
    await waitFor(() => expect(held.count()).toBe(1));
    // The line for both groups is gone while the answer for Readers alone is on its way.
    expect(within(dialog).queryByText(CHANGE)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Remove from Readers" }));
    await waitFor(() => expect(held.count()).toBe(2));
    // Readers' answer comes after it was left: Everyone alone says nothing, and nor does it.
    held.release(0);
    await settle();
    expect(within(dialog).queryByText(OPEN)).toBeNull();
    held.end();
    await settle();
    expect(within(dialog).queryByText(/They will be able/)).toBeNull();
    expect(api.invitationAsks.slice(-2)).toEqual([[readers.id], []]);
  });

  it("says an email already in use beside the email", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Ana Again");
    await user.type(within(dialog).getByRole("textbox", { name: "Email" }), "ana@example.com");
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));
    const email = within(dialog).getByRole("textbox", { name: "Email" });
    await waitFor(() => expect(email.getAttribute("aria-invalid")).toBe("true"));
    expect(
      within(dialog).getByText("Someone with the email ana@example.com already exists."),
    ).toBeTruthy();
  });

  it("changes a person's name, groups, attributes, and role, saved together", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    const finance = api.group("Finance");
    const lena = api.addPerson(
      { name: "Lena Kovač", email: "lena@example.com", attributes: { country: "Italy", level: 3 } },
      ["Support"],
    );
    openApp(`/admin/people/${lena.id}`, api);

    expect(await screen.findByRole("heading", { name: "Lena Kovač", level: 1 })).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Lena Kovač Rossi");
    await user.click(screen.getByRole("button", { name: "Remove from Support" }));
    await user.click(screen.getByRole("combobox", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Finance" }));
    // Another value makes a list; the untouched number keeps its type.
    await user.type(screen.getByRole("textbox", { name: "Value of country" }), "Austria");
    await user.click(screen.getByRole("button", { name: "Add an attribute" }));
    await user.type(screen.getByRole("textbox", { name: "Name of attribute 3" }), "accounts");
    await user.type(screen.getByRole("textbox", { name: "Value of accounts" }), "12{Enter}040");
    expect(
      within(screen.getByRole("list", { name: "Values of accounts" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["12"]);
    await user.click(screen.getByRole("switch", { name: "Administrator" }));
    await user.click(save);

    expect(await screen.findByText("Saved")).toBeTruthy();
    // One request, with the revision read: it is saved whole or not at all.
    expect(api.callsTo("PATCH", /^\/api\/v1\/users\//)).toHaveLength(1);
    expect(api.callsTo("PATCH", /^\/api\/v1\/users\//).at(-1)?.body).toEqual({
      revision: 1,
      name: "Lena Kovač Rossi",
      attributes: { accounts: [12, "040"], country: ["Italy", "Austria"], level: 3 },
      groupIds: [finance.id, ADMIN_GROUP_ID],
    });
    expect(api.callsTo("PUT", /\/members\//)).toHaveLength(0);
    expect(api.callsTo("DELETE", /\/members\//)).toHaveLength(0);
    expect(lena.revision).toBe(2);
    expect(support).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Lena Kovač Rossi", level: 1 })).toBeTruthy();
    expect(screen.getByText("Administrator", { selector: ".people-facts span" })).toBeTruthy();
  });

  it("keeps attribute values exactly as written, each value its own entry", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({
      name: "Mia Horvat",
      email: "mia@example.com",
      // As they came: a number, text that looks like one, a list of both, and a switch.
      attributes: { level: 3, code: "12", accounts: [1, "1"], vip: true },
    });
    openApp(`/admin/people/${mia.id}`, api);
    await screen.findByRole("heading", { name: "Mia Horvat", level: 1 });
    const add = async (name: string, ...values: string[]) => {
      await user.click(screen.getByRole("button", { name: "Add an attribute" }));
      const names = screen.getAllByRole("textbox", { name: /^Name of attribute \d+$/ });
      const last = names.at(-1);
      if (!last) throw new Error("No new attribute");
      await user.type(last, name);
      const field = screen.getByRole("textbox", { name: `Value of ${name}` });
      for (const [index, value] of values.entries()) {
        await user.click(field);
        await user.paste(value);
        if (index < values.length - 1) await user.keyboard("{Enter}");
      }
    };
    // A decimal past what a number holds, twenty decimal places, blanks, a comma, a number.
    await add("limit", "9007199254740990.5");
    await add("rate", "0.12345678901234567890");
    await add("region", " North ");
    await add("company", "ACME, Inc.");
    await add("seats", "42");
    await add("teams", " North ", "South");
    // Blanks alone are a value: as the only one, as an entry, and left in the field.
    await add("gap", "   ");
    await add("pads", "  ", "x", " ");
    expect(
      within(screen.getByRole("list", { name: "Values of teams" })).getByText("\u2423North\u2423"),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(mia.attributes).toEqual({
      level: 3,
      code: "12",
      accounts: [1, "1"],
      vip: true,
      limit: "9007199254740990.5",
      rate: "0.12345678901234567890",
      region: " North ",
      company: "ACME, Inc.",
      seats: 42,
      teams: [" North ", "South"],
      gap: "   ",
      pads: ["  ", "x", " "],
    });
  });

  it("sends an attribute's untouched values as they came when another of its values changes", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({
      name: "Mia Horvat",
      email: "mia@example.com",
      attributes: { accounts: [12, "12", "040"] },
    });
    openApp(`/admin/people/${mia.id}`, api);
    const list = await screen.findByRole("list", { name: "Values of accounts" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["12", "12", "040"]);
    await user.click(within(list).getByRole("button", { name: "Remove 040 from accounts" }));
    await user.type(screen.getByRole("textbox", { name: "Value of accounts" }), "7");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(mia.attributes).toEqual({ accounts: [12, "12", 7] });

    // Down to one entry, it is one value, not a list.
    const after = screen.getByRole("list", { name: "Values of accounts" });
    await user.click(within(after).getAllByRole("button", { name: "Remove 12 from accounts" })[0]!);
    await user.click(within(after).getByRole("button", { name: "Remove 7 from accounts" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mia.attributes).toEqual({ accounts: "12" }));
  });

  it("marks an attribute without a value, and saves nothing until it has one", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    openApp(`/admin/people/${mia.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Add an attribute" }));
    await user.type(screen.getByRole("textbox", { name: "Name of attribute 1" }), "region");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(screen.getByText("Give region a value.")).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/users\//)).toHaveLength(0);
  });

  it("shows a membership a sign-in provider gives as such, and offers no way to remove it", async () => {
    const api = new FakePeopleNovi();
    const marko = api.addPerson({ name: "Marko Petrović", email: "marko@example.com" });
    api.memberships.push({
      groupId: api.group("Finance").id,
      userId: marko.id,
      source: "provider",
    });
    openApp(`/admin/people/${marko.id}`, api);
    const groups = await screen.findByRole("list", { name: "Groups" });
    expect(within(groups).getByText("Finance")).toBeTruthy();
    expect(within(groups).getByText("From Okta")).toBeTruthy();
    expect(within(groups).queryByRole("button", { name: "Remove from Finance" })).toBeNull();
  });

  it("deactivates someone from their row, and reactivates them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    openApp("/admin/people", api);

    await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Deactivate Mia Horvat?" });
    // What stops until they are reactivated, and what reactivating does not bring back.
    expect(
      within(confirm).getByText(
        /public links and subscriptions stop until they are reactivated, and their tokens for agents and any unused invitation or password link end for good\.$/,
      ),
    ).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(within(rowOf("Mia Horvat")).getByText("Deactivated")).toBeTruthy());
    expect(api.callsTo("PATCH", new RegExp(mia.id)).at(-1)?.body).toEqual({
      revision: 1,
      active: false,
    });

    await user.click(screen.getByRole("button", { name: "Actions for Mia Horvat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reactivate" }));
    await waitFor(() => expect(within(rowOf("Mia Horvat")).getByText("Active")).toBeTruthy());
    expect(api.callsTo("PATCH", new RegExp(mia.id)).at(-1)?.body).toEqual({
      revision: 2,
      active: true,
    });
  });

  it("deactivates someone changed since the list was read only on the newer read", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Deactivate Mia Horvat?" });
    api.changePerson(mia, { email: "mia.horvat@example.com" });
    const reads = api.callsTo("GET", /^\/api\/v1\/users$/).length;
    await user.click(within(confirm).getByRole("button", { name: "Deactivate" }));
    expect(
      await within(confirm).findByText(
        "Someone changed Mia Horvat while you were editing. Reload them and make your changes again.",
      ),
    ).toBeTruthy();
    expect(mia.active).toBe(true);
    // The list is read again; the same confirmation now names the newer revision.
    await waitFor(() =>
      expect(api.callsTo("GET", /^\/api\/v1\/users$/).length).toBeGreaterThan(reads),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    await user.click(within(confirm).getByRole("button", { name: "Deactivate" }));
    await waitFor(() => expect(within(rowOf("Mia Horvat")).getByText("Deactivated")).toBeTruthy());
    expect(api.callsTo("PATCH", new RegExp(mia.id)).map((call) => call.body)).toEqual([
      { revision: 1, active: false },
      { revision: 2, active: false },
    ]);
  });

  it("leads from someone's page to what they made, also after they left, where the server lets it be opened", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    lena.active = false;
    openApp(`/admin/people/${lena.id}`, api);
    await user.click(await screen.findByRole("link", { name: "Personal collection" }));
    expect(
      await screen.findByRole("heading", { name: "Lena Kovač's personal collection", level: 1 }),
    ).toBeTruthy();
  });

  it("offers no way to a personal collection the server does not let this person open", async () => {
    const api = new FakePeopleNovi();
    api.opensPersonal = false;
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    openApp(`/admin/people/${lena.id}`, api);
    await screen.findByRole("heading", { name: "Lena Kovač", level: 1 });
    const asked = `/api/v1/collections/${personalCollectionOf(lena.id)}`;
    await waitFor(() => expect(api.calls.some((call) => call.path === asked)).toBe(true));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByRole("link", { name: "Personal collection" })).toBeNull();
  });

  it("never offers deactivating oneself or the last administrator", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const boris = api.addPerson({ name: "Boris Admin", email: "boris@example.com" }, [
      "Administrators",
    ]);
    openApp("/admin/people", api);

    // Oneself: no Deactivate, though another administrator remains.
    await user.click(await screen.findByRole("button", { name: "Actions for Ana Novak" }));
    expect(await screen.findByRole("menuitem", { name: "What can they do?" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Deactivate" })).toBeNull();
    await user.keyboard("{Escape}");

    // Boris can be, while Ana remains an administrator.
    await user.click(screen.getByRole("button", { name: "Actions for Boris Admin" }));
    expect(await screen.findByRole("menuitem", { name: "Deactivate" })).toBeTruthy();
    await user.keyboard("{Escape}");

    // Alone, the last administrator is not offered it, nor leaving Administrators.
    api.memberships = api.memberships.filter(
      (row) => !(row.userId === ME_ID && row.groupId === ADMIN_GROUP_ID),
    );
    openApp(`/admin/people/${boris.id}`, api);
    expect(await screen.findByRole("heading", { name: "Boris Admin", level: 1 })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Administrator" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Sign out everywhere" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Deactivate" })).toBeNull();
  });

  it("shows the server's refusal when deactivating the last administrator comes anyway", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.addPerson({ name: "Boris Admin", email: "boris@example.com" }, ["Administrators"]);
    // Ana left Administrators in another window after this list was read.
    api.interrupts.push({
      method: "PATCH",
      path: /^\/api\/v1\/users\//,
      answer: () => refuse(409, "conflict", "Boris Admin is the last active administrator."),
    });
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Boris Admin" }));
    await user.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Deactivate Boris Admin?" });
    await user.click(within(confirm).getByRole("button", { name: "Deactivate" }));
    expect(
      await within(confirm).findByText("Boris Admin is the last active administrator."),
    ).toBeTruthy();
  });

  it("makes a password reset link from a person's page, shown once", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    openApp(`/admin/people/${mia.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Reset password" }));
    const dialog = await screen.findByRole("dialog", { name: "Password reset for Mia Horvat" });
    const link = (await within(dialog).findByRole("textbox", {
      name: "Password reset link",
    })) as HTMLInputElement;
    expect(link.value).toContain("/auth/reset-password#token=");
    expect(api.callsTo("POST", /\/password-reset$/)).toHaveLength(1);
  });

  it("forgets an invitation link once its dialog is closed, keeping it nowhere", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const { container, queryClient } = openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite someone" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Dario Ilić");
    await user.type(within(dialog).getByRole("textbox", { name: "Email" }), "dario@example.com");
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));
    const link = (await screen.findByRole("textbox", {
      name: "Invitation link",
    })) as HTMLInputElement;
    const token = link.value.split("#token=")[1] ?? "";
    expect(token).toHaveLength(32);
    expect(whereHeld(container, queryClient, token)).toContain("the document");

    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("link", { name: "Dario Ilić" })).toBeTruthy();
    expect(whereHeld(container, queryClient, token)).toEqual([]);
  });

  it("forgets a password reset link once its dialog is closed, keeping it nowhere", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const { container, queryClient } = openApp(`/admin/people/${mia.id}`, api);
    await user.click(await screen.findByRole("button", { name: "Reset password" }));
    const link = (await screen.findByRole("textbox", {
      name: "Password reset link",
    })) as HTMLInputElement;
    const token = link.value.split("#token=")[1] ?? "";
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(whereHeld(container, queryClient, token)).toEqual([]);
  });

  it("makes a second person's reset link when the first one's dialog closed on its way", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    const posts = api.hold("POST", /\/password-reset$/);
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reset password" }));
    const first = await screen.findByRole("dialog", { name: "Password reset for Mia Horvat" });
    await waitFor(() => expect(posts.count()).toBe(1));
    await user.click(within(first).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Closing ended Mia's request.
    expect(posts.count()).toBe(0);

    await user.click(screen.getByRole("button", { name: "Actions for Lena Kovač" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reset password" }));
    const dialog = await screen.findByRole("dialog", { name: "Password reset for Lena Kovač" });
    await waitFor(() => expect(posts.count()).toBe(1));
    expect(api.callsTo("POST", /\/password-reset$/).map((call) => call.path)).toEqual([
      `/api/v1/users/${mia.id}/password-reset`,
      `/api/v1/users/${lena.id}/password-reset`,
    ]);
    act(() => posts.end());
    const link = (await within(dialog).findByRole("textbox", {
      name: "Password reset link",
    })) as HTMLInputElement;
    expect(link.value).toContain(tokenFor(lena.id, 2));
  });

  it("never shows a link that arrives for a closed dialog, in another person's dialog least of all", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    // Answers come even for requests the page ended: the page must throw them away.
    const posts = api.hold("POST", /\/password-reset$/, { afterAbort: true });
    const { container, queryClient } = openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reset password" }));
    const first = await screen.findByRole("dialog", { name: "Password reset for Mia Horvat" });
    await waitFor(() => expect(posts.count()).toBe(1));
    await user.click(within(first).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Actions for Lena Kovač" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reset password" }));
    const dialog = await screen.findByRole("dialog", { name: "Password reset for Lena Kovač" });
    await waitFor(() => expect(posts.count()).toBe(2));

    // Mia's answer arrives first, to a dialog that is now Lena's.
    act(() => posts.release(0));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const miasToken = tokenFor(mia.id, 1);
    expect(within(dialog).queryByRole("textbox", { name: "Password reset link" })).toBeNull();
    expect(whereHeld(container, queryClient, miasToken)).toEqual([]);

    act(() => posts.release(0));
    const link = (await within(dialog).findByRole("textbox", {
      name: "Password reset link",
    })) as HTMLInputElement;
    expect(link.value).toContain(tokenFor(lena.id, 2));
    expect(whereHeld(container, queryClient, miasToken)).toEqual([]);
  });

  it("lists thousands a part at a time, and searches them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    for (let index = 1; index <= 1200; index++) {
      const number = String(index).padStart(4, "0");
      api.addPerson({ name: `Person ${number}`, email: `person${number}@example.com` });
    }
    openApp("/admin/people", api);
    expect(await screen.findByText("1,201 people")).toBeTruthy();
    const table = screen.getByRole("table", { name: "People" });
    expect(within(table).getAllByRole("rowheader")).toHaveLength(50);
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(within(table).getAllByRole("rowheader")).toHaveLength(100));

    await user.type(screen.getByRole("searchbox", { name: "Search people" }), "person0777");
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "People" })).getAllByRole("rowheader"),
      ).toHaveLength(1),
    );
    expect(screen.getByText("1 match")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

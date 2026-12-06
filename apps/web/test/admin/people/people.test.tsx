import { ADMIN_GROUP_ID } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi, ME_ID } from "./fake.ts";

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
    await user.click(within(dialog).getByRole("button", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Analysts" }));
    expect(within(dialog).getByRole("button", { name: "Remove from Analysts" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));

    const shown = await screen.findByRole("dialog", { name: "Invitation for Dario Ilić" });
    const link = within(shown).getByRole("textbox", {
      name: "Invitation link",
    }) as HTMLInputElement;
    expect(link.value).toMatch(/^http:\/\/novi\.test\/auth\/invitation#token=/);
    expect(link.readOnly).toBe(true);
    expect(within(shown).getByRole("button", { name: "Copy link" })).toBeTruthy();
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
    await user.click(screen.getByRole("button", { name: "Add to a group" }));
    await user.click(await screen.findByRole("option", { name: "Finance" }));
    // Several values, with commas; the untouched number keeps its type.
    const country = screen.getByRole("textbox", { name: "Value of country" });
    await user.clear(country);
    await user.type(country, "Italy, Austria");
    await user.click(screen.getByRole("button", { name: "Add an attribute" }));
    await user.type(screen.getByRole("textbox", { name: "Name of attribute 3" }), "accounts");
    await user.type(screen.getByRole("textbox", { name: "Value of accounts" }), "12, 040");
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
    await waitFor(() => expect(within(table).getAllByRole("rowheader")).toHaveLength(1));
    expect(screen.getByText("1 match")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

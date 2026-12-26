import { EVERYONE_GROUP_ID, ROOT_COLLECTION_ID } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("groups", () => {
  it("shows the built-in groups as what they are, with no way to remove them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }, ["Support"]);
    openApp("/admin/groups", api);

    const table = await screen.findByRole("table", { name: "Groups" });
    const names = within(table)
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent);
    expect(names).toEqual(["EveryoneBuilt in", "AdministratorsBuilt in", "Support"]);
    // Everyone holds every active person.
    const everyone = within(table)
      .getByRole("rowheader", { name: /^Everyone/ })
      .closest("tr");
    expect(everyone?.textContent).toContain("2");
    expect(within(table).queryByRole("button", { name: "Actions for Everyone" })).toBeNull();
    await user.click(within(table).getByRole("button", { name: "Actions for Support" }));
    expect(await screen.findByRole("menuitem", { name: "Remove group" })).toBeTruthy();
  });

  it("makes a group, adds people to it, and removes one", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com" });
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    api.addPerson({ name: "Old Account", email: "old@example.com", active: false });
    openApp("/admin/groups", api);

    await user.click(await screen.findByRole("button", { name: "New group" }));
    const dialog = await screen.findByRole("dialog", { name: "New group" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Analysts");
    await user.click(within(dialog).getByRole("button", { name: "Make group" }));
    await user.click(await screen.findByRole("link", { name: "Analysts" }));

    expect(await screen.findByRole("heading", { name: "Analysts", level: 1 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "No one is in Analysts yet" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add people" }));
    const add = await screen.findByRole("dialog", { name: "Add people to Analysts" });
    // Deactivated people are not offered.
    expect(within(add).queryByText("Old Account")).toBeNull();
    await user.click(await within(add).findByRole("checkbox", { name: /Mia Horvat/ }));
    await user.click(within(add).getByRole("checkbox", { name: /Lena Kovač/ }));
    await user.click(within(add).getByRole("button", { name: "Add 2 people" }));

    const members = await screen.findByRole("table", { name: "Members of Analysts" });
    await waitFor(() => expect(within(members).getAllByRole("rowheader")).toHaveLength(2));
    const group = api.group("Analysts");
    expect(api.callsTo("PUT", /\/members\//).map((call) => call.path)).toEqual([
      `/api/v1/groups/${group.id}/members/${mia.id}`,
      `/api/v1/groups/${group.id}/members/${lena.id}`,
    ]);

    await user.click(
      within(members).getByRole("button", { name: "Remove Mia Horvat from Analysts" }),
    );
    await waitFor(() => expect(within(members).getAllByRole("rowheader")).toHaveLength(1));
    expect(api.callsTo("DELETE", /\/members\//).at(-1)?.path).toBe(
      `/api/v1/groups/${group.id}/members/${mia.id}`,
    );
    expect(screen.getByText("1 person")).toBeTruthy();
  });

  it("renames a group from the read it was opened on, refusing one someone changed meanwhile", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    openApp(`/admin/groups/${support.id}`, api);
    await screen.findByRole("heading", { name: "Support", level: 1 });

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    let dialog = await screen.findByRole("dialog", { name: "Rename “Support”" });
    const field = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(field);
    await user.type(field, "Help desk");
    // Someone else renames it meanwhile; the draft keeps the read it was opened on.
    support.name = "Service";
    support.revision++;
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(
        "Someone changed Service while you were editing. Reload it and make your changes again.",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveProperty(
      "value",
      "Help desk",
    );
    expect(api.callsTo("PATCH", /\/groups\//).map((call) => call.body)).toEqual([
      { revision: 1, name: "Help desk" },
    ]);

    // Opened again, it starts from the newer read, and the rename is made.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await screen.findByRole("heading", { name: "Service", level: 1 });
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    dialog = await screen.findByRole("dialog", { name: "Rename “Service”" });
    await user.clear(within(dialog).getByRole("textbox", { name: "Name" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Help desk");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("heading", { name: "Help desk", level: 1 })).toBeTruthy();
    expect(api.callsTo("PATCH", /\/groups\//).at(-1)?.body).toEqual({
      revision: 2,
      name: "Help desk",
    });
  });

  it("says what a group is for: given when it is made, changed later, and taken away", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    openApp("/admin/groups", api);
    await user.click(await screen.findByRole("button", { name: "New group" }));
    let dialog = await screen.findByRole("dialog", { name: "New group" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Analysts");
    await user.type(
      within(dialog).getByRole("textbox", { name: /^Description/ }),
      "Whoever answers for <b>the numbers</b>",
    );
    await user.click(within(dialog).getByRole("button", { name: "Make group" }));
    const table = await screen.findByRole("table", { name: "Groups" });
    const row = await within(table).findByRole("rowheader", { name: /^Analysts/ });
    // A person's words are text, whatever they hold.
    expect(within(row).getByText("Whoever answers for <b>the numbers</b>")).toBeTruthy();

    await user.click(within(row).getByRole("link", { name: "Analysts" }));
    await screen.findByRole("heading", { name: "Analysts", level: 1 });
    expect(screen.getByText("Whoever answers for <b>the numbers</b>")).toBeTruthy();
    const change = async (words: string) => {
      await user.click(screen.getByRole("button", { name: "More" }));
      await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
      dialog = await screen.findByRole("dialog", { name: "Rename “Analysts”" });
      const field = within(dialog).getByRole("textbox", { name: /^Description/ });
      await user.clear(field);
      if (words) await user.type(field, words);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await change("The finance team");
    expect(await screen.findByText("The finance team")).toBeTruthy();
    await change("");
    await waitFor(() => expect(screen.queryByText("The finance team")).toBeNull());
    // Only what was changed is sent, with the revision it was changed from.
    expect(api.callsTo("PATCH", /\/groups\//).map((call) => call.body)).toEqual([
      { revision: 1, description: "The finance team" },
      { revision: 2, description: null },
    ]);
  });

  it("refuses a description someone else changed meanwhile, keeping what was typed", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    openApp(`/admin/groups/${support.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename “Support”" });
    const field = within(dialog).getByRole("textbox", { name: /^Description/ });
    await user.type(field, "Mine");
    support.description = "Theirs";
    support.revision++;
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(
        "Someone changed Support while you were editing. Reload it and make your changes again.",
      ),
    ).toBeTruthy();
    // The name was not at fault, and nothing was written over.
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    expect(name.getAttribute("aria-invalid")).not.toBe("true");
    expect(field).toHaveProperty("value", "Mine");
    expect(support.description).toBe("Theirs");
  });

  it("says a name another group has beside the name", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.group("Support");
    openApp("/admin/groups", api);
    await user.click(await screen.findByRole("button", { name: "New group" }));
    const dialog = await screen.findByRole("dialog", { name: "New group" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "support");
    await user.click(within(dialog).getByRole("button", { name: "Make group" }));
    expect(await within(dialog).findByText('A group named "support" already exists.')).toBeTruthy();
  });

  it("shows a member a sign-in provider gives, not removable, and keeps the last administrator", async () => {
    const api = new FakePeopleNovi();
    const finance = api.group("Finance");
    const marko = api.addPerson({ name: "Marko Petrović", email: "marko@example.com" });
    api.memberships.push({ groupId: finance.id, userId: marko.id, source: "provider" });
    api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }, ["Finance"]);
    openApp(`/admin/groups/${finance.id}`, api);
    const members = await screen.findByRole("table", { name: "Members of Finance" });
    const markoRow = within(members).getByRole("rowheader", { name: /Marko/ }).closest("tr");
    expect(markoRow?.textContent).toContain("From Okta");
    expect(within(members).queryByRole("button", { name: /Remove Marko/ })).toBeNull();
    expect(
      within(members).getByRole("button", { name: "Remove Mia Horvat from Finance" }),
    ).toBeTruthy();

    openApp("/admin/groups/00000000-0000-7000-8000-000000000002", api);
    const admins = await screen.findByRole("table", { name: "Members of Administrators" });
    expect(within(admins).getByRole("rowheader", { name: /Ana Novak/ })).toBeTruthy();
    expect(within(admins).queryByRole("button", { name: /Remove Ana Novak/ })).toBeNull();
  });

  it("says, before removing a group, what its people lose", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }, ["Support"]);
    api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    api.addSource(
      "Warehouse",
      [["orders", "id:integer"]],
      [
        {
          groupId: support.id,
          datasourceId: "",
          scope: { kind: "source" },
          level: "view",
        },
      ],
    );
    api.content.grants = [
      { groupId: support.id, collectionId: ROOT_COLLECTION_ID, level: "view" },
      { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
    ];
    openApp(`/admin/groups/${support.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove group" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Remove “Support”?" });
    expect(
      await within(confirm).findByText(
        "Its 2 people lose the access it gives to 1 collection and 1 data source. This cannot be undone.",
      ),
    ).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Remove group" }));
    expect(await screen.findByRole("heading", { name: "Groups", level: 1 })).toBeTruthy();
    expect(api.callsTo("DELETE", new RegExp(`/api/v1/groups/${support.id}$`))).toHaveLength(1);
    expect(screen.queryByRole("link", { name: "Support" })).toBeNull();
  });

  it("offers no member list for Everyone, which holds everyone", async () => {
    openApp(`/admin/groups/${EVERYONE_GROUP_ID}`, new FakePeopleNovi());
    expect(
      await screen.findByRole("heading", { name: "Every active person is in Everyone" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add people" })).toBeNull();
  });

  it("removes only what an administrator added when a provider gives the same group", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const finance = api.group("Finance");
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Finance"]);
    api.memberships.push({ groupId: finance.id, userId: lena.id, source: "provider" });
    openApp(`/admin/groups/${finance.id}`, api);
    const members = await screen.findByRole("table", { name: "Members of Finance" });
    const row = () => within(members).getByRole("rowheader", { name: /Lena/ }).closest("tr");
    expect(row()?.textContent).toContain("Added, and from Okta");
    await user.click(
      within(members).getByRole("button", { name: "Remove Lena Kovač from Finance" }),
    );
    await waitFor(() => expect(row()?.textContent).toContain("From Okta"));
    expect(row()?.textContent).not.toContain("Added");
    expect(within(members).queryByRole("button", { name: /Remove Lena/ })).toBeNull();
  });
});

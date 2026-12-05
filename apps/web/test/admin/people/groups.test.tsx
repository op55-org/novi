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
    expect(markoRow?.textContent).toContain("From sign-in");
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

  it("counts a group's people from its members, whatever the list of groups says", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const support = api.group("Support");
    api.addPerson({ name: "Mia Horvat", email: "mia@example.com" }, ["Support"]);
    api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    api.interrupts.push({
      method: "GET",
      path: /^\/api\/v1\/groups$/,
      answer: () => ({
        status: 200,
        body: {
          groups: [
            {
              id: support.id,
              name: "Support",
              description: null,
              kind: "custom",
              memberCount: 0,
              canEdit: true,
              canDelete: true,
              canManageMembers: true,
            },
          ],
        },
      }),
    });
    openApp(`/admin/groups/${support.id}`, api);
    expect(await screen.findByText("2 people")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove group" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Remove “Support”?" });
    expect(await within(confirm).findByText(/^Its 2 people/)).toBeTruthy();
  });
});

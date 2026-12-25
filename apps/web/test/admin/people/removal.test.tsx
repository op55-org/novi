import { ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickCollection } from "../../pick.ts";
import { openApp } from "../harness.tsx";
import { FakePeopleNovi, type Theirs } from "./fake.ts";

/**
 * Removing a deactivated person for good: what ends with them is said
 * before it happens, the administrator decides what becomes of their own
 * items, only what was confirmed is done, and nothing is done by a key, a
 * second press, or an answer that comes late.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const REMOVE = /\/remove$/;
const none = { count: 0, named: [] };

function office(theirs: Theirs = {}) {
  const api = new FakePeopleNovi();
  const mia = api.addPerson({ name: "Mia Horvat", email: "mia@example.com", active: false });
  api.theirs.set(mia.id, theirs);
  return { api, mia };
}

async function askInList(user: User) {
  await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove for good" }));
  return screen.findByRole("alertdialog", { name: "Remove Mia Horvat for good?" });
}

const confirmIn = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: "Remove for good" }) as HTMLButtonElement;
const ready = (dialog: HTMLElement) =>
  waitFor(() => expect(confirmIn(dialog).disabled).toBe(false));
const lines = (dialog: HTMLElement, label: string) =>
  within(within(dialog).getByRole("list", { name: label }))
    .getAllByRole("listitem")
    .map((each) => each.textContent);

describe("removing a person for good", () => {
  it("is offered only for someone deactivated", async () => {
    const user = userEvent.setup();
    const { api } = office();
    api.addPerson({ name: "Bo Active", email: "bo@example.com" });
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Bo Active" }));
    await screen.findByRole("menuitem", { name: "Deactivate" });
    expect(screen.queryByRole("menuitem", { name: "Remove for good" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Actions for Mia Horvat" }));
    expect(await screen.findByRole("menuitem", { name: "Remove for good" })).toBeTruthy();
  });

  it("asks nothing about items where they have none, and removes them", async () => {
    const user = userEvent.setup();
    const { api, mia } = office({ tokens: 1 });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await ready(dialog);
    expect(within(dialog).queryByRole("radio")).toBeNull();
    // What ends with their collection is said, though there is nothing in it.
    expect(lines(dialog, "Ends with them")).toEqual([
      "1 token of someone else, limited to their own items",
    ]);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(confirmIn(dialog));
    expect(await screen.findByText("Removed Mia Horvat for good")).toBeTruthy();
    expect(api.callsTo("POST", REMOVE).map((call) => call.body)).toEqual([
      { revision: 1, seal: "seal-1", items: { do: "delete" } },
    ]);
    expect(api.people.has(mia.id)).toBe(false);
    await waitFor(() => expect(screen.queryByRole("rowheader", { name: /Mia/ })).toBeNull());
  });

  it("takes their row away with the dialog, and the keyboard carries on from the page", async () => {
    const user = userEvent.setup();
    const { api } = office();
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await ready(dialog);
    // The list is slow: the row goes all the same.
    const lists = api.hold("GET", /\/users$/);
    await user.tab();
    expect(document.activeElement).toBe(confirmIn(dialog));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByRole("rowheader", { name: /Mia/ })).toBeNull();
    await waitFor(() => expect(document.activeElement?.id).toBe("main"));
    lists.end();
    await settle();
    expect(document.activeElement?.id).toBe("main");
  });

  it("says what ends with them, and moves their items where the administrator chooses", async () => {
    const user = userEvent.setup();
    const { api } = office({
      items: { inside: { collections: 1, dashboards: 2, questions: 0 }, versions: 5 },
      subscriptions: { count: 2, named: [{ id: ROOT_COLLECTION_ID, name: "Weekly sales" }] },
      publicLinks: { count: 1, named: [{ id: ROOT_COLLECTION_ID, name: "Website" }] },
      tokens: 2,
    });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    const items = await within(dialog).findByRole("group", {
      name: "Their own items: 1 collection and 2 dashboards",
    });
    expect(lines(dialog, "Ends with them")).toEqual([
      "2 subscriptions they made: Weekly sales and 1 more",
      "1 public link published as them: Website",
      "2 tokens of other people, limited to their own items",
    ]);
    // Where they go is the administrator's to say: until then there is nothing to confirm.
    expect(
      (within(items).getByRole("radio", { name: "Move them to a collection" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(confirmIn(dialog).disabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: /^Move to/ }));
    await pickCollection(user, ["Our analytics"]);
    await ready(dialog);
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Horvat for good");
    expect(api.callsTo("POST", REMOVE).at(-1)?.body?.items).toEqual({
      do: "move",
      collectionId: ROOT_COLLECTION_ID,
    });
  });

  it("deletes their items with them when that is chosen, saying what goes", async () => {
    const user = userEvent.setup();
    const { api } = office({
      items: {
        inside: { collections: 0, dashboards: 0, questions: 3 },
        dashboards: { count: 1, named: [{ id: ROOT_COLLECTION_ID, name: "Overview" }] },
        cards: 2,
        subscriptions: { count: 1, named: [] },
        tokens: 2,
        versions: 6,
        results: 1,
      },
      tokens: 1,
    });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await user.click(await within(dialog).findByRole("radio", { name: "Delete them for good" }));
    // What ends whatever is chosen, apart from what ends with their items.
    expect(lines(dialog, "Ends with them")).toEqual([
      "1 token of someone else, limited to their own items",
    ]);
    expect(lines(dialog, "Deleted with them")).toEqual([
      "3 questions in it",
      "2 cards on 1 other dashboard: Overview",
      "1 subscription",
      "2 tokens for agents, limited to it",
      "6 versions in its history",
      "1 kept result",
    ]);
    await ready(dialog);
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Horvat for good");
    expect(api.callsTo("POST", REMOVE).at(-1)?.body?.items).toEqual({ do: "delete" });
  });

  it("names what still needs their items: they can be moved, not deleted", async () => {
    const user = userEvent.setup();
    const { api } = office({
      items: {
        inside: { collections: 0, dashboards: 0, questions: 1 },
        heldBy: {
          questions: { count: 1, named: [{ id: ROOT_COLLECTION_ID, name: "By region" }] },
          publicLinks: none,
        },
      },
    });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await user.click(await within(dialog).findByRole("radio", { name: "Delete them for good" }));
    expect(
      within(dialog).getByText(
        "1 question is built on what is in it. Change or delete it first: By region",
      ),
    ).toBeTruthy();
    expect(confirmIn(dialog).disabled).toBe(true);
    await user.click(within(dialog).getByRole("radio", { name: "Move them to a collection" }));
    expect(within(dialog).queryByText("It cannot be deleted yet")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: /^Move to/ }));
    await pickCollection(user, ["Our analytics"]);
    await ready(dialog);
  });
});

describe("what was confirmed is what is done", () => {
  it("removes nobody when more would end than was shown, and shows it before asking again", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await ready(dialog);
    api.theirs.set(mia.id, { publicLinks: { count: 1, named: [] } });
    await user.click(confirmIn(dialog));
    expect(
      await within(dialog).findByText(
        "Mia Horvat or what is theirs changed since you looked, so nobody was removed. Look at it again.",
      ),
    ).toBeTruthy();
    expect(api.people.has(mia.id)).toBe(true);
    await ready(dialog);
    expect(lines(dialog, "Ends with them")).toEqual(["1 public link published as them"]);
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Horvat for good");
  });

  it("removes nobody when one of their items was renamed since, though as many would go", async () => {
    const user = userEvent.setup();
    const items = { inside: { collections: 0, dashboards: 0, questions: 1 } };
    const { api, mia } = office({ items });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await user.click(await within(dialog).findByRole("radio", { name: "Delete them for good" }));
    await ready(dialog);
    api.theirs.set(mia.id, { items, changes: 1 });
    await user.click(confirmIn(dialog));
    await within(dialog).findByText(/changed since you looked, so nobody was removed/);
    expect(api.people.has(mia.id)).toBe(true);
    await ready(dialog);
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Horvat for good");
    expect(api.callsTo("POST", REMOVE).map((call) => call.body?.seal)).toEqual([
      "seal-1",
      "seal-2",
    ]);
  });

  it("reads them and what is theirs again together when the two are of two revisions", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    openApp("/admin/people", api);
    await user.click(await screen.findByRole("button", { name: "Actions for Mia Horvat" }));
    // Renamed by another administrator after the list was read.
    api.changePerson(mia, { name: "Mia Kovač" });
    await user.click(await screen.findByRole("menuitem", { name: "Remove for good" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Mia Kovač for good?" });
    await ready(dialog);
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Kovač for good");
    expect(api.callsTo("POST", REMOVE).map((call) => call.body?.revision)).toEqual([2]);
  });

  it("removes nobody who was reactivated since", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await ready(dialog);
    api.changePerson(mia, { active: true });
    await user.click(confirmIn(dialog));
    expect(
      (
        await within(dialog).findAllByText(
          "Mia Horvat can still sign in. Deactivate them before removing them for good.",
        )
      ).length,
    ).toBeGreaterThan(0);
    await waitFor(() => expect(confirmIn(dialog).disabled).toBe(true));
    expect(api.people.has(mia.id)).toBe(true);
  });

  it("closes on Escape without removing, and sends once however often it is pressed", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    openApp("/admin/people", api);
    let dialog = await askInList(user);
    await ready(dialog);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.callsTo("POST", REMOVE)).toEqual([]);
    expect(api.people.has(mia.id)).toBe(true);

    dialog = await askInList(user);
    await ready(dialog);
    const removed = api.hold("POST", REMOVE);
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(removed.count()).toBe(1));
    await user.click(confirmIn(dialog));
    await user.keyboard("{Escape}");
    await settle();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(api.callsTo("POST", REMOVE)).toHaveLength(1);
    removed.end();
    await screen.findByText("Removed Mia Horvat for good");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("shows the choice it sent, and takes no other, while they are being removed", async () => {
    const user = userEvent.setup();
    const { api } = office({
      items: { inside: { collections: 0, dashboards: 0, questions: 1 } },
    });
    openApp("/admin/people", api);
    const dialog = await askInList(user);
    await user.click(await within(dialog).findByRole("radio", { name: "Delete them for good" }));
    await ready(dialog);
    const removed = api.hold("POST", REMOVE);
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(removed.count()).toBe(1));
    const choices = within(dialog).getAllByRole("radio") as HTMLInputElement[];
    expect(choices.map((each) => [each.checked, each.closest("[inert]") !== null])).toEqual([
      [false, true],
      [true, true],
    ]);
    removed.end();
    await screen.findByText("Removed Mia Horvat for good");
    expect(api.callsTo("POST", REMOVE).at(-1)?.body?.items).toEqual({ do: "delete" });
  });

  it("leaves their page for the list, and never asks for them again", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    const app = openApp(`/admin/people/${mia.id}`, api);
    await screen.findByRole("heading", { name: "Mia Horvat", level: 1 });
    // An edit not saved is about someone who will be gone: it asks nothing.
    await user.type(screen.getByRole("textbox", { name: "Name" }), "a");
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove for good" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Mia Horvat for good?" });
    await ready(dialog);
    const reads = () => api.callsTo("GET", new RegExp(`/users/${mia.id}$`)).length;
    const before = reads();
    await user.click(confirmIn(dialog));
    await screen.findByText("Removed Mia Horvat for good");
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/people"));
    await settle();
    expect(screen.queryByText("Leave without saving?")).toBeNull();
    expect(screen.queryByText("This person does not exist")).toBeNull();
    expect(reads()).toBe(before);
  });

  it("takes nobody anywhere when the answer comes after they left", async () => {
    const user = userEvent.setup();
    const { api, mia } = office();
    const app = openApp(`/admin/people/${mia.id}`, api);
    await screen.findByRole("heading", { name: "Mia Horvat", level: 1 });
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove for good" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Mia Horvat for good?" });
    await ready(dialog);
    const removed = api.hold("POST", REMOVE);
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(removed.count()).toBe(1));
    act(() => {
      void app.router.navigate({ to: "/admin/settings" });
    });
    await screen.findByRole("heading", { name: "Settings", level: 1 });
    removed.end();
    expect(await screen.findByText("Removed Mia Horvat for good")).toBeTruthy();
    await settle();
    expect(app.router.state.location.pathname).toBe("/admin/settings");
  });
});

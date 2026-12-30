import { ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { refuse } from "../wire.ts";
import { FakeBrowserNovi } from "./fake.ts";
import { openTab, type Tab, type User } from "./harness.tsx";

/**
 * Deleting for good from the trash, through the real router over a fake
 * server that refuses what the server refuses: the confirmation says what
 * goes, only what it said is deleted, and nothing is deleted by a key, a
 * second press, or an answer that comes late.
 */

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

/** An office with a question and a dashboard in the trash, each at revision 2. */
function office() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  const sales = api.addCollection("Sales", ROOT_COLLECTION_ID);
  api.grant(ana.id, ROOT_COLLECTION_ID, "edit");
  api.signedIn = ana.id;
  const trashed = (type: "question" | "dashboard", name: string) => {
    const id = api.addThing(type, name, sales);
    const thing = api.things.get(id);
    if (!thing) throw new Error("Not made.");
    thing.archived = true;
    thing.revision = 2;
    return id;
  };
  return {
    api,
    ana,
    sales,
    weekly: trashed("question", "Weekly totals"),
    board: trashed("dashboard", "Board"),
  };
}

async function ask(user: User, tab: Tab, name: string) {
  await user.click(await tab.page().findByRole("button", { name: `Delete ${name} for good` }));
  return screen.findByRole("alertdialog", { name: `Delete “${name}” for good?` });
}

const confirmIn = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: "Delete for good" }) as HTMLButtonElement;
const ready = (dialog: HTMLElement) =>
  waitFor(() => expect(confirmIn(dialog).disabled).toBe(false));
const lines = (dialog: HTMLElement) =>
  within(within(dialog).getByRole("list", { name: "Deleted with it" }))
    .getAllByRole("listitem")
    .map((each) => each.textContent);
const DELETE = /\/delete$/;

describe("deleting for good", () => {
  it("says what goes, counted and named where it may be, and deletes what was confirmed", async () => {
    const user = userEvent.setup();
    const { api, weekly, board } = office();
    api.dependents.set(weekly, {
      dashboards: {
        count: 3,
        named: [
          { id: board, name: "Overview" },
          { id: weekly, name: "Pipeline" },
        ],
      },
      cards: 4,
      // Two of Ana's and one of someone Ana may not be told of.
      subscriptions: {
        count: 3,
        named: [
          { id: weekly, name: "Ana" },
          { id: board, name: "Ana" },
        ],
      },
      publicLinks: { count: 1, named: [] },
      drafts: { count: 1, named: [{ id: board, name: "Totals by week" }] },
      versions: 4,
      results: 2,
    });
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    expect(within(dialog).getByText("This cannot be undone.")).toBeTruthy();
    expect(lines(dialog)).toEqual([
      "4 cards on 3 dashboards: Overview, Pipeline, and 1 more",
      "3 subscriptions: Ana and 1 more",
      "1 public link",
      "1 draft from an agent: Totals by week",
      "4 versions in its history",
      "2 kept results",
    ]);
    // Enter alone never deletes: Cancel has the focus.
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));

    await user.click(confirmIn(dialog));
    expect(await screen.findByText("Deleted “Weekly totals” for good")).toBeTruthy();
    expect(api.callsTo("POST", DELETE).map(({ path, body }) => ({ path, body }))).toEqual([
      { path: `/api/v1/questions/${weekly}/delete`, body: { revision: 2, seal: "seal-1" } },
    ]);
    expect(api.things.has(weekly)).toBe(false);
    expect(api.things.has(board)).toBe(true);
    await waitFor(() => expect(tab.page().queryByText("Weekly totals")).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("counts everything a collection holds, and takes it all", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const team = api.addCollection("Team", sales);
    const inner = api.addCollection("Inner", team);
    api.addThing("question", "One", team);
    api.addThing("question", "Two", inner);
    api.addThing("dashboard", "Deep", inner);
    const folder = api.collections.get(team);
    if (!folder) throw new Error("Not made.");
    folder.archived = true;
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Team");
    await ready(dialog);
    expect(lines(dialog)[0]).toBe("1 collection, 1 dashboard, and 2 questions in it");
    await user.click(confirmIn(dialog));
    await screen.findByText("Deleted “Team” for good");
    expect([...api.collections.values()].map((each) => each.name)).not.toContain("Inner");
    expect([...api.things.values()].map((each) => each.name).sort()).toEqual([
      "Board",
      "Weekly totals",
    ]);
  });

  it("lists each thing with the day it was put there, whatever changed it since", async () => {
    const { api, weekly, board } = office();
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    for (const [id, days] of [
      [weekly, 3],
      [board, 0],
    ] as const) {
      const thing = api.things.get(id);
      if (!thing) throw new Error("Not made.");
      thing.archivedAt = daysAgo(days);
      thing.updatedAt = daysAgo(0);
    }
    const tab = openTab(api, "/trash");
    const row = await tab.page().findByRole("row", { name: /Weekly totals/ });
    // In its column, and under the name where a phone has no room for one: never both in sight.
    expect(within(row).getAllByText(/3 days ago/)).toHaveLength(2);
    expect(within(row).queryByText(/\bnow$/)).toBeNull();
    const other = tab.page().getByRole("row", { name: /Board/ });
    expect(within(other).getAllByText(/\bnow$/)).toHaveLength(2);
  });

  it("is offered where the server says it may be, whatever may be restored", async () => {
    const { api, weekly, board } = office();
    const none = { rename: false, edit: false, move: false, trash: false };
    api.answeredActions.set(weekly, { ...none, restore: true, delete: false });
    api.answeredActions.set(board, { ...none, restore: false, delete: true });
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("button", { name: "Delete Board for good" });
    expect(tab.page().getByRole("button", { name: "Restore Weekly totals" })).toBeTruthy();
    expect(tab.page().queryByRole("button", { name: "Delete Weekly totals for good" })).toBeNull();
    expect(tab.page().queryByRole("button", { name: "Restore Board" })).toBeNull();
  });

  it("names what still needs it, and cannot be confirmed until that is gone", async () => {
    const user = userEvent.setup();
    const { api, weekly, board } = office();
    api.dependents.set(weekly, {
      heldBy: {
        questions: {
          count: 2,
          named: [
            { id: board, name: "By month" },
            { id: weekly, name: "By region" },
          ],
        },
        publicLinks: { count: 1, named: [{ id: board, name: "Website" }] },
      },
    });
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    expect(await within(dialog).findByText("It cannot be deleted yet")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "2 questions are built on it. Change or delete them first: By month and By region",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/administrator/)).toBeNull();
    expect(
      within(dialog).getByText("1 public link to something else shows it. Stop it first: Website"),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("list", { name: "Deleted with it" })).toBeNull();
    expect(confirmIn(dialog).disabled).toBe(true);
    await user.click(confirmIn(dialog));
    expect(api.callsTo("POST", DELETE)).toEqual([]);

    // Each opening reads the account again.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    api.dependents.delete(weekly);
    await ready(await ask(user, tab, "Weekly totals"));
  });
});

describe("what holds it out of the person's sight", () => {
  it("is counted, and they are told who can see it, not to change it", async () => {
    const user = userEvent.setup();
    const { api, weekly, board } = office();
    api.dependents.set(weekly, {
      heldBy: {
        questions: { count: 2, named: [{ id: board, name: "By region" }] },
        publicLinks: { count: 1, named: [] },
      },
    });
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    const title = await within(dialog).findByText("It cannot be deleted yet");
    const lines = title.closest('[role="status"]')?.querySelectorAll("span") ?? [];
    expect([...lines].map((each) => each.textContent)).toEqual([
      "2 questions are built on it: By region and 1 more",
      "1 public link to something else shows it",
      "An administrator can see what holds it.",
    ]);
    expect(confirmIn(dialog).disabled).toBe(true);
  });
});

describe("what was confirmed is what is deleted", () => {
  it("deletes nothing when more would go than was shown, and shows it before asking again", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    // Someone subscribes to it between the account and the press.
    api.dependents.set(weekly, { subscriptions: { count: 1, named: [] } });
    await user.click(confirmIn(dialog));
    expect(
      await within(dialog).findByText(
        "This question or what would be deleted with it changed since you looked, so nothing was deleted. Look at it again.",
      ),
    ).toBeTruthy();
    expect(api.things.has(weekly)).toBe(true);
    await ready(dialog);
    expect(lines(dialog)[0]).toBe("1 subscription");

    await user.click(confirmIn(dialog));
    await screen.findByText("Deleted “Weekly totals” for good");
    expect(api.callsTo("POST", DELETE).map((call) => call.body?.seal)).toEqual([
      "seal-1",
      "seal-2",
    ]);
  });

  it("deletes nothing when what goes with it changed, though as much would go", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const subscriptions = { count: 1, named: [] };
    api.dependents.set(weekly, { subscriptions });
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    api.dependents.set(weekly, { subscriptions, changes: 1 });
    await user.click(confirmIn(dialog));
    await within(dialog).findByText(/changed since you looked, so nothing was deleted/);
    expect(api.things.has(weekly)).toBe(true);
    await ready(dialog);
    await user.click(confirmIn(dialog));
    await screen.findByText("Deleted “Weekly totals” for good");
  });

  it("deletes nothing under a name it no longer has, and names it as it is now", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    // Restored, renamed, and put in the trash again by someone else.
    const thing = api.things.get(weekly);
    if (!thing) throw new Error("Not made.");
    thing.name = "Board pack";
    thing.revision = 5;
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(api.callsTo("POST", DELETE)).toHaveLength(1));
    expect(api.things.has(weekly)).toBe(true);
    const renamed = await screen.findByRole("alertdialog", {
      name: "Delete “Board pack” for good?",
    });
    await ready(renamed);
    await user.click(confirmIn(renamed));
    await screen.findByText("Deleted “Board pack” for good");
    expect(api.callsTo("POST", DELETE).map((call) => call.body?.revision)).toEqual([2, 5]);
  });

  it("reads the row and its account again together when they are of two revisions", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("button", { name: "Delete Weekly totals for good" });
    // Restored, renamed, and put there again after the list was read.
    const thing = api.things.get(weekly);
    if (!thing) throw new Error("Not made.");
    thing.name = "Board pack";
    thing.revision = 5;
    await user.click(tab.page().getByRole("button", { name: "Delete Weekly totals for good" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Delete “Board pack” for good?",
    });
    await ready(dialog);
    expect(within(dialog).queryByText("It changed while this was read")).toBeNull();
    await user.click(confirmIn(dialog));
    await screen.findByText("Deleted “Board pack” for good");
    expect(api.callsTo("POST", DELETE).map((call) => call.body?.revision)).toEqual([5]);
  });

  it("cannot be confirmed while they stay apart, and asks again only when told to", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    await tab.page().findByRole("button", { name: "Delete Weekly totals for good" });
    const thing = api.things.get(weekly);
    if (!thing) throw new Error("Not made.");
    thing.revision = 5;
    const listAgain = api.wire.failWhile("GET", /\/trash$/, () =>
      refuse(500, "internal", "Something went wrong."),
    );
    const dialog = await ask(user, tab, "Weekly totals");
    expect(await within(dialog).findByText("It changed while this was read")).toBeTruthy();
    expect(confirmIn(dialog).disabled).toBe(true);
    const previews = () => api.callsTo("GET", /\/delete-preview$/).length;
    expect(previews()).toBe(2);
    await settle();
    expect(previews()).toBe(2);

    listAgain();
    await user.click(within(dialog).getByRole("button", { name: "Retry" }));
    await ready(dialog);
    expect(previews()).toBe(3);
    await user.click(confirmIn(dialog));
    await screen.findByText("Deleted “Weekly totals” for good");
  });

  it("deletes nothing that was restored since, or deleted by someone else", async () => {
    const user = userEvent.setup();
    const { api, weekly, board } = office();
    const tab = openTab(api, "/trash");
    let dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    const thing = api.things.get(weekly);
    if (!thing) throw new Error("Not made.");
    thing.archived = false;
    thing.revision = 3;
    await user.click(confirmIn(dialog));
    expect(
      await within(dialog).findByText(
        "This question is not in the trash. Put it there before deleting it for good.",
      ),
    ).toBeTruthy();
    expect(api.things.has(weekly)).toBe(true);
    expect(confirmIn(dialog).disabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(tab.page().queryByText("Weekly totals")).toBeNull());

    dialog = await ask(user, tab, "Board");
    await ready(dialog);
    api.things.delete(board);
    await user.click(confirmIn(dialog));
    expect(
      (await within(dialog).findAllByText(/There is no such dashboard/)).length,
    ).toBeGreaterThan(0);
    await waitFor(() => expect(confirmIn(dialog).disabled).toBe(true));
    expect(screen.queryByText("Deleted “Board” for good")).toBeNull();
  });
});

describe("nothing is deleted by accident", () => {
  it("closes on Escape without deleting, and an account asked for before never shows for another", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    api.dependents.set(weekly, { subscriptions: { count: 7, named: [] } });
    const tab = openTab(api, "/trash");
    const accounts = api.wire.hold("GET", /\/delete-preview$/);
    let dialog = await ask(user, tab, "Weekly totals");
    await waitFor(() => expect(accounts.count()).toBe(1));
    expect(confirmIn(dialog).disabled).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    dialog = await ask(user, tab, "Board");
    accounts.end();
    await ready(dialog);
    expect(lines(dialog)).toEqual(["1 version in its history"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.callsTo("POST", DELETE)).toEqual([]);
    expect(api.things.size).toBe(2);
  });

  it("works by keyboard, which carries on from the page when the row is gone", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    const bin = await tab.page().findByRole("button", { name: "Delete Weekly totals for good" });
    bin.focus();
    await user.keyboard("{Enter}");
    await ready(await screen.findByRole("alertdialog"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(bin));

    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog");
    await ready(dialog);
    await user.tab();
    expect(document.activeElement).toBe(confirmIn(dialog));
    // The list is slow: the row goes with the dialog all the same.
    const lists = api.wire.hold("GET", /\/trash$/);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(tab.page().queryByText("Weekly totals")).toBeNull();
    await waitFor(() => expect(document.activeElement?.id).toBe("main"));
    lists.end();
    await settle();
    expect(document.activeElement?.id).toBe("main");
    expect(tab.page().getByText("Board")).toBeTruthy();
    expect(api.things.has(weekly)).toBe(false);
  });

  it("sends once however often it is pressed, and holds until the answer", async () => {
    const user = userEvent.setup();
    const { api, weekly } = office();
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    const deleted = api.wire.hold("POST", DELETE);
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(deleted.count()).toBe(1));
    await user.click(confirmIn(dialog));
    confirmIn(dialog).focus();
    await user.keyboard("{Enter}");
    // What was sent cannot be taken back, so nothing pretends to.
    await user.keyboard("{Escape}");
    await settle();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(api.callsTo("POST", DELETE)).toHaveLength(1);
    deleted.end();
    await screen.findByText("Deleted “Weekly totals” for good");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.things.has(weekly)).toBe(false);
  });

  it("an answer that comes after the person left says what was deleted, and touches nothing open since", async () => {
    const user = userEvent.setup();
    const { api, sales, board } = office();
    const tab = openTab(api, "/trash");
    const dialog = await ask(user, tab, "Weekly totals");
    await ready(dialog);
    const deleted = api.wire.hold("POST", DELETE);
    await user.click(confirmIn(dialog));
    await waitFor(() => expect(deleted.count()).toBe(1));
    act(() => {
      void tab.app.router().navigate({ to: "/collection/$id", params: { id: sales } });
    });
    await tab.page().findByRole("heading", { name: "Sales" });
    act(() => {
      void tab.app.router().navigate({ to: "/trash" });
    });
    const other = await ask(user, tab, "Board");
    await ready(other);
    deleted.end();
    expect(await screen.findByText("Deleted “Weekly totals” for good")).toBeTruthy();
    await settle();
    expect(screen.getByRole("alertdialog", { name: "Delete “Board” for good?" })).toBeTruthy();
    expect(api.things.has(board)).toBe(true);
    expect(tab.path()).toBe("/trash");
  });
});

describe("a trash that empties itself", () => {
  it("says after how long, and nothing where it keeps things until someone deletes them", async () => {
    const { api } = office();
    api.trashKeptDays = 30;
    const tab = openTab(api, "/trash");
    expect(
      await tab
        .page()
        .findByText(
          "What is here is deleted for good after 30 days, unless something still needs it.",
        ),
    ).toBeTruthy();
    tab.app.close();
    tab.view.unmount();

    api.trashKeptDays = null;
    const again = openTab(api, "/trash");
    await again.page().findByRole("table", { name: "In the trash" });
    await waitFor(() => expect(api.callsTo("GET", /\/settings$/).length).toBeGreaterThan(1));
    await settle();
    expect(again.page().queryByText(/deleted for good after/)).toBeNull();
  });
});

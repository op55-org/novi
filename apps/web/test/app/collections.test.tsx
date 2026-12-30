import { ROOT_COLLECTION_ID } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { answerWaits } from "../answer-waits.ts";
import { changedRows } from "../conflict.ts";
import { pickCollection, pressReady } from "../pick.ts";
import { ok, refuse } from "../wire.ts";
import { FakeBrowserNovi } from "./fake.ts";
import { openTab, type Tab } from "./harness.tsx";

/**
 * Collections as flows, through the real router over a fake server that
 * refuses what the server refuses and can answer late, fail, and answer
 * out of order.
 */

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => vi.restoreAllMocks());

function office() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  const sales = api.addCollection("Sales", ROOT_COLLECTION_ID, "Numbers for the sales team");
  const finance = api.addCollection("Finance", ROOT_COLLECTION_ID);
  api.grant(ana.id, ROOT_COLLECTION_ID, "edit");
  // Data to ask about, without which no question is offered.
  api.addSource("Shop data");
  api.signedIn = ana.id;
  return { api, ana, sales, finance };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

async function newThing(
  user: ReturnType<typeof userEvent.setup>,
  tab: Tab,
  kind: "collection" | "dashboard",
) {
  await user.click(tab.page().getAllByRole("button", { name: "New" })[0] as HTMLElement);
  await user.click(
    await screen.findByRole("menuitem", {
      name: kind === "collection" ? "Collection" : "Dashboard",
    }),
  );
  return screen.findByRole("dialog", { name: `New ${kind}` });
}

describe("a question started from a collection's page", () => {
  /** Chooses New, then Question, in the sidebar (the first New) or on the page. */
  async function start(
    user: ReturnType<typeof userEvent.setup>,
    tab: Tab,
    from: "sidebar" | "page",
  ) {
    const buttons = tab.page().getAllByRole("button", { name: "New" });
    await user.click(buttons[from === "sidebar" ? 0 : 1] as HTMLElement);
    await user.click(await screen.findByRole("menuitem", { name: "Question" }));
    await waitFor(() => expect(tab.path()).toBe("/question/new"));
    return (tab.app.location().search as { collection?: string }).collection;
  }

  it.each(["page", "sidebar"] as const)(
    "remembers the collection, from New in the %s",
    async (from) => {
      const user = userEvent.setup();
      const { api, sales } = office();
      const tab = openTab(api, `/collection/${sales}`);
      await tab.page().findByRole("heading", { name: "Sales" });
      expect(await start(user, tab, from)).toBe(sales);
    },
  );

  it("remembers it from the palette", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.keyboard("{Control>}k{/Control}");
    await user.click(await screen.findByRole("option", { name: "New question" }));
    await waitFor(() => expect(tab.path()).toBe("/question/new"));
    expect(tab.app.location().search).toMatchObject({ collection: sales });
  });

  it("names none for a collection the person may only look at, or away from any", async () => {
    const user = userEvent.setup();
    const { api, ana, sales } = office();
    api.grant(ana.id, sales, "view");
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    expect(tab.page().getAllByRole("button", { name: "New" })).toHaveLength(1);
    expect(await start(user, tab, "sidebar")).toBeUndefined();
    tab.view.unmount();

    const home = openTab(api, "/");
    await home.page().findByRole("heading", { name: "Hello, Ana" });
    expect(await start(user, home, "sidebar")).toBeUndefined();
  });
});

const newCollection = (user: ReturnType<typeof userEvent.setup>, tab: Tab) =>
  newThing(user, tab, "collection");

/** Goes to the trash, as Back and Forward go to a page whatever dialog is open. */
const toTrash = (tab: Tab) =>
  act(() => {
    void tab.app.router().navigate({ to: "/trash" });
  });

/** Asks to rename the collection in view, and sends it. */
async function rename(user: ReturnType<typeof userEvent.setup>, tab: Tab, name: string) {
  await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
  const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
  const field = within(dialog).getByRole("textbox", { name: "Name" });
  await user.clear(field);
  await user.type(field, name);
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  return dialog;
}

describe("a dialog that is saving", () => {
  it("keeps what it sent in view: nothing can be typed in it, and nothing closes it", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const held = (dialog: HTMLElement) => ({
      busy: dialog.getAttribute("aria-busy"),
      input: within(dialog).getByRole("textbox", { name: "Name", hidden: true }).closest("[inert]")
        ? "none"
        : "taken",
    });

    const made = api.wire.hold("POST", /^\/api\/v1\/collections$/);
    const creating = await newCollection(user, tab);
    await user.type(within(creating).getByRole("textbox", { name: "Name" }), "First");
    expect(held(creating)).toEqual({ busy: null, input: "taken" });
    await user.click(within(creating).getByRole("button", { name: "Create collection" }));
    await waitFor(() => expect(made.count()).toBe(1));
    expect(held(creating)).toEqual({ busy: "true", input: "none" });
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "New collection" })).toBe(creating);
    made.end();
    await tab.page().findByRole("heading", { name: "First" });

    const saved = api.wire.hold("PATCH", /^\/api\/v1\/collections\//);
    const renaming = await rename(user, tab, "First of all");
    await waitFor(() => expect(saved.count()).toBe(1));
    expect(held(renaming)).toEqual({ busy: "true", input: "none" });
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Rename collection" })).toBe(renaming);
    saved.end();
    await tab.page().findByRole("heading", { name: "First of all" });
  });

  describe.each(["collection", "dashboard"] as const)("a new %s", (kind) => {
    const sent = async () => {
      const user = userEvent.setup();
      const { api, sales } = office();
      const tab = openTab(api, `/collection/${sales}`);
      await tab.page().findByRole("heading", { name: "Sales" });
      const waitOver = answerWaits();
      const made = api.wire.hold("POST", new RegExp(`^/api/v1/${kind}s$`));
      const dialog = await newThing(user, tab, kind);
      await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "First");
      await user.click(within(dialog).getByRole("button", { name: `Create ${kind}` }));
      await waitFor(() => expect(made.count()).toBe(1));
      return { user, sales, tab, made, dialog, waitOver };
    };

    it("can be cancelled while it waits, and a line says that it was made", async () => {
      const { user, sales, tab, made, dialog } = await sent();
      const cancel = within(dialog).getByRole("button", { name: "Cancel" });
      expect(cancel.closest("[inert]")).toBeNull();
      await user.click(cancel);
      expect(screen.queryByRole("dialog")).toBeNull();
      made.end();
      expect(await screen.findByText("Created “First”")).toBeTruthy();
      await settle();
      expect(tab.path()).toBe(`/collection/${sales}`);
    });

    it("says that it may have been made once its answer is late, and can be closed", async () => {
      const { user, sales, dialog, waitOver } = await sent();
      expect(within(dialog).queryByRole("alert")).toBeNull();
      waitOver();
      const said = within(dialog).getByRole("alert");
      expect(said.textContent).toContain("“First” may have been created.");
      const look = within(said).getByRole("link", { name: /^Look before you create it again/ });
      expect([look.getAttribute("href"), look.getAttribute("target")]).toEqual([
        `/collection/${sales}`,
        "_blank",
      ]);
      // What was sent is there still, and cannot be made to say something else.
      const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
      expect([name.value, name.closest("[inert]") !== null]).toEqual(["First", true]);
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("can be sent again once its answer is late, and each answer is told", async () => {
      const { user, tab, made, dialog, waitOver } = await sent();
      waitOver();
      const again = within(dialog).getByRole("button", { name: `Create ${kind}` });
      expect(again.closest("[inert]")).toBeNull();
      await user.click(again);
      await waitFor(() => expect(made.count()).toBe(2));
      expect(within(dialog).queryByRole("alert")).toBeNull();
      // The first one's answer is not the one waited for: a line says it.
      made.release(0);
      expect(await screen.findByText("Created “First”")).toBeTruthy();
      expect(screen.getByRole("dialog", { name: `New ${kind}` })).toBe(dialog);
      made.end();
      await waitFor(() => expect(tab.path()).toMatch(new RegExp(`^/${kind}/`)));
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("goes on to what it made when its answer comes late after all", async () => {
      const { sales, tab, made, waitOver } = await sent();
      waitOver();
      made.end();
      await waitFor(() => expect(tab.path()).not.toBe(`/collection/${sales}`));
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("can be closed once the answer to a change is late, and says to look", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const waitOver = answerWaits();
    const saved = api.wire.hold("PATCH", /^\/api\/v1\/collections\//);
    const dialog = await rename(user, tab, "Revenue");
    await waitFor(() => expect(saved.count()).toBe(1));
    waitOver();
    expect(within(dialog).getByRole("alert").textContent).toContain("It may have been done");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("a dialog the person walked away from", () => {
  it("does not act on what it asked for, and says in a line what was made", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const made = api.wire.hold("POST", /^\/api\/v1\/collections$/);

    let dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "First");
    await user.click(within(dialog).getByRole("button", { name: "Create collection" }));
    await waitFor(() => expect(made.count()).toBe(1));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Second");
    made.release();
    await settle();

    // The dialog is as the person left it, and the page has not moved.
    expect(screen.getByRole("dialog", { name: "New collection" })).toBeTruthy();
    expect(screen.getByDisplayValue("Second")).toBeTruthy();
    expect(tab.path()).toBe(`/collection/${sales}`);
    // The server made "First": a line says so, with a way to it.
    expect(await screen.findByText("Created “First”")).toBeTruthy();
    // (Behind the open dialog until it closes.)
    expect(screen.getByRole("button", { name: "Open", hidden: true })).toBeTruthy();

    // The second goes through as asked.
    await user.click(screen.getByRole("button", { name: "Create collection" }));
    made.end();
    await tab.page().findByRole("heading", { name: "Second" });
  });

  it.each([
    [
      "a refusal",
      () => refuse(409, "conflict", "That collection is in the trash."),
      "That collection is in the trash.",
    ],
    [
      "a server that broke, which may have made it",
      () => refuse(500, "internal", "Something went wrong in Novi."),
      "Something went wrong in Novi. It may have been saved all the same.",
    ],
  ])("says once why what it asked for was not made, after %s", async (_, answer, why) => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const made = api.wire.hold("POST", /^\/api\/v1\/collections$/);
    api.wire.interrupt("POST", /^\/api\/v1\/collections$/, answer);

    const dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "First");
    await user.click(within(dialog).getByRole("button", { name: "Create collection" }));
    await waitFor(() => expect(made.count()).toBe(1));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    made.end();

    expect(await screen.findByText("Novi could not create “First”")).toBeTruthy();
    expect(screen.getByText(why)).toBeTruthy();
    await settle();
    expect(document.querySelectorAll(".ui-toast")).toHaveLength(1);
    // The form is not opened again, and the page has not moved.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(tab.path()).toBe(`/collection/${sales}`);
  });

  it("does not act either when it was closed while what it changed was read again", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });

    let dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "First");
    // The server makes "First" at once; the reads that follow its answer are slow.
    const reads = api.wire.hold("GET", /^\/api\/v1\/collections/);
    await user.click(within(dialog).getByRole("button", { name: "Create collection" }));
    await waitFor(() => expect(reads.count()).toBeGreaterThan(0));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Second");
    reads.end();
    await settle();

    // The dialog is as the person left it, and the page has not moved to "First".
    expect(screen.getByRole("dialog", { name: "New collection" })).toBeTruthy();
    expect(screen.getByDisplayValue("Second")).toBeTruthy();
    expect(tab.path()).toBe(`/collection/${sales}`);
    expect(await screen.findByText("Created “First”")).toBeTruthy();
  });
});

describe("a dialog whose screen the person left", () => {
  it("does not act on what it asked for, and says in a line what was saved", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const saved = api.wire.hold("PATCH", /^\/api\/v1\/collections\//);
    await rename(user, tab, "Revenue");
    await waitFor(() => expect(saved.count()).toBe(1));
    toTrash(tab);
    await tab.page().findByRole("heading", { name: "Trash" });
    saved.end();

    // The page has not moved; the server saved it, and a line says so, with a way to it.
    expect(await screen.findByText("Saved “Revenue”")).toBeTruthy();
    await settle();
    expect(tab.path()).toBe("/trash");
    await user.click(screen.getByRole("button", { name: "Open" }));
    await tab.page().findByRole("heading", { name: "Revenue" });
  });

  it("does not act either when they left while what it changed was read again", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    // The server saves it at once; the reads that follow its answer are slow.
    const reads = api.wire.hold("GET", /^\/api\/v1\/collections/);
    await rename(user, tab, "Revenue");
    await waitFor(() => expect(reads.count()).toBeGreaterThan(0));
    toTrash(tab);
    await tab.page().findByRole("heading", { name: "Trash" });
    reads.end();
    expect(await screen.findByText("Saved “Revenue”")).toBeTruthy();
    await settle();
    expect(tab.path()).toBe("/trash");
  });

  it("stays, when it is not of that screen, and goes on to what it made", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const made = api.wire.hold("POST", /^\/api\/v1\/collections$/);
    const dialog = await newCollection(user, tab);
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "First");
    await user.click(within(dialog).getByRole("button", { name: "Create collection" }));
    await waitFor(() => expect(made.count()).toBe(1));
    toTrash(tab);
    await waitFor(() => expect(tab.path()).toBe("/trash"));
    expect(screen.getByRole("dialog", { name: "New collection" })).toBe(dialog);
    made.end();
    await tab.page().findByRole("heading", { name: "First" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("what a dialog sends", () => {
  it("acts on what was sent, and sends once however often it is pressed", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const renamed = api.wire.hold("PATCH", /^\/api\/v1\/collections\//);

    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Revenue");
    const form = name.closest("form") as HTMLFormElement;
    act(() => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await waitFor(() => expect(renamed.count()).toBe(1));
    await settle();
    expect(api.callsTo("PATCH", /^\/api\/v1\/collections\//)).toHaveLength(1);
    renamed.end();
    await tab.page().findByRole("heading", { name: "Revenue" });
  });

  it("moves to the trash and offers Undo, but does not take the person anywhere after they left", async () => {
    const user = userEvent.setup();
    const { api, sales, finance } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const trashed = api.wire.hold("POST", /\/trash$/);

    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await user.click(await screen.findByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(trashed.count()).toBe(1));
    // The person goes elsewhere while it is on its way.
    act(() => {
      void tab.app.router().navigate({ to: "/collection/$id", params: { id: finance } });
    });
    await tab.page().findByRole("heading", { name: "Finance" });
    trashed.end();
    expect(await screen.findByText("Moved “Sales” to the trash")).toBeTruthy();
    await settle();
    expect(tab.path()).toBe(`/collection/${finance}`);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.collections.get(sales)?.archived).toBe(false));
  });
});

describe("a rename someone else got ahead of", () => {
  it("is met as a conflict, and keeps the person's change on top of theirs when they choose", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Revenue");

    // Someone else saves a new description while the dialog is open.
    const stored = api.collections.get(sales);
    if (!stored) throw new Error("No Sales collection.");
    stored.description = "Changed by someone else";
    stored.revision++;
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed this collection",
    });
    // The choice takes the rename's place: one frame, one close button, nothing of the form,
    // drawn or hidden beneath it.
    expect(screen.getAllByRole("dialog", { hidden: true })).toEqual([conflict]);
    expect(screen.getAllByRole("button", { name: "Close", hidden: true })).toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "Name", hidden: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel", hidden: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save", hidden: true })).toBeNull();
    // Theirs beside the person's, where the person can tell which to keep.
    expect(changedRows(conflict)).toEqual([
      {
        label: "Description",
        yours: "Numbers for the sales team",
        theirs: "Changed by someone else",
      },
    ]);
    // Focus starts on the choice that loses nothing.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
      ),
    );
    // Nothing of theirs was overwritten, and only the name was sent, over the revision read.
    const sent = api.callsTo("PATCH", /^\/api\/v1\/collections\//);
    expect(sent.map((call) => call.body)).toEqual([{ revision: 1, name: "Revenue" }]);
    expect(stored).toMatchObject({ name: "Sales", description: "Changed by someone else" });

    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Someone else changed this collection" })).toBe(
        null,
      ),
    );
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Revenue",
    );
    expect(
      (within(dialog).getByRole("textbox", { name: /Description/ }) as HTMLTextAreaElement).value,
    ).toBe("Changed by someone else");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await tab.page().findByRole("heading", { name: "Revenue" });
    expect(api.callsTo("PATCH", /^\/api\/v1\/collections\//).at(-1)?.body).toEqual({
      revision: 2,
      name: "Revenue",
    });
    expect(stored).toMatchObject({ name: "Revenue", description: "Changed by someone else" });
  });

  it("takes theirs and closes when the person discards their change", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Revenue");
    const stored = api.collections.get(sales);
    if (!stored) throw new Error("No Sales collection.");
    stored.name = "Sales and marketing";
    stored.revision++;
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed this collection",
    });
    await user.click(within(conflict).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename collection" })).toBe(null),
    );
    await tab.page().findByRole("heading", { name: "Sales and marketing" });
    expect(stored.name).toBe("Sales and marketing");
  });
});

describe("a background read", () => {
  it("leaves what is typed in the rename dialog alone", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Revenue");

    const stored = api.collections.get(sales);
    if (stored) stored.description = "Changed by someone else";
    await act(() => tab.app.queryClient().invalidateQueries());
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`collections/${sales}$`)).length).toBeGreaterThan(1),
    );
    await settle();
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Revenue",
    );
    expect(
      (within(dialog).getByRole("textbox", { name: /Description/ }) as HTMLTextAreaElement).value,
    ).toBe("Numbers for the sales team");
  });

  /** Every read of the collection's own page, refused or failing until the answer is called. */
  const failItsReads = (
    api: FakeBrowserNovi,
    id: string,
    answer: Parameters<typeof api.wire.failWhile>[2],
  ) => {
    const recover = [`/collections/${id}$`, `/collections/${id}/items$`].map((route) =>
      api.wire.failWhile("GET", new RegExp(route), answer),
    );
    return () => {
      for (const each of recover) each();
    };
  };
  const unavailable = () => refuse(503, "unavailable", "Novi's server is restarting. Try again.");
  const BEHIND = "Novi could not read this page again.";

  it("that fails leaves the page, what is in it, and a name being typed, and says so in one line", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    api.addThing("question", "Weekly report", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("table", { name: "What is in this collection" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    const name = within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await user.clear(name);
    await user.type(name, "Reven");

    const stored = api.collections.get(sales);
    if (!stored) throw new Error("No Sales collection.");
    stored.description = "Changed by someone else";
    stored.revision++;
    const recover = failItsReads(api, sales, unavailable);
    await act(() => tab.app.queryClient().refetchQueries());
    expect(await screen.findAllByText(BEHIND)).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Sales", hidden: true })).toBeTruthy();
    expect(screen.getByText("Weekly report")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Name" })).toBe(name);
    expect(document.activeElement).toBe(name);
    await user.keyboard("ue");

    recover();
    await act(() => tab.app.queryClient().refetchQueries());
    await waitFor(() => expect(screen.queryByText(BEHIND)).toBeNull());
    expect(name.value).toBe("Revenue");
    // Still the change begun on the version first read: someone else's save is met, not undone.
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByRole("dialog", { name: "Someone else changed this collection" });
    expect(api.callsTo("PATCH", /^\/api\/v1\/collections\//).map((call) => call.body)).toEqual([
      { revision: 1, name: "Revenue" },
    ]);
  });

  it("that failed is asked for again by Retry, with all that failed", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    api.addThing("question", "Weekly report", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("table", { name: "What is in this collection" });
    const recover = failItsReads(api, sales, unavailable);
    await act(() => tab.app.queryClient().refetchQueries());
    await tab.page().findByText(BEHIND);

    const stored = api.collections.get(sales);
    if (stored) stored.name = "Revenue";
    api.addThing("question", "Daily report", sales);
    recover();
    await user.click(tab.page().getByRole("button", { name: "Retry" }));
    await tab.page().findByRole("heading", { name: "Revenue" });
    await tab.page().findByText("Daily report");
    await waitFor(() => expect(tab.page().queryByText(BEHIND)).toBeNull());
  });

  it.each([
    ["is no longer theirs to see", 403, "forbidden", "You don't have access to this collection"],
    ["is gone", 404, "not-found", "This collection is not available"],
  ] as const)("that finds the collection %s takes the page", async (_what, status, code, title) => {
    const { api, sales } = office();
    api.addThing("question", "Weekly report", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("table", { name: "What is in this collection" });
    failItsReads(api, sales, () => refuse(status, code, "Not for you."));
    await act(() => tab.app.queryClient().refetchQueries());
    await tab.page().findByRole("heading", { name: title });
    expect(tab.page().queryByText("Weekly report")).toBeNull();
    expect(tab.page().queryByText(BEHIND)).toBeNull();
  });

  it("takes a newer name on the account page while nothing is typed, and leaves a name being typed alone", async () => {
    const user = userEvent.setup();
    const { api, ana } = office();
    const tab = openTab(api, "/account");
    const name = (await tab.page().findByRole("textbox", { name: "Name" })) as HTMLInputElement;

    ana.name = "Ana Y";
    await act(() => tab.app.queryClient().invalidateQueries());
    await waitFor(() => expect(name.value).toBe("Ana Y"));

    await user.clear(name);
    await user.type(name, "Ana B");
    ana.name = "Ana";
    await act(() => tab.app.queryClient().invalidateQueries());
    await waitFor(() => expect(api.callsTo("GET", /^\/api\/v1\/me$/).length).toBeGreaterThan(1));
    await settle();
    expect(name.value).toBe("Ana B");
  });
});

describe("the sidebar's collections", () => {
  it("shows a collection whose parent the person may not see, and what is in their own", async () => {
    const api = new FakeBrowserNovi();
    const bo = api.addPerson("Bo");
    const hidden = api.addCollection("Leadership", ROOT_COLLECTION_ID);
    const shared = api.addCollection("Board pack", hidden);
    api.grant(bo.id, shared, "view");
    const mine = api.addCollection("Drafts", bo.personalCollectionId);
    api.signedIn = bo.id;
    const tab = openTab(api, "/");
    await tab.page().findByRole("heading", { name: "Hello, Bo" });

    const nav = tab.page().getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByRole("link", { name: "Board pack" })).toBeTruthy();
    expect(within(nav).queryByText("Leadership")).toBeNull();
    await userEvent
      .setup()
      .click(within(nav).getByRole("button", { name: "Show what is in My items" }));
    expect(await within(nav).findByRole("link", { name: "Drafts" })).toBeTruthy();
    expect(mine).toBeTruthy();
  });

  it("reads a collection's collections when it opens, a part at a time", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    for (let index = 1; index <= 60; index++) {
      api.addCollection(`Region ${index}`, sales);
    }
    const tab = openTab(api, "/");
    await tab.page().findByRole("heading", { name: "Hello, Ana" });
    const nav = tab.page().getByRole("navigation", { name: "Main" });
    await within(nav).findByRole("link", { name: "Sales" });
    const read = () => api.wire.calls.filter((call) => /\/children$/.test(call.path));
    // The root's level is read; Sales's is not, until it opens.
    expect(read().map((call) => call.path)).toEqual([
      `/api/v1/collections/${ROOT_COLLECTION_ID}/children`,
    ]);
    await user.click(within(nav).getByRole("button", { name: "Show what is in Sales" }));
    expect(await within(nav).findByRole("link", { name: "Region 1" })).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: "Region 2" })).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: "Region 51" })).toBeNull();
    await user.click(within(nav).getByRole("button", { name: "Show more" }));
    expect(await within(nav).findByRole("link", { name: "Region 60" })).toBeTruthy();
    // By name as people read names: 9 before 10.
    const names = within(nav)
      .getAllByRole("link")
      .map((link) => link.textContent)
      .filter((name) => name?.startsWith("Region"));
    expect(names.indexOf("Region 9")).toBeLessThan(names.indexOf("Region 10"));
  });
});

describe("a list that could not be read", () => {
  const unavailable = () => refuse(503, "unavailable", "Novi's server is restarting. Try again.");

  it("says the sidebar's first level failed, with Retry, never as nothing there", async () => {
    const user = userEvent.setup();
    const { api } = office();
    const recover = api.wire.failWhile(
      "GET",
      new RegExp(`/api/v1/collections/${ROOT_COLLECTION_ID}/children$`),
      unavailable,
    );
    const tab = openTab(api, "/");
    await tab.page().findByRole("heading", { name: "Hello, Ana" });
    const nav = tab.page().getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByText("Collections could not be loaded.")).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: "Sales" })).toBeNull();
    recover();
    await user.click(within(nav).getByRole("button", { name: "Retry" }));
    expect(await within(nav).findByRole("link", { name: "Sales" })).toBeTruthy();
    expect(within(nav).queryByText("Collections could not be loaded.")).toBeNull();
  });

  it("says the top-level collections failed, with Retry", async () => {
    const user = userEvent.setup();
    const { api } = office();
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/collections$/, unavailable);
    const tab = openTab(api, "/");
    await tab.page().findByRole("heading", { name: "Hello, Ana" });
    const nav = tab.page().getByRole("navigation", { name: "Main" });
    expect(await within(nav).findByText("Collections could not be loaded.")).toBeTruthy();
    recover();
    await user.click(within(nav).getByRole("button", { name: "Retry" }));
    expect(await within(nav).findByRole("link", { name: "Our analytics" })).toBeTruthy();
    expect(within(nav).queryByText("Collections could not be loaded.")).toBeNull();
  });

  it("ends its requests as other words are typed", async () => {
    const user = userEvent.setup();
    const { api } = office();
    const tab = openTab(api, "/");
    await user.click(await tab.page().findByRole("button", { name: "Search" }));
    const field = await screen.findByRole("combobox", { name: "Search and commands" });
    const held = [/^\/api\/v1\/search$/, /^\/api\/v1\/search\/tables$/].map((path) =>
      api.wire.hold("GET", path),
    );
    await user.type(field, "rev");
    for (const each of held) await waitFor(() => expect(each.count()).toBe(1));
    await user.clear(field);
    for (const each of held) await waitFor(() => expect(each.count()).toBe(0));
  });

  it("says a search that failed, with Retry, and keeps the keyboard in the field", async () => {
    const user = userEvent.setup();
    const { api } = office();
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/search$/, unavailable);
    const tab = openTab(api, "/");
    await tab.page().findByRole("heading", { name: "Hello, Ana" });
    await user.click(tab.page().getByRole("button", { name: "Search" }));
    const field = await screen.findByRole("combobox", { name: "Search and commands" });
    await user.type(field, "weekly");
    const failed = await screen.findByText("Novi's server is restarting. Try again.");
    const asked = api.callsTo("GET", /^\/api\/v1\/search$/).length;
    recover();
    await user.click(
      within(failed.closest(".ui-list-failure") as HTMLElement).getByRole("button", {
        name: "Retry",
      }),
    );
    expect(await screen.findByText("Nothing matches “weekly”.")).toBeTruthy();
    expect(api.callsTo("GET", /^\/api\/v1\/search$/).length).toBeGreaterThan(asked);
    expect(document.activeElement).toBe(field);
  });

  it("says a later part of a collection failed, keeps what was read, and reads it again on Retry", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    for (let index = 1; index <= 60; index++) {
      api.addThing("question", `Report ${String(index).padStart(2, "0")}`, sales);
    }
    const tab = openTab(api, `/collection/${sales}`);
    const table = await tab.page().findByRole("table", { name: "What is in this collection" });
    await waitFor(() => expect(within(table).getAllByRole("rowheader")).toHaveLength(50));
    const recover = api.wire.failWhile("GET", /\/collections\/[^/]+\/items$/, unavailable);
    await user.click(tab.page().getByRole("button", { name: "Show more" }));
    expect(await tab.page().findByText("The rest of the list could not be loaded.")).toBeTruthy();
    expect(within(table).getAllByRole("rowheader")).toHaveLength(50);
    recover();
    await user.click(tab.page().getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(table).getAllByRole("rowheader")).toHaveLength(60));
    expect(tab.page().queryByText("The rest of the list could not be loaded.")).toBeNull();
  });

  it("says the trash failed rather than empty", async () => {
    const { api } = office();
    api.wire.failWhile("GET", /^\/api\/v1\/trash$/, unavailable);
    const tab = openTab(api, "/trash");
    expect(await tab.page().findByText("Novi could not load the trash")).toBeTruthy();
    expect(tab.page().queryByText("The trash is empty")).toBeNull();
  });
});

describe("the collection picker", () => {
  it("shows the place when the tree failed, with Retry where the choices would be", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/collections$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await act(() =>
      tab.app.queryClient().resetQueries({ queryKey: ["api", "/api/v1/collections"] }),
    );

    // The page's own read of Sales says its name and who can open it; only another cannot be chosen.
    const dialog = await newCollection(user, tab);
    const picker = await within(dialog).findByRole("button", { name: /Where it goes/ });
    await waitFor(() => expect(picker.textContent).toContain("Sales"));
    await user.click(picker);
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    expect(await within(tree).findByText("Novi could not load the collections.")).toBeTruthy();
    recover();
    await user.click(within(tree).getByRole("button", { name: "Retry" }));
    // The tree as the sidebar shows it: the top, opened a level at a time.
    expect(await within(tree).findByRole("button", { name: "Our analytics" })).toBeTruthy();
    await user.click(within(tree).getByRole("button", { name: "Show what is in Our analytics" }));
    expect(await within(tree).findByRole("button", { name: "Sales" })).toBeTruthy();
  });

  it.each([
    ["collection", "Collection", "parentId"],
    ["dashboard", "Dashboard", "collectionId"],
  ] as const)(
    "makes no %s in a place no read says, and makes it once one does",
    async (thing, entry, at) => {
      const user = userEvent.setup();
      const route = new RegExp(`/api/v1/${thing}s$`);
      const { api, ana, sales } = office();
      const refused = () => refuse(403, "forbidden", "You do not have access to that.");
      const recover = [
        api.wire.failWhile("GET", /^\/api\/v1\/collections$/, refused),
        api.wire.failWhile("GET", /^\/api\/v1\/collections\/[^/]+$/, refused),
      ];
      const tab = openTab(api, `/collection/${sales}`);
      await tab.page().findAllByRole("button", { name: "New" });
      await user.click(tab.page().getAllByRole("button", { name: "New" })[0] as HTMLElement);
      await user.click(await screen.findByRole("menuitem", { name: entry }));
      const dialog = await screen.findByRole("dialog", { name: `New ${thing}` });
      const picker = within(dialog).getByRole("button", { name: /Where it goes/ });
      await waitFor(() => expect(picker.textContent).toBe("Novi could not load the collections."));
      await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Forecasts{Enter}");
      expect(await within(dialog).findByText(`Choose where the ${thing} goes.`)).toBeTruthy();
      expect(api.callsTo("POST", route)).toEqual([]);

      for (const each of recover) each();
      await user.click(within(dialog).getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(picker.textContent).toBe("My items, You and admins"));
      await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "{Enter}");
      await waitFor(() => expect(api.callsTo("POST", route)).toHaveLength(1));
      expect(api.callsTo("POST", route)[0]?.body).toMatchObject({
        [at]: ana.personalCollectionId,
      });
    },
  );

  it("opens the collection something is in, to move it beside itself", async () => {
    const user = userEvent.setup();
    const { api, sales, finance } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Sales”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    // Where it is now is no choice, and opens to what it holds.
    expect(
      (within(tree).getByRole("button", { name: "Our analytics" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(within(tree).getByRole("button", { name: "Show what is in Our analytics" }));
    await user.click(await within(tree).findByRole("button", { name: "Finance" }));
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(api.collections.get(sales)?.parentId).toBe(finance));
  });

  it("says, before an administrator moves someone's own question, that they will lose it", async () => {
    const user = userEvent.setup();
    const { api, finance } = office();
    const admin = api.addPerson("Ada", { isAdmin: true });
    const bo = api.addPerson("Bo");
    const theirs = api.addThing("question", "Bo's numbers", bo.personalCollectionId);
    // Of those who can open Finance, none may read the data it reads: only administrators.
    api.dataSeen.set(`${theirs} ${finance}`, { groups: [], others: false, questions: 1 });
    api.signedIn = admin.id;
    const tab = openTab(api, `/collection/${bo.personalCollectionId}`);
    await user.click(await tab.page().findByRole("button", { name: "Actions for Bo's numbers" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Bo's numbers”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    const held = api.wire.hold("GET", /\/move-preview$/);
    await pickCollection(user, ["Our analytics", "Finance"]);
    // Not before what it does is known.
    await waitFor(() => expect(held.count()).toBe(1));
    expect(within(dialog).getByRole("button", { name: "Move" })).toHaveProperty("disabled", true);
    held.end();
    expect(await within(dialog).findByText("Bo will no longer be able to open it.")).toBeTruthy();
    expect(within(dialog).getByText("There, only administrators could see its data.")).toBeTruthy();
    // The administrator may still make the move.
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(api.things.get(theirs)?.collectionId).toBe(finance));
  });

  it("makes no move it could not check, and checks it again on Retry", async () => {
    const user = userEvent.setup();
    const { api, sales, finance } = office();
    const chart = api.addThing("question", "Weekly totals", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await user.click(await tab.page().findByRole("button", { name: "Actions for Weekly totals" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Weekly totals”" });
    const works = api.wire.failWhile("GET", /\/move-preview$/, () =>
      refuse(503, "unavailable", "Try later."),
    );
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Our analytics", "Finance"]);
    const retry = await within(dialog).findByRole("button", { name: "Retry" });
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "Novi could not check this move",
    );
    expect(within(dialog).getByRole("button", { name: "Move" })).toHaveProperty("disabled", true);
    works();
    await user.click(retry);
    await pressReady(user, dialog, "Move");
    await waitFor(() => expect(api.things.get(chart)?.collectionId).toBe(finance));
  });

  it("says where it was chosen that only the person who made it may make it private", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const chart = api.addThing("question", "Weekly totals", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await user.click(await tab.page().findByRole("button", { name: "Actions for Weekly totals" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Weekly totals”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["My items"]);
    expect(
      await within(dialog).findByText(
        "Only the person who made it or an administrator can make this private.",
      ),
    ).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.callsTo("POST", /\/move$/)).toEqual([]);
    expect(api.things.get(chart)?.collectionId).toBe(sales);
  });

  it("offers no collection the person may not add to", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const bo = api.addPerson("Bo");
    const reports = api.addCollection("Reports", ROOT_COLLECTION_ID);
    api.grant(bo.id, ROOT_COLLECTION_ID, "view");
    api.grant(bo.id, reports, "edit");
    const chart = api.addThing("question", "Weekly totals", reports);
    api.signedIn = bo.id;
    // Bo may edit Reports only; his own collection is the one other place he may add to.
    api.collections.delete(bo.personalCollectionId);
    const tab = openTab(api, `/collection/${reports}`);
    await tab.page().findByRole("heading", { name: "Reports" });
    await user.click(tab.page().getByRole("button", { name: "Actions for Weekly totals" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Weekly totals”" });
    // The tree offers no choice: the top Bo may only see, and Reports, where it is already.
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    expect(
      (within(tree).getByRole("button", { name: "Our analytics" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(within(tree).getByRole("button", { name: "Show what is in Our analytics" }));
    expect(
      ((await within(tree).findByRole("button", { name: "Reports" })) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(within(tree).queryByRole("button", { name: "Show what is in Reports" })).toBeNull();
    await user.keyboard("{Escape}");
    expect(
      (within(dialog).getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(chart).toBeTruthy();
  });
});

describe("who can open a collection", () => {
  it("is said on the collection's page, in the sidebar where it changes, and in the picker", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const bo = api.addPerson("Bo");
    api.addCollection("Team", ROOT_COLLECTION_ID);
    const board = api.addCollection("Board", ROOT_COLLECTION_ID);
    api.grantEveryone(ROOT_COLLECTION_ID, "edit");
    api.grantEveryone(board, "none");
    api.grant(ana.id, board, "edit");
    api.grant(bo.id, board, "view");
    api.signedIn = ana.id;
    const tab = openTab(api, `/collection/${board}`);
    await tab.page().findByRole("heading", { name: "Board" });
    expect(tab.page().getByText("People in Ana and Bo can open it")).toBeTruthy();

    // In the sidebar: the root says who can open it, by its name; My items and Board differ
    // from what they are in; Team follows the root, which holds it.
    const nav = tab.page().getByRole("navigation", { name: "Main" });
    const described = (name: string) =>
      within(nav).getByRole("link", { name }).getAttribute("aria-describedby");
    await within(nav).findByRole("link", { name: "Team" });
    expect(document.getElementById(described("Our analytics") ?? "")?.textContent).toBe("Everyone");
    expect(
      within(nav)
        .getByRole("button", { name: "Hide what is in Our analytics" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(described("Team")).toBeNull();
    // The words are cut where they are long: whole to a screen reader, and on hover.
    const who = document.getElementById(described("Board") ?? "");
    expect(who?.textContent).toBe("Ana and Bo");
    expect(who?.title).toBe("Ana and Bo");
    expect(document.getElementById(described("My items") ?? "")?.textContent).toBe(
      "You and admins",
    );

    // The new collection dialog's picker says it of what is chosen and of each choice.
    const dialog = await newCollection(user, tab);
    const picker = within(dialog).getByRole("button", { name: /Where it goes/ });
    expect(picker.textContent).toContain("Ana and Bo");
    expect(within(picker).getByTitle("Ana and Bo")).toBeTruthy();
    await user.click(picker);
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    const mine = within(tree).getByRole("button", { name: "My items" });
    expect(mine.getAttribute("aria-describedby")).not.toBeNull();
    expect(document.getElementById(mine.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "You and admins",
    );
    await user.click(mine);
    expect(picker.textContent).toContain("You and admins");
  });

  it.each([
    { reader: "its owner", isAdmin: false, says: "Only you and administrators can open it" },
    {
      reader: "an administrator",
      isAdmin: true,
      says: "Only its owner and administrators can open it",
    },
  ])("names administrators on a person's own items, to $reader", async ({ isAdmin, says }) => {
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const ada = api.addPerson("Ada", { isAdmin: true });
    api.signedIn = isAdmin ? ada.id : ana.id;
    const tab = openTab(api, `/collection/${ana.personalCollectionId}`);
    expect(await tab.page().findByText(says)).toBeTruthy();
  });

  it("is found by the server's search, a part at a time, with where each is", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const deep = api.addCollection("Quarterly", sales);
    for (let index = 1; index <= 55; index++) api.addCollection(`Quarter ${index}`, deep);
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const dialog = await newCollection(user, tab);
    await user.click(within(dialog).getByRole("button", { name: /Where it goes/ }));
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    await user.type(within(tree).getByRole("searchbox", { name: "Search collections" }), "quarter");
    // Found without opening Sales or Quarterly, each said where it is.
    const found = await within(tree).findByRole("button", { name: "Quarter 1" });
    expect(found.closest("li")?.textContent).toContain("Our analytics / Sales / Quarterly");
    // Asked once typing rests, not at each key.
    const searches = api.wire.calls.filter((call) => call.path === "/api/v1/search/collections");
    expect(searches.length).toBeLessThan("quarter".length);
    expect(searches.at(-1)?.query?.get("q")).toBe("quarter");
    expect(within(tree).queryByRole("button", { name: "Quarter 55" })).toBeNull();
    await user.click(within(tree).getByRole("button", { name: "Show more" }));
    await user.click(await within(tree).findByRole("button", { name: "Quarter 55" }));
    expect(within(dialog).getByRole("button", { name: /Where it goes/ }).textContent).toContain(
      "Quarter 55",
    );
    // Nothing matching says so.
    await user.click(within(dialog).getByRole("button", { name: /Where it goes/ }));
    const again = await screen.findByRole("dialog", { name: "Collections" });
    await user.type(within(again).getByRole("searchbox", { name: "Search collections" }), "zzz");
    expect(await within(again).findByText("No collection matches.")).toBeTruthy();
  });

  it("asks no more for words pasted one after another, the field emptied between", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    const dialog = await newCollection(user, tab);
    await user.click(within(dialog).getByRole("button", { name: /Where it goes/ }));
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    const field = within(tree).getByRole("searchbox", { name: "Search collections" });
    const path = /^\/api\/v1\/search\/collections$/;
    api.wire.hold("GET", path);
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    for (const value of ["sales", "", "quarter", "", "team"]) {
      fireEvent.change(field, { target: { value } });
      await act(() => vi.advanceTimersByTimeAsync(10));
    }
    const asked = () => api.wire.callsTo("GET", path).map((call) => call.query?.get("q"));
    expect(asked()).toEqual(["sales"]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(asked()).toEqual(["sales", "team"]);
  });
});

describe("actions on what a collection holds", () => {
  it("are offered only where the server allows them, and a refusal says who can change that", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const bo = api.addPerson("Bo");
    const reports = api.addCollection("Reports", ROOT_COLLECTION_ID);
    const team = api.addCollection("Team", reports);
    api.grant(bo.id, ROOT_COLLECTION_ID, "view");
    api.grant(bo.id, team, "edit");
    api.signedIn = bo.id;
    const tab = openTab(api, `/collection/${reports}`);
    await tab.page().findByRole("heading", { name: "Reports" });

    // Edit on Team, view on Reports: Team may be renamed, not moved or trashed.
    await user.click(tab.page().getByRole("button", { name: "Actions for Team" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Move" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Move to trash" })).toBeNull();
    await user.keyboard("{Escape}");

    // On Team's own page, Rename is offered though moving is not.
    await user.click(within(tab.page().getByRole("main")).getByRole("link", { name: "Team" }));
    await tab.page().findByRole("heading", { name: "Team" });
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Move" })).toBeNull();

    // A refusal the page could not foresee says who can change it.
    api.wire.interrupt("PATCH", /^\/api\/v1\/collections\//, () =>
      refuse(403, "forbidden", "You do not have access to this collection."),
    );
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename collection" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), " 2");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(/An administrator can change what you may do here\./),
    ).toBeTruthy();
  });
});

describe("what the server says may be done", () => {
  const NONE = {
    rename: false,
    edit: false,
    move: false,
    trash: false,
    restore: false,
    delete: false,
  };

  it("is what the rows, the header, and the New button offer, and nothing else", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const team = api.addCollection("Team", sales);
    const chart = api.addThing("question", "Weekly totals", sales);
    // Ana may edit everything here; the server says otherwise, and the page follows it.
    api.answeredActions.set(team, { ...NONE, move: true });
    api.answeredActions.set(chart, { ...NONE, trash: true });
    api.answeredActions.set(sales, { ...NONE, rename: true });
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });

    await user.click(tab.page().getByRole("button", { name: "Actions for Team" }));
    let menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Move"]);
    await user.keyboard("{Escape}");
    await user.click(tab.page().getByRole("button", { name: "Actions for Weekly totals" }));
    menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Move to trash"]);
    await user.keyboard("{Escape}");
    await user.click(tab.page().getByRole("button", { name: "Collection actions" }));
    menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Rename"]);
    await user.keyboard("{Escape}");
    // Nothing new may be put here: the page offers no New of its own.
    expect(within(tab.page().getByRole("main")).queryByRole("button", { name: "New" })).toBeNull();
  });

  it("sends the revision listed, and Undo the one the trash answered with", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const chart = api.addThing("question", "Weekly totals", sales);
    const tab = openTab(api, `/collection/${sales}`);
    await tab.page().findByRole("heading", { name: "Sales" });
    await user.click(tab.page().getByRole("button", { name: "Actions for Weekly totals" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await user.click(await screen.findByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("Moved “Weekly totals” to the trash")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.things.get(chart)?.archived).toBe(false));
    expect(api.callsTo("POST", /\/(trash|restore)$/).map((call) => call.body)).toEqual([
      { revision: 1 },
      { revision: 2 },
    ]);
  });
});

describe("the trash", () => {
  it("restores what may come back now, and says what to restore first for the rest", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    const team = api.addCollection("Team", sales);
    const chart = api.addThing("question", "Weekly totals", team);
    const thing = api.things.get(chart);
    const folder = api.collections.get(team);
    if (!thing || !folder) throw new Error("Not made.");
    // The question went to the trash first, then the collection it is in.
    thing.archived = true;
    thing.revision = 2;
    folder.archived = true;
    folder.revision = 2;
    const tab = openTab(api, "/trash");
    const table = await tab.page().findByRole("table", { name: "In the trash" });
    const row = (name: string) =>
      within(table)
        .getAllByRole("row")
        .find((each) => each.textContent?.includes(name)) as HTMLElement;
    await waitFor(() => expect(row("Weekly totals")).toBeTruthy());
    expect(within(row("Weekly totals")).queryByRole("button", { name: /Restore/ })).toBeNull();
    expect(within(row("Weekly totals")).getByText("Restore its collection first")).toBeTruthy();

    await user.click(within(row("Team")).getByRole("button", { name: "Restore Team" }));
    await waitFor(() => expect(folder.archived).toBe(false));
    expect(api.callsTo("POST", /\/restore$/).at(-1)?.body).toEqual({ revision: 2 });
    const restore = await within(row("Weekly totals")).findByRole("button", {
      name: "Restore Weekly totals",
    });
    await user.click(restore);
    await waitFor(() => expect(thing.archived).toBe(false));
  });
});

describe("lists that come a part at a time", () => {
  it("reads on past a part the server judged empty, and never says the collection is empty", async () => {
    const { api, sales } = office();
    api.addThing("question", "Weekly totals", sales);
    // The first part holds nothing the person may see, and more remain.
    api.wire.interrupt("GET", /\/collections\/[^/]+\/items$/, () =>
      ok({ items: [], nextCursor: "name:asc@at-0" }),
    );
    const tab = openTab(api, `/collection/${sales}`);
    expect(await tab.page().findByRole("link", { name: /Weekly totals/ })).toBeTruthy();
    expect(tab.page().queryByText(/empty/i)).toBeNull();
    const reads = api.callsTo("GET", /\/collections\/[^/]+\/items$/);
    expect(reads.map((call) => call.query?.get("cursor") ?? null)).toEqual([null, "name:asc@at-0"]);
  });

  it("orders a collection on the server: a new order starts the list again, and a part never lands above", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    for (let index = 1; index <= 60; index++) {
      const day = String(index).padStart(2, "0");
      api.addThing(
        "question",
        `Old report ${day}`,
        sales,
        `2026-10-${String(((index * 7) % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
      );
    }
    const tab = openTab(api, `/collection/${sales}`);
    const table = await tab.page().findByRole("table", { name: "What is in this collection" });
    const names = () =>
      within(table)
        .getAllByRole("rowheader")
        .map((cell) => cell.textContent?.replace(/\s+/g, " ").trim() ?? "");
    await waitFor(() => expect(names()).toHaveLength(50));
    expect(names()[0]).toMatch(/^Old report 01/);

    // By name, falling, before reading on: the server's order, from the first part again.
    const reads = api.wire.hold("GET", /\/collections\/[^/]+\/items$/);
    const header = within(table).getByRole("button", { name: /^Name/ });
    await user.click(header);
    await waitFor(() => expect(reads.count()).toBe(1));
    const asked = api.callsTo("GET", /\/collections\/[^/]+\/items$/).at(-1)?.query;
    expect(asked?.get("sort")).toBe("name");
    expect(asked?.get("direction")).toBe("desc");
    expect(asked?.get("cursor")).toBeNull();
    // While it comes, no row of the order before is shown, and the header keeps focus.
    expect(within(table).queryAllByRole("rowheader")).toHaveLength(0);
    expect(document.activeElement).toBe(within(table).getByRole("button", { name: /^Name/ }));
    reads.end();
    await waitFor(() => expect(names()).toHaveLength(50));
    expect(names()[0]).toMatch(/^Old report 60/);
    expect(names()[49]).toMatch(/^Old report 11/);

    await user.click(tab.page().getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(names()).toHaveLength(60));
    expect(names()[0]).toMatch(/^Old report 60/);
    expect(names().slice(50)).toEqual(
      [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((day) =>
        expect.stringMatching(new RegExp(`^Old report ${String(day).padStart(2, "0")}`)),
      ),
    );
    const next = api.callsTo("GET", /\/collections\/[^/]+\/items$/).at(-1)?.query;
    expect(next?.get("cursor")).toBe("name:desc@at-50");
    expect(next?.get("direction")).toBe("desc");

    // By when each changed: the server's order again.
    await user.click(within(table).getByRole("button", { name: /^Changed/ }));
    await waitFor(() =>
      expect(
        api
          .callsTo("GET", /\/items$/)
          .at(-1)
          ?.query?.get("sort"),
      ).toBe("updated"),
    );
    await waitFor(() => expect(names()).toHaveLength(50));
    const dates = [...api.things.values()]
      .map((thing) => thing.updatedAt)
      .sort()
      .slice(0, 50);
    const shown = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.querySelector("time")?.getAttribute("datetime"));
    expect(shown).toEqual(dates);
  });

  it("shows more of the trash as it is asked for", async () => {
    const user = userEvent.setup();
    const { api, sales } = office();
    for (let index = 0; index < 60; index++) {
      const id = api.addThing("question", `Old ${String(index).padStart(2, "0")}`, sales);
      const thing = api.things.get(id);
      if (thing) thing.archived = true;
    }
    const tab = openTab(api, "/trash");
    const table = await tab.page().findByRole("table", { name: "In the trash" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(51));
    await user.click(tab.page().getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(61));
    expect(tab.page().queryByRole("button", { name: "Show more" })).toBeNull();
    expect(
      api
        .callsTo("GET", /\/trash$/)
        .at(-1)
        ?.query?.get("cursor"),
    ).toBe("at-50");
  });
});

describe("a path through a collection the person may not see", () => {
  it("shows it as restricted, without its name or a link", async () => {
    const { api, ana, finance } = office();
    api.grant(ana.id, finance, "none");
    const open = api.addCollection("Open books", finance);
    api.grant(ana.id, open, "view");
    const tab = openTab(api, `/collection/${open}`);
    expect(await tab.page().findByText("Restricted collection")).toBeTruthy();
    expect(tab.page().queryByText("Finance")).toBeNull();
    expect(tab.page().queryByRole("link", { name: "Restricted collection" })).toBeNull();
  });
});

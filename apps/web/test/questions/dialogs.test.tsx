import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, openLimit, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, OTHER_COLLECTION_ID, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A change sent from a dialog cannot be taken back, so its dialog does not
 * pretend it can: while it is on its way the dialog stays, Cancel and
 * Escape do nothing, and the page beneath takes no edits. Its answer acts
 * on what was sent, and what changed since stays a change; leaving the
 * page first disowns it, so nothing moves.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ORDERS = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

function shop() {
  const api = new FakeQuestionApi();
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
  return api;
}

async function limitTo(user: ReturnType<typeof userEvent.setup>, rows: string) {
  const editor = await openLimit(user);
  await user.click(within(editor).getByRole("button", { name: `${rows} rows` }));
  await screen.findByRole("button", { name: new RegExp(`^Row limit: .*${rows}`) });
}

/** Opens the save dialog and sends it, holding the answer. */
async function sendSave(user: ReturnType<typeof userEvent.setup>, api: FakeQuestionApi) {
  const created = api.wire.hold("POST", /^\/api\/v1\/questions$/);
  await user.click(screen.getByRole("button", { name: "Save" }));
  const dialog = await screen.findByRole("dialog", { name: "Save question" });
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(created.count()).toBe(1));
  return { created, dialog };
}

describe("a new question's save, sent from its dialog", () => {
  useBoxes(1200, 800);

  it("cannot be cancelled while it is on its way, and the page beneath takes no edits", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await limitTo(user, "10");
    const { created, dialog } = await sendSave(user, api);

    // Everyone can tell it holds: it is busy, and its close button is unavailable.
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveProperty("disabled", true);
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await user.keyboard("{Control>}z{/Control}");
    await settle();
    expect(screen.getByRole("dialog", { name: "Save question" })).toBeDefined();
    expect(screen.getByRole("button", { name: /^Row limit: .*10/, hidden: true })).toBeDefined();

    created.end();
    await waitFor(() => expect(tab.app.location().pathname).toMatch(/^\/question\/[0-9a-f-]{36}$/));
    expect(await screen.findByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    expect(screen.queryByRole("dialog", { name: "Save question" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(api.created).toHaveLength(1);
  });

  it("holds the keyboard while it is on its way, and leaves it on the page of the question it made", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await limitTo(user, "10");
    const { created, dialog } = await sendSave(user, api);
    const name = within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    const sent = name.value;
    await user.click(name);
    // What is typed after it was sent is not what was confirmed.
    await user.keyboard(" too");
    expect(document.activeElement).toBe(dialog);
    expect(name.value).toBe(sent);
    created.end();
    await waitFor(() => expect(tab.app.location().pathname).toMatch(/^\/question\/[0-9a-f-]{36}$/));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await settle();
    expect(document.activeElement).toBe(screen.getByRole("main"));
    expect(api.created.map((each) => each.name)).toEqual([sent]);
    await user.keyboard("more");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("acts on what was sent: what changed after it was sent stays a change of the new question", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await limitTo(user, "10");
    const { created } = await sendSave(user, api);

    // The browser goes back to the question before its limit while the save is on its way.
    act(() => tab.app.router().history.back());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Row limit/, hidden: true })).toBeNull(),
    );

    created.end();
    await waitFor(() => expect(tab.app.location().pathname).toMatch(/^\/question\/[0-9a-f-]{36}$/));
    // Saved as sent, with its limit; the draft on screen is what came after, unsaved.
    expect(api.created[0]?.query).toMatchObject({ stages: [{ limit: 10 }] });
    expect(await screen.findByRole("button", { name: "Save changes" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Row limit/ })).toBeNull();
  });

  it("is disowned when the page is left first: nothing moves, and a line says it was saved", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Add to the question" });
    const { created } = await sendSave(user, api);

    await act(() => tab.app.router().navigate({ to: "/question/new", search: {} }));
    await screen.findByRole("heading", { name: "New question" });
    created.end();
    expect(await screen.findByText("Saved “Orders”")).toBeDefined();
    await settle();
    expect(tab.app.location().pathname).toBe("/question/new");
    expect(screen.getByRole("heading", { name: "New question" })).toBeDefined();
  });
});

describe("a new question's save, between its answer and the reads that follow it", () => {
  useBoxes(1200, 800);

  /** Sends the save and lets it answer, holding the read of the collections that follows. */
  async function savedButNotSettled(
    user: ReturnType<typeof userEvent.setup>,
    api: FakeQuestionApi,
  ) {
    const { created } = await sendSave(user, api);
    const read = api.wire.hold("GET", /^\/api\/v1\/collections$/);
    created.end();
    await waitFor(() => expect(read.count()).toBeGreaterThan(0));
    return read;
  }

  it("keeps its dialog, so nothing comes between the answer and the page taking it", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Add to the question" });
    const read = await savedButNotSettled(user, api);

    await user.keyboard("{Escape}");
    await settle();
    expect(screen.getByRole("dialog", { name: "Save question" })).toBeDefined();
    expect(tab.app.location().pathname).toBe("/question/new");

    read.end();
    await waitFor(() => expect(tab.app.location().pathname).toMatch(/^\/question\/[0-9a-f-]{36}$/));
    expect(screen.queryByRole("dialog", { name: "Save question" })).toBeNull();
  });

  it("takes the person nowhere when they left the page meanwhile", async () => {
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Add to the question" });
    const read = await savedButNotSettled(user, api);

    await act(() => tab.app.router().navigate({ to: "/collection/$id", params: { id: "root" } }));
    await waitFor(() => expect(tab.app.location().pathname).toBe("/collection/root"));
    read.end();
    expect(await screen.findByText("Saved “Orders”")).toBeDefined();
    await settle();
    expect(tab.app.location().pathname).toBe("/collection/root");
  });
});

describe("a saved question's move and trash, sent from their dialogs", () => {
  useBoxes(1200, 800);
  const ID = "0193b000-0000-7000-8000-00000000b501";

  function saved() {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Order count", ordersQuery()));
    return api;
  }

  it("keeps the move dialog while its move is on its way", async () => {
    const api = saved();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const moved = api.wire.hold("POST", /\/move$/);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Order count”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(moved.count()).toBe(1));

    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveProperty("disabled", true);
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.getByRole("dialog", { name: "Move “Order count”" })).toBeDefined();
    moved.end();
    expect(await screen.findByText("Moved")).toBeDefined();
    expect(api.questions.get(ID)?.collectionId).toBe(OTHER_COLLECTION_ID);
  });

  it("says before it goes to the trash how many questions built on it will stop running", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Order count", ordersQuery()));
    api.dependents.set(ID, 2);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain(
      "2 questions built on it will not run while it is in the trash.",
    );
  });

  it("does not take the person anywhere when they left while it was moved to the trash", async () => {
    const api = saved();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const trashed = api.wire.hold("POST", /\/trash$/);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(trashed.count()).toBe(1));

    await act(() => tab.app.router().navigate({ to: "/question/new", search: {} }));
    await screen.findByRole("heading", { name: "New question" });
    trashed.end();
    await settle();
    expect(tab.app.location().pathname).toBe("/question/new");
  });
});

describe("a copy of a saved question", () => {
  useBoxes(1200, 800);
  const ID = "0193b000-0000-7000-8000-00000000b302";

  function saved() {
    const api = shop();
    const question = savedQuestion(ID, "Orders", ordersQuery());
    api.questions.set(ID, { ...question, description: "Every *order*." });
    return api;
  }
  const choose = async (user: ReturnType<typeof userEvent.setup>, entry: string) => {
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: entry }));
  };

  it("is made from its menu with nothing changed, under the name and place chosen, and opens", async () => {
    const api = saved();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await choose(user, "Make a copy");
    const dialog = within(await screen.findByRole("dialog", { name: "Copy “Orders”" }));
    expect(dialog.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Orders (copy)");
    expect(dialog.getByRole("textbox", { name: /Description/ })).toHaveProperty(
      "value",
      "Every *order*.",
    );
    await user.click(dialog.getByRole("button", { name: /Where it goes/ }));
    await pickCollection(user, ["Sales"]);
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(tab.app.location().pathname).not.toBe(`/question/${ID}`));
    expect(api.created).toEqual([
      {
        name: "Orders (copy)",
        description: "Every *order*.",
        collectionId: OTHER_COLLECTION_ID,
        query: ordersQuery(),
        visualization: { type: "auto", settings: {} },
        copyOf: { id: ID, revision: 1 },
      },
    ]);
    // The copy is on screen, saved whole, and the one copied is as it was.
    expect(await screen.findByDisplayValue("Orders (copy)")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(api.questions.get(ID)?.revision).toBe(1);
  });

  it("is of the question as it was when it was asked for, whatever is saved meanwhile", async () => {
    const api = saved();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await choose(user, "Make a copy");
    const dialog = within(await screen.findByRole("dialog", { name: "Copy “Orders”" }));
    const name = dialog.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Mine");
    const five = { ...ordersQuery(), stages: [{ limit: 5 }] };
    const question = savedQuestion(ID, "Orders, by Bo", five);
    api.questions.set(ID, { ...question, description: "Five.", revision: 2 });
    await act(() => tab.queryClient.invalidateQueries());
    await settle();
    expect(name).toHaveProperty("value", "Mine");
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toMatchObject({
      name: "Mine",
      description: "Every *order*.",
      query: ordersQuery(),
    });
  });

  it("is saved with the changes beside them, not from the menu, once there are any", async () => {
    const api = saved();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await limitTo(user, "10");
    await screen.findByRole("button", { name: "Save as new" });
    await user.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: "Move" });
    expect(screen.queryByRole("menuitem", { name: "Make a copy" })).toBeNull();
  });

  it("is not offered to someone who may only see its data", async () => {
    const api = saved();
    api.tables = api.tables.map((table) => ({
      ...table,
      access: { level: "view", rowsLimited: false },
    }));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: "Move" });
    expect(screen.queryByRole("menuitem", { name: "Make a copy" })).toBeNull();
  });
});

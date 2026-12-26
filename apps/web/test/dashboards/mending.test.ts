import type { Dashboard } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { draftOf } from "../../src/features/dashboards/document.ts";
import { peekStashedEdit, returnQuestion, stashEdit } from "../../src/features/dashboards/stash.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { toastSaying } from "../toast.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, id, parameter, questionCard, textCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * No edit leaves Save dead, and a refused save can be mended: what is still
 * being typed is kept as it is until it is saved, a refusal is said at what
 * it names with the way there, and what a new dashboard starts with can be
 * chosen again.
 */

useBoxes(1280, 800);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const save = () => screen.getByRole("button", { name: "Save" });
const nameField = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
const collectionId = dashboard().collectionId;
const ORDERS = QUESTIONS.orders.question;

/** The editor of a dashboard not made yet, with a note and a card of orders. */
async function start(draft: Partial<Pick<Dashboard, "parameters" | "cards">> = {}) {
  const api = new FakeDashboardApi();
  const [shared] = api.collections;
  if (!shared) throw new Error("The shop has a collection.");
  const quarter = { ...shared, id: id(), name: "Quarter" };
  api.collections.push(quarter);
  const key = id();
  api.drafts.set(key, {
    kind: "dashboard",
    id: key,
    name: "Shop",
    description: null,
    collectionId,
    parameters: [],
    tabs: [],
    cards: [
      textCard("Hours", { x: 0, y: 0, w: 8, h: 4 }),
      questionCard(shownOf(ORDERS), { x: 8, y: 0, w: 8, h: 4 }, { questionId: ORDERS.id }),
    ],
    replaces: null,
    questions: [],
    expiresAt: "2027-12-31T00:00:00.000Z",
    ...draft,
  });
  const app = openDashboard(api, `/drafts/${key}`);
  const user = userEvent.setup();
  const dialog = within(await screen.findByRole("dialog", { name: "New dashboard" }));
  await user.click(dialog.getByRole("button", { name: "Open editor" }));
  await screen.findByRole("region", { name: "Orders" });
  return { api, app, user, key, quarter };
}

/** Chooses a collection in the dialog open. */
async function choosePlace(
  user: ReturnType<typeof userEvent.setup>,
  dialog: ReturnType<typeof within>,
  name: string,
) {
  await user.click(dialog.getByRole("button", { name: /Where it goes/ }));
  await user.click(await screen.findByRole("button", { name }));
}

describe("a first save", () => {
  it("takes a name still too long along to the saved dashboard, to be corrected there", async () => {
    const { api, app, user } = await start();
    api.savesGate.close();
    try {
      await user.click(save());
      await waitFor(() => expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1));
      fireEvent.change(nameField(), { target: { value: "x".repeat(256) } });
      expect(nameField().getAttribute("aria-invalid")).toBe("true");
    } finally {
      api.savesGate.release();
    }
    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
    expect(nameField().value).toHaveLength(256);
    expect(api.board.name).toBe("Shop");
    expect(screen.queryByText(/saved already/)).toBeNull();
    expect(save().hasAttribute("disabled")).toBe(true);
    fireEvent.change(nameField(), { target: { value: "January" } });
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "January", revision: 2 });
    expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1);
  });

  it("keeps what is typed while the saved dashboard's own page opens", async () => {
    const { api, app, user } = await start();
    // Its address is taken before its page shows: this is typed in between.
    const stop = app.router.history.subscribe(({ location }) => {
      if (!location.pathname.startsWith("/dashboard/")) return;
      stop();
      fireEvent.change(nameField(), { target: { value: "Shop, January" } });
    });
    await user.click(save());
    await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
    await waitFor(() => expect(nameField().value).toBe("Shop, January"));
    expect(api.board.name).toBe("Shop");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "Shop, January", revision: 2 });
  });

  it.each<{ what: string; field: () => HTMLElement; open?: string[]; begins: string }>([
    { what: "its name", field: nameField, begins: "Shop" },
    {
      what: "a filter's name, in its panel",
      field: () =>
        within(screen.getByRole("dialog", { name: /^Region/ })).getByRole("textbox", {
          name: "Name",
        }),
      open: ["Region"],
      begins: "Region",
    },
    {
      what: "a heading",
      field: () => screen.getByRole("textbox", { name: "Heading" }),
      begins: "Hours",
    },
    {
      what: "a text",
      field: () => screen.getByRole("textbox", { name: "Text, in Markdown" }),
      open: ["Options for Text", "Edit text"],
      begins: "Open **daily**",
    },
  ])(
    "answered while someone types $what leaves them typing it",
    async ({ field, open, begins }) => {
      const { api, app, user } = await start({
        parameters: [parameter("Region", "text")],
        cards: [
          { id: id(), tabId: null, x: 0, y: 0, w: 8, h: 2, kind: "heading", text: "Hours" },
          textCard("Open **daily**", { x: 0, y: 2, w: 8, h: 4 }),
          questionCard(shownOf(ORDERS), { x: 8, y: 0, w: 8, h: 4 }, { questionId: ORDERS.id }),
        ],
      });
      for (const name of open ?? []) {
        const control = await waitFor(() => {
          const found = [
            ...screen.queryAllByRole("button", { name: new RegExp(`^${name}`) }),
            ...screen.queryAllByRole("menuitem", { name }),
          ][0];
          if (!found) throw new Error(`Nothing named ${name}.`);
          return found;
        });
        await user.click(control);
      }
      const typedIn = () => field() as HTMLInputElement | HTMLTextAreaElement;
      await waitFor(() => expect(typedIn().value).toBe(begins));
      api.savesGate.close();
      await user.click(save());
      await waitFor(() => expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1));
      const before = typedIn();
      await user.click(before);
      before.setSelectionRange(begins.length, begins.length);
      await user.keyboard(", ja");
      // The caret stands inside what was typed as the answer comes.
      before.setSelectionRange(begins.length + 2, begins.length + 2);
      api.savesGate.release();
      await waitFor(() => expect(before.isConnected).toBe(false));
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
      await waitFor(() => expect(document.activeElement).toBe(typedIn()));
      expect(typedIn().selectionStart).toBe(begins.length + 2);
      await user.keyboard("in ");
      expect(typedIn().value).toBe(`${begins}, in ja`);
      expect(document.activeElement).toBe(typedIn());
      await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
      expect(api.board.revision).toBe(1);
    },
  );

  it("answered while the keyboard is on a button leaves it on that button", async () => {
    const { api, user } = await start();
    api.savesGate.close();
    await user.click(save());
    await waitFor(() => expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1));
    fireEvent.change(nameField(), { target: { value: "Shop, January" } });
    const add = () => screen.getByRole("button", { name: "Add" });
    const before = add();
    before.focus();
    api.savesGate.release();
    await waitFor(() => expect(before.isConnected).toBe(false));
    expect(document.activeElement).toBe(add());
  });

  it("does not bring back a person who chose to leave while its answer was on the way", async () => {
    const { api, app, user } = await start();
    api.savesGate.close();
    await user.click(save());
    await waitFor(() => expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1));
    void app.router.navigate({ to: "/account" });
    const leave = within(await screen.findByRole("alertdialog", { name: "Leave while saving?" }));
    // The answer comes once they said so, before the page they chose is shown.
    const stop = app.router.history.subscribe(() => {
      stop();
      api.savesGate.release();
    });
    await user.click(leave.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
    await screen.findByRole("heading", { name: "Account", level: 1 });
    expect(app.router.state.location.pathname).toBe("/account");
    expect(api.board.name).toBe("Shop");
    expect(await screen.findByText(toastSaying("Created “Shop”"))).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("refused for a place in the trash, offers another on the same edit and previews it there", async () => {
    const { api, app, user, key, quarter } = await start();
    await user.type(nameField(), ", weekly");
    api.trashed.add(collectionId);
    await user.click(save());
    const refused = await screen.findByText("Novi could not save the dashboard");
    expect(refused).toBeDefined();
    expect(screen.getByText(/That collection is in the trash/)).toBeDefined();
    // Refused for certain: it is not on its way any more, whatever happens to the page.
    expect(peekStashedEdit(app.keep, key)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Name and collection" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Name and collection" }));
    expect(dialog.getByText(/That collection is in the trash/)).toBeDefined();
    expect(dialog.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Shop, weekly");
    await choosePlace(user, dialog, "Quarter");
    const previews = () =>
      api.callsTo("POST", new RegExp(`/collections/${quarter.id}/dashboard-run$`));
    expect(previews()).toHaveLength(0);
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(previews()).toHaveLength(1));
    expect(screen.queryByText(/That collection is in the trash/)).toBeNull();
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "Shop, weekly", collectionId: quarter.id });
    expect(api.board.cards).toHaveLength(2);
  });

  it("keeps the place chosen again through building a question", async () => {
    const { api, app, user, key, quarter } = await start();
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "Name and collection" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Name and collection" }));
    await choosePlace(user, dialog, "Quarter");
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Q1" } });
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    expect(nameField().value).toBe("Q1");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await screen.findByRole("heading", { name: "New question", level: 1 });
    await act(() => app.router.navigate({ to: "/drafts/$id", params: { id: key }, search: {} }));
    await screen.findByRole("region", { name: "Orders" });
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "Q1", collectionId: quarter.id });
  });

  /** Gives the dashboard another name and place in one go. */
  async function startElsewhere(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "Name and collection" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Name and collection" }));
    await choosePlace(user, dialog, "Quarter");
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Q1" } });
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    expect(nameField().value).toBe("Q1");
  }

  it("goes where Undo left it, with the name it left, and is previewed there", async () => {
    const { api, user, quarter } = await start();
    const previews = (place: string) =>
      api.callsTo("POST", new RegExp(`/collections/${place}/dashboard-run$`)).length;
    await waitFor(() => expect(previews(collectionId)).toBeGreaterThan(0));
    await startElsewhere(user);
    await waitFor(() => expect(previews(quarter.id)).toBeGreaterThan(0));
    const before = previews(collectionId);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(nameField().value).toBe("Shop");
    await waitFor(() => expect(previews(collectionId)).toBeGreaterThan(before));
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "Shop", collectionId });
  });

  it.each([
    ["Undo", "Shop", collectionId],
    ["Redo", "Q1", null],
  ])("keeps what %s left through building a question", async (last, name, place) => {
    const { api, app, user, key, quarter } = await start();
    await startElsewhere(user);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    if (last === "Redo") await user.click(screen.getByRole("button", { name: "Redo" }));
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await screen.findByRole("heading", { name: "New question", level: 1 });
    await act(() => app.router.navigate({ to: "/drafts/$id", params: { id: key }, search: {} }));
    await screen.findByRole("region", { name: "Orders" });
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name, collectionId: place ?? quarter.id });
  });

  it("takes no undo to another place while it is on its way", async () => {
    const { api, user, quarter } = await start();
    await startElsewhere(user);
    const undo = screen.getByRole("button", { name: "Undo" });
    api.savesGate.close();
    try {
      await user.click(save());
      await waitFor(() => expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(1));
      expect(undo.hasAttribute("disabled")).toBe(true);
      fireEvent.keyDown(window, { key: "z", ctrlKey: true });
      expect(nameField().value).toBe("Q1");
    } finally {
      api.savesGate.release();
    }
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ name: "Q1", collectionId: quarter.id });
  });

  it("whose end is not known stays marked as sent, and is not when it was refused", async () => {
    const { api, app, user, key } = await start();
    const answer = { status: 503, code: "unavailable" };
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" && String(url).endsWith("/dashboards")
        ? Response.json(
            { error: { code: answer.code, message: "Not now." } },
            { status: answer.status },
          )
        : api.fetch(url, init),
    );
    await user.click(save());
    await screen.findByText("Not now.");
    expect(peekStashedEdit(app.keep, key)?.saving).toBe("sent");
    Object.assign(answer, { status: 429, code: "rate-limited" });
    await user.click(save());
    await waitFor(() => expect(peekStashedEdit(app.keep, key)).toBeNull());
  });
});

describe("a refusal that names a part of the dashboard", () => {
  const owned = {
    name: "Every order",
    query: ORDERS.query,
    visualization: { type: "auto", settings: {} },
  };

  it("leads back to the question it is about, whose dialog says it at its field", async () => {
    const { api, app, user, key } = await start();
    // Kept by a page that did not check it.
    const built = id();
    returnQuestion(app.keep, key, {
      question: { ...owned, id: built, description: "d".repeat(10_001) },
      resultColumns: [],
    });
    await act(() =>
      app.router.navigate({
        to: "/drafts/$id",
        params: { id: key },
        search: { "~built": built },
      }),
    );
    await screen.findByRole("region", { name: "Every order" });
    await user.click(save());
    await screen.findByText("Novi could not save “Every order”");
    expect(screen.getByText("A description can be at most 10,000 characters.")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Edit question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    await user.click(await screen.findByRole("button", { name: "Apply to dashboard" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to dashboard" }));
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    const field = dialog.getByRole("textbox", { name: /Description/ });
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(dialog.getByText("A description can be at most 10,000 characters.")).toBeDefined();
    fireEvent.change(field, { target: { value: "Each one." } });
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await screen.findByRole("region", { name: "Every order" });
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.questions).toMatchObject([{ name: "Every order", description: "Each one." }]);
  });

  it("is said at a tab until the tab is changed", async () => {
    const api = new FakeDashboardApi();
    const [first, second] = [id(), id()];
    api.board = dashboard({
      tabs: [
        { id: first, name: "Summary" },
        { id: second, name: "Detail" },
      ],
      cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4, tabId: first })],
    });
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const rename = async (from: string, to: string) => {
      await user.click(screen.getByRole("button", { name: `Options for ${from}` }));
      await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Rename tab" }));
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: to } });
      await user.click(dialog.getByRole("button", { name: "Rename" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await rename("Detail", "Det\u200bail");
    await user.click(save());
    const said = await screen.findByText(/zero-width space/);
    await user.click(
      within(said.closest<HTMLElement>("[role='alert']") ?? document.body).getByRole("button", {
        name: "Show it",
      }),
    );
    const tab = await screen.findByRole("tab", { selected: true });
    expect(tab.textContent).toBe("Det\u200bail");
    await rename("Det\u200bail", "Details");
    expect(screen.queryByText(/zero-width space/)).toBeNull();
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.tabs[1]?.name).toBe("Details");
  });
});

describe("a dashboard saved under an older rule", () => {
  /** A list of numbers with a word in it, which no save takes now. */
  const amount = parameter("Amount", "number", {
    values: { source: "list", options: [{ value: "abc" }] },
  });

  it("is mended, and goes on to a question built for it and back", async () => {
    const api = new FakeDashboardApi();
    api.board = dashboard({
      parameters: [amount],
      cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4 })],
    });
    const app = openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: /^Amount/ }));
    const drawer = within(await screen.findByRole("dialog", { name: "Amount" }));
    await user.click(drawer.getByRole("button", { name: "Remove filter" }));
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    expect(peekStashedEdit(app.keep, DASHBOARD_ID)?.draft.parameters).toEqual([]);
    await act(() =>
      app.router.navigate({
        to: "/question/new",
        search: {
          ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
          dashboard: DASHBOARD_ID,
        },
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Add to dashboard" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add to dashboard" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
      target: { value: "Every order" },
    });
    await user.click(dialog.getByRole("button", { name: "Add" }));
    await screen.findByRole("region", { name: "Every order" });
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board).toMatchObject({ parameters: [], questions: [{ name: "Every order" }] });
  });

  it("is kept as it was read, with words no save would take yet", () => {
    const keep = new KeptWork();
    const board = dashboard({
      parameters: [amount],
      tabs: [{ id: id(), name: "Summary" }],
    });
    const read = draftOf(board);
    const long = "x".repeat(300);
    const draft = {
      ...read,
      name: long,
      description: "d".repeat(20_000),
      tabs: read.tabs.map((tab) => ({ ...tab, name: "" })),
      cards: [
        {
          ...questionCard(shownOf(ORDERS), { x: 0, y: 0, w: 8, h: 4 }, { questionId: ORDERS.id }),
          overrides: { title: long },
        },
      ] as typeof read.cards,
    };
    stashEdit(keep, board.id, { revision: 1, base: read, draft, tabId: null });
    expect(peekStashedEdit(keep, board.id)).toMatchObject({ base: read, draft });
    // What does not read as a dashboard at all is still refused.
    stashEdit(keep, board.id, {
      revision: 1,
      base: read,
      draft: { ...draft, cards: [{ kind: "chart" }] as unknown as typeof read.cards },
      tabId: null,
    });
    expect(peekStashedEdit(keep, board.id)).toBeNull();
  });
});

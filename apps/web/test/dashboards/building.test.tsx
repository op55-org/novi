import type { OwnedQuestion, StructuredQuery } from "@novi/core";
import { describe as describeQuery } from "@novi/query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { metadata } from "../questions/fixtures.tsx";
import { holdSelectionChange, sqlEditor } from "../questions/sql-editor.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A question built for a dashboard, or one of its own being changed, stays
 * that dashboard's through every step of the builder (starting over, other
 * data, SQL, a drill, a draft the tab no longer keeps) until the person
 * leaves it, and comes back to the dashboard's draft.
 */

useBoxes(1200, 800);
beforeEach(holdSelectionChange);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OWNED = "0193b000-0000-7000-8000-0000000e0021";
const CARD = "0193b000-0000-7000-8000-0000000e0022";
const query = QUESTIONS.byStatus.question.query as StructuredQuery;

const own: OwnedQuestion = {
  id: OWNED,
  name: "By status",
  description: null,
  query,
  visualization: { type: "table", settings: {} },
  revision: 2,
};

/** The dashboard being edited, its own question open in the builder. */
async function changing() {
  const api = new FakeDashboardApi();
  api.answer = () => QUESTIONS.byStatus.answer();
  api.answerQuery = () => QUESTIONS.byStatus.answer();
  const stored = {
    ...ownedQuestion(own, 2),
    resultColumns: describeQuery(query, metadata.provider),
  };
  api.questions.set(OWNED, stored);
  api.board = dashboard({
    cards: [
      questionCard(shownOf(stored), { x: 0, y: 0, w: 8, h: 6 }, { id: CARD, questionId: OWNED }),
    ],
    questions: [own],
  });
  const app = openDashboard(api);
  await screen.findByRole("region", { name: "By status" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  // The editor's grid is loaded when editing starts, and draws the cards anew.
  await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
  await user.click(screen.getByRole("button", { name: "Options for By status" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit question" }));
  await screen.findByRole("button", { name: "Data: Orders" }, { timeout: 5000 });
  return { api, app, user };
}

type Opened = Awaited<ReturnType<typeof changing>>;

const searchOf = ({ app }: Opened) =>
  app.router.state.location.search as { q?: string; dashboard?: string; owned?: string };

/** The address says the question is the dashboard's own. */
const staysIts = (opened: Opened) => {
  expect(opened.app.router.state.location.pathname).toBe("/question/new");
  expect(searchOf(opened)).toMatchObject({ dashboard: DASHBOARD_ID, owned: OWNED });
};

/** Chooses a table where data is chosen; a saved question may have the same name. */
async function chooseTable({ user }: Pick<Opened, "user">, name: string) {
  const table = await waitFor(() => {
    const found = screen
      .getAllByRole("option", { name: new RegExp(`^${name}`) })
      .find((option) => option.querySelector(".lucide-table-2"));
    if (!found) throw new Error(`There is no table called ${name} to choose yet.`);
    return found;
  });
  await user.click(table);
}

/** The page's title is the one of the dashboard's questions that Apply changes. */
async function saysWhatItChanges() {
  await screen.findByRole("button", { name: "Apply to dashboard" });
  expect(screen.getByRole("heading", { level: 1, name: "By status" })).toBeDefined();
}

/** Starts over from the question's own sentence, and chooses Customers in its place. */
async function startOver(opened: Opened) {
  const { user } = opened;
  await user.click(await screen.findByRole("button", { name: "Data: Orders" }));
  await user.click(await screen.findByRole("button", { name: "Start over with other data" }));
  // The question is gone from the address, and with it the list its sentence had open.
  await waitFor(() => expect(searchOf(opened).q).toBeUndefined());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await chooseTable(opened, "Customers");
  await screen.findByRole("button", { name: "Data: Customers" });
}

/** Applies it: back on the dashboard, still being edited, on the card it had. */
async function apply({ api, app, user }: Opened) {
  await user.click(await screen.findByRole("button", { name: "Apply to dashboard" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Apply to dashboard" }));
  expect((dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
    "By status",
  );
  await user.click(dialog.getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
  );
  await screen.findByRole("region", { name: "By status" });
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Edit" });
  const sent = api.saves.at(-1);
  expect(sent?.cards).toMatchObject([{ id: CARD, questionId: OWNED }]);
  expect(sent?.questions).toMatchObject([{ id: OWNED, revision: 2 }]);
  return sent?.questions?.[0]?.query;
}

describe("a question built for a dashboard stays the dashboard's", () => {
  it("through starting over with other data", async () => {
    const opened = await changing();
    await saysWhatItChanges();
    await startOver(opened);
    staysIts(opened);
    await saysWhatItChanges();
    expect(await apply(opened)).toMatchObject({ source: { type: "table", table: "customers" } });
  });

  it("through a new one starting over", async () => {
    const opened = await changing();
    const { api, user } = opened;
    await user.click(screen.getByRole("button", { name: "Back to the dashboard" }));
    await user.click(await screen.findByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await chooseTable(opened, "Orders");
    await startOver(opened);
    expect(searchOf(opened).dashboard).toBe(DASHBOARD_ID);
    // A new one, not a change of the one the dashboard has.
    expect(searchOf(opened).owned).toBeUndefined();
    expect(screen.getByRole("heading", { level: 1, name: "New question" })).toBeDefined();
    await user.click(await screen.findByRole("button", { name: "Add to dashboard" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add to dashboard" }));
    await user.clear(dialog.getByRole("textbox", { name: "Name" }));
    await user.type(dialog.getByRole("textbox", { name: "Name" }), "Everyone");
    await user.click(dialog.getByRole("button", { name: "Add" }));
    expect(await screen.findByRole("region", { name: "Everyone" })).toBeDefined();
    expect(screen.getByRole("region", { name: "By status" })).toBeDefined();
    expect(api.saves).toHaveLength(0);
  });

  it("through editing it as SQL", async () => {
    const opened = await changing();
    const { api, user } = opened;
    api.statement = { text: 'SELECT "status" FROM "orders"', params: [] };
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "View the SQL" }));
    const dialog = within(await screen.findByRole("dialog", { name: "SQL" }));
    await user.click(await dialog.findByRole("button", { name: "Edit as SQL" }));
    const view = await sqlEditor();
    expect(view.state.doc.toString()).toBe('SELECT "status" FROM "orders"');
    staysIts(opened);
    // The SQL page has the question's name as its heading.
    expect(screen.getByRole("heading", { name: "By status" })).toBeDefined();
    expect(await apply(opened)).toMatchObject({
      type: "native",
      text: 'SELECT "status" FROM "orders"',
    });
  });

  it("through a drill into its answer", async () => {
    const opened = await changing();
    const { user } = opened;
    const answer = await screen.findByRole("region", { name: "Answer" });
    const cell = await waitFor(() => {
      const found = [...answer.querySelectorAll<HTMLElement>("[role=gridcell]")].find(
        (each) => each.textContent === "40",
      );
      if (!found) throw new Error("The answer is not drawn yet.");
      return found;
    });
    await user.click(cell);
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    await user.click(within(menu).getByRole("menuitem", { name: "See these Orders" }));
    await screen.findByRole("button", { name: /^Filter: Status/ });
    staysIts(opened);
    await saysWhatItChanges();
    expect(await apply(opened)).toMatchObject({
      source: { type: "table", table: "orders" },
      stages: [{ filters: [expect.anything()] }],
    });
  });

  it("when this tab no longer keeps the question being built", async () => {
    const opened = await changing();
    const { app, user } = opened;
    const { q } = searchOf(opened);
    await user.click(screen.getByRole("button", { name: "Back to the dashboard" }));
    await screen.findByRole("region", { name: "By status" });
    // The same session's address, of a draft it does not keep.
    await act(() =>
      app.router.navigate({
        to: "/question/new",
        search: { q: `${q}gone`, dashboard: DASHBOARD_ID, owned: OWNED },
      }),
    );
    await user.click(await screen.findByRole("link", { name: "Start a new question" }));
    await chooseTable(opened, "Customers");
    await screen.findByRole("button", { name: "Data: Customers" });
    staysIts(opened);
  });
});

it.each([
  ["is offered", true],
  ["is not offered where the person has no data to ask of", false],
])("a new question %s in Add", async (_, any) => {
  const api = new FakeDashboardApi();
  api.anyToAsk = any;
  openDashboard(api);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Nothing here yet." });
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.click(await screen.findByRole("button", { name: "Add" }));
  await screen.findByRole("menuitem", { name: "Saved question" });
  await waitFor(() =>
    expect(screen.queryByRole("menuitem", { name: "New question" }) !== null).toBe(any),
  );
});

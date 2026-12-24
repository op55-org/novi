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
  await user.click(screen.getByRole("button", { name: "Options for By status" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit question" }));
  await screen.findByRole("button", { name: "Data: Orders" }, { timeout: 5000 });
  return { api, app, user };
}

type Opened = Awaited<ReturnType<typeof changing>>;

/** The address says the question is the dashboard's own. */
const staysIts = ({ app }: Opened) => {
  expect(app.router.state.location.pathname).toBe("/question/new");
  expect(app.router.state.location.search).toMatchObject({
    dashboard: DASHBOARD_ID,
    owned: OWNED,
  });
};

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
    const { user } = opened;
    await user.click(screen.getByRole("button", { name: "Data: Orders" }));
    await user.click(await screen.findByRole("button", { name: "Start over with other data" }));
    const customers = await screen.findByRole("option", { name: /^Customers/ });
    staysIts(opened);
    expect(opened.app.router.state.location.search).not.toHaveProperty("q");
    await user.click(customers);
    await screen.findByRole("button", { name: "Data: Customers" });
    staysIts(opened);
    expect(await apply(opened)).toMatchObject({ source: { type: "table", table: "customers" } });
  });

  it("through a new one starting over", async () => {
    const opened = await changing();
    const { api, app, user } = opened;
    await user.click(screen.getByRole("button", { name: "Back to the dashboard" }));
    await user.click(await screen.findByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await user.click(await screen.findByRole("option", { name: /^Orders/ }));
    await user.click(await screen.findByRole("button", { name: "Data: Orders" }));
    await user.click(await screen.findByRole("button", { name: "Start over with other data" }));
    await user.click(await screen.findByRole("option", { name: /^Customers/ }));
    await screen.findByRole("button", { name: "Data: Customers" });
    expect(app.router.state.location.search).toMatchObject({ dashboard: DASHBOARD_ID });
    // A new one, not a change of the one the dashboard has.
    expect(app.router.state.location.search).not.toHaveProperty("owned");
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
    expect(screen.getByRole("button", { name: "Apply to dashboard" })).toBeDefined();
  });

  it("when this tab no longer keeps the question being built", async () => {
    const opened = await changing();
    const { app, user } = opened;
    const { q } = app.router.state.location.search as { q?: string };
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
    await user.click(await screen.findByRole("option", { name: /^Customers/ }));
    await screen.findByRole("button", { name: "Data: Customers" });
    staysIts(opened);
  });
});

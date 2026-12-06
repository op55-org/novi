import type { OwnedQuestion, StructuredQuery } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { returnQuestion } from "../../src/features/dashboards/stash.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Questions that belong to a dashboard travel in its draft: built on the
 * question page and brought back to the draft, changed there the same way,
 * saved by the dashboard's Save, and discarded with its draft. Nothing is
 * saved on the way.
 */

const OWNED = "0193b000-0000-7000-8000-0000000e0001";
const OWNED_CARD = "0193b000-0000-7000-8000-0000000e0002";

const weekly: OwnedQuestion = {
  id: OWNED,
  name: "Weekly orders",
  description: null,
  query: QUESTIONS.orders.question.query,
  visualization: { type: "auto", settings: {} },
  revision: 3,
};

function shop(withOwned: boolean) {
  const api = new FakeDashboardApi();
  api.answer = () => QUESTIONS.orders.answer(5);
  if (withOwned) {
    const stored = ownedQuestion(weekly, 3);
    api.questions.set(OWNED, stored);
    api.board = dashboard({
      cards: [
        questionCard(
          shownOf(stored),
          { x: 0, y: 0, w: 6, h: 4 },
          { id: OWNED_CARD, questionId: OWNED },
        ),
      ],
      questions: [weekly],
    });
  } else {
    api.board = dashboard({
      cards: [
        questionCard(
          shownOf(QUESTIONS.orders.question),
          { x: 0, y: 0, w: 6, h: 4 },
          { questionId: QUESTIONS.orders.question.id },
        ),
      ],
    });
  }
  return api;
}

async function editing(api: FakeDashboardApi, first: string) {
  const app = openDashboard(api);
  await screen.findByRole("region", { name: first });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  return { ...app, app, user };
}

const creates = (api: FakeDashboardApi) => api.callsTo("POST", /^\/api\/v1\/questions$/);

describe("a question built for the dashboard", () => {
  useBoxes(1200, 800);

  it("comes back to the draft, runs as composed, and is made by the dashboard's save", async () => {
    const api = shop(false);
    const { app, user } = await editing(api, "Orders");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    // The table is chosen: the question page opens on its rows.
    await act(() =>
      app.router.navigate({
        to: "/question/new",
        search: {
          ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
          dashboard: DASHBOARD_ID,
        },
      }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Add to dashboard" }, { timeout: 5000 }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Add to dashboard" });
    await user.clear(within(dialog).getByRole("textbox", { name: "Name" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Every order");
    const ranBefore = api.queryRuns.length;
    await user.click(within(dialog).getByRole("button", { name: "Add" }));

    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    expect(await screen.findByRole("region", { name: "Every order" })).toBeDefined();
    // Still being edited; nothing saved, and the new card answers with its query.
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();
    expect(creates(api)).toHaveLength(0);
    expect(api.saves).toHaveLength(0);
    await waitFor(() => expect(api.queryRuns.length).toBeGreaterThan(ranBefore));
    expect(api.queryRuns.at(-1)).toMatchObject({
      type: "structured",
      source: { type: "table", table: "orders" },
    });

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const sent = api.saves.at(-1);
    const made = sent?.questions?.[0];
    expect(sent?.questions).toHaveLength(1);
    expect(made).toMatchObject({ name: "Every order", query: { source: { table: "orders" } } });
    expect(made).not.toHaveProperty("revision");
    expect(
      sent?.cards.some((each) => each.kind === "question" && each.questionId === made?.id),
    ).toBe(true);
    expect(api.questions.get(made?.id ?? "")).toMatchObject({ dashboardId: DASHBOARD_ID });
    expect(creates(api)).toHaveLength(0);
  });

  it("is discarded with the draft", async () => {
    const api = shop(false);
    const { app, user } = await editing(api, "Orders");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await act(() =>
      app.router.navigate({
        to: "/question/new",
        search: {
          ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
          dashboard: DASHBOARD_ID,
        },
      }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Add to dashboard" }, { timeout: 5000 }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Add to dashboard" });
    await user.clear(within(dialog).getByRole("textbox", { name: "Name" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Every order");
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    await screen.findByRole("region", { name: "Every order" });

    await user.click(screen.getByRole("button", { name: "Discard" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("region", { name: "Every order" })).toBeNull();
    expect(api.saves).toHaveLength(0);
    expect(creates(api)).toHaveLength(0);
  });
});

describe("one of the dashboard's own questions", () => {
  useBoxes(1200, 800);

  async function changeOnQuestionPage(api: FakeDashboardApi) {
    const { app, user } = await editing(api, "Weekly orders");
    await user.click(screen.getByRole("button", { name: "Options for Weekly orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    expect(app.router.state.location.search).toMatchObject({
      dashboard: DASHBOARD_ID,
      owned: OWNED,
    });
    await user.click(
      await screen.findByRole("button", { name: "Apply to dashboard" }, { timeout: 5000 }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Apply to dashboard" });
    const name = within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    // It starts as the draft has it.
    expect(name.value).toBe("Weekly orders");
    await user.clear(name);
    await user.type(name, "Orders this week");
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    expect(await screen.findByRole("region", { name: "Orders this week" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();
    return { app, user };
  }

  it("changes on its cards, and the dashboard's save changes it at the revision read", async () => {
    const api = shop(true);
    const { user } = await changeOnQuestionPage(api);
    expect(api.saves).toHaveLength(0);
    expect(api.questions.get(OWNED)?.name).toBe("Weekly orders");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.questions).toEqual([
      { ...weekly, name: "Orders this week", revision: 3 },
    ]);
    expect(api.questions.get(OWNED)).toMatchObject({ name: "Orders this week", revision: 4 });
    expect(creates(api)).toHaveLength(0);
  });

  it("is put back as it was when the draft is discarded", async () => {
    const api = shop(true);
    const { user } = await changeOnQuestionPage(api);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("region", { name: "Weekly orders" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Orders this week" })).toBeNull();
    expect(api.saves).toHaveLength(0);
    expect(api.questions.get(OWNED)).toMatchObject({ name: "Weekly orders", revision: 3 });
  });

  it("goes to the trash when the save no longer shows it", async () => {
    const api = shop(true);
    const { user } = await editing(api, "Weekly orders");
    await user.click(screen.getByRole("button", { name: "Options for Weekly orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.questions).toEqual([]);
    expect(api.questions.get(OWNED)?.archived).toBe(true);
  });

  it("answers with its query while the draft has changed it, and with the card's once saved", async () => {
    const api = shop(true);
    const query = weekly.query as StructuredQuery;
    const changed: StructuredQuery = { ...query, stages: [{ limit: 10 }] };
    const { router, keep, user } = await editing(api, "Weekly orders");
    // Back from the question page with its query changed.
    const { revision: _revision, ...asBuilt } = weekly;
    returnQuestion(keep, DASHBOARD_ID, {
      question: { ...asBuilt, query: changed },
      resultColumns: [],
    });
    await act(() =>
      router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { add: OWNED },
      }),
    );
    await waitFor(() => expect(api.queryRuns).toEqual([changed]));
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();

    const runs = api.runs.length;
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.questions).toEqual([{ ...weekly, query: changed }]);
    // Saved, the card runs as the dashboard's again.
    await waitFor(() => expect(api.runs.length).toBeGreaterThan(runs));
    expect(api.runs.at(-1)?.cardIds).toEqual([OWNED_CARD]);
    expect(api.queryRuns).toHaveLength(1);
  });
});

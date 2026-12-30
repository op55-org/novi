import { datasourceRoutes, type NativeQuery, type OwnedQuestion } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { returnQuestion } from "../../src/features/dashboards/stash.ts";
import { refuse } from "../admin/harness.tsx";
import { DATASOURCE, datasource } from "../questions/fixtures.tsx";
import { change, holdSelectionChange, sqlEditor } from "../questions/sql-editor.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A question written in SQL on a dashboard is changed there: opened from
 * its card in the SQL editor, brought back to the draft, and saved with
 * the dashboard. Who may change the dashboard but not write SQL on the
 * question's source is told why it cannot be opened, and goes on with the
 * card.
 */

useBoxes(1200, 800);
beforeEach(holdSelectionChange);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OWNED = "0193b000-0000-7000-8000-0000000e0011";
const CARD = "0193b000-0000-7000-8000-0000000e0012";
const status = parameter("Status", "text", { id: "status" });
const region = parameter("Region", "text", { id: "region" });
const TEXT = "SELECT count(*) AS n FROM orders WHERE status = {{status}} AND region = {{region}}";

const query: NativeQuery = {
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: DATASOURCE,
  text: TEXT,
  tags: [
    { name: "status", kind: "value", type: "text", default: "paid" },
    { name: "region", kind: "value", type: "text", default: "EU" },
  ],
};

const written: OwnedQuestion = {
  id: OWNED,
  name: "Paid orders",
  description: null,
  query,
  visualization: { type: "auto", settings: {} },
  revision: 3,
};

/** A dashboard with a question of its own in SQL, wired to both its filters. */
function shop(canWriteNative = true) {
  const api = new FakeDashboardApi();
  api.answer = () => QUESTIONS.orders.answer(5);
  api.answerQuery = () => QUESTIONS.orders.answer(7);
  api.datasource = {
    ...datasource,
    access: { sourceLevel: "query", canQuery: true, canWriteNative },
  };
  const stored = ownedQuestion(written, 3);
  api.questions.set(OWNED, stored);
  api.board = dashboard({
    parameters: [status, region],
    cards: [
      questionCard(
        shownOf(stored),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          id: CARD,
          questionId: OWNED,
          wiring: [
            { parameterId: status.id, target: { type: "tag", name: "status" } },
            { parameterId: region.id, target: { type: "tag", name: "region" } },
          ],
        },
      ),
    ],
    questions: [written],
  });
  return api;
}

async function editing(api: FakeDashboardApi) {
  const app = openDashboard(api);
  await screen.findByRole("region", { name: "Paid orders" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  // The editor's grid is loaded when editing starts, and draws the cards anew.
  await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
  return { app, user };
}

const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Options for Paid orders" }));
  return screen.findByRole("menu");
};
const save = () => screen.getByRole("button", { name: "Save" });
const HELD_BACK = "Editing this question needs permission to write SQL on Sample data.";

/** What Apply says of the filters that go. */
const stops = (filters: string) =>
  `${filters} will stop filtering this question: the variable or column is gone, or is of another type.`;

/** Opens the question from its card, in the SQL editor. */
const inSql = async (user: ReturnType<typeof userEvent.setup>) => {
  await openMenu(user);
  await user.click(await screen.findByRole("menuitem", { name: "Edit question" }));
  return sqlEditor();
};
const applying = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "Apply to dashboard" }));
  return within(await screen.findByRole("dialog", { name: "Apply to dashboard" }));
};

describe("a question written in SQL on a dashboard", () => {
  it("opens in the SQL editor from its card, comes back to it, and is saved with the dashboard", async () => {
    const api = shop();
    const { app, user } = await editing(api);
    await openMenu(user);
    await user.click(await screen.findByRole("menuitem", { name: "Edit question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    expect(app.router.state.location.search).toMatchObject({
      mode: "sql",
      dashboard: DASHBOARD_ID,
      owned: OWNED,
    });
    const view = await sqlEditor();
    expect(view.state.doc.toString()).toBe(TEXT);
    // It is called what the dashboard calls it.
    expect(screen.getByRole("heading", { level: 1, name: "Paid orders" })).toBeDefined();

    // The region's variable goes; the status's stays.
    act(() => change(view, " AND region = {{region}}", ""));
    await user.click(await screen.findByRole("button", { name: "Apply to dashboard" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Apply to dashboard" }));
    expect(dialog.getByText(stops("“Region”"))).toBeDefined();
    expect((dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Paid orders",
    );
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    const card = await screen.findByRole("region", { name: "Paid orders" });
    // The draft runs it as changed; nothing is saved until the dashboard is.
    await waitFor(() => expect(within(card).getByText("7")).toBeDefined());
    expect(api.queryRuns.at(-1)).toMatchObject({
      text: "SELECT count(*) AS n FROM orders WHERE status = {{status}}",
    });
    expect(api.saves).toHaveLength(0);

    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    const sent = api.saves.at(-1);
    expect(sent?.questions).toEqual([
      {
        ...written,
        query: {
          ...query,
          text: "SELECT count(*) AS n FROM orders WHERE status = {{status}}",
          tags: [query.tags[0]],
        },
      },
    ]);
    // The filter whose variable is still there is kept; the other's went with it.
    expect(sent?.cards).toMatchObject([
      {
        id: CARD,
        questionId: OWNED,
        wiring: [{ parameterId: status.id, target: { type: "tag", name: "status" } }],
      },
    ]);
    expect(api.questions.get(OWNED)?.revision).toBe(4);
  });

  it("starts with the value given to a variable that is new, as Apply says", async () => {
    const api = shop();
    const { user } = await editing(api);
    const view = await inSql(user);
    act(() => change(view, "{{region}}", "{{region}} AND area = {{area}}"));
    await user.click(await screen.findByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Area" });
    await user.keyboard("North{Enter}");
    const dialog = await applying(user);
    // Those it had start with what they started with.
    expect(dialog.getAllByRole("checkbox")).toEqual([
      dialog.getByRole("checkbox", { name: "Area starts as North" }),
    ]);
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await screen.findByRole("region", { name: "Paid orders" });
    await user.click(save());
    await waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]?.questions?.[0]?.query).toMatchObject({
      tags: [...query.tags, { name: "area", default: "North" }],
    });
  });

  it("has a variable's default and its filter again once its name is back", async () => {
    const api = shop();
    const { user } = await editing(api);
    const view = await inSql(user);
    const named = (label: string) =>
      within(screen.getByRole("list", { name: "Variables" })).findByText(label);
    // Each reaches the draft before the next, as it does when the editor is left between them.
    const rename = (from: string, to: string) => {
      act(() => change(view, `{{${from}}}`, `{{${to}}}`));
      fireEvent.blur(view.contentDOM);
    };
    rename("region", "area");
    expect(await named("Area")).toBeDefined();
    rename("area", "region");
    expect(await named("Region")).toBeDefined();
    const dialog = await applying(user);
    expect(dialog.queryByText(/will stop filtering/)).toBeNull();
    const name = dialog.getByRole("textbox", { name: "Name" });
    await user.type(name, " again");
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await screen.findByRole("region", { name: "Paid orders again" });
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.questions).toMatchObject([{ query: { tags: query.tags } }]);
    expect(api.saves.at(-1)?.cards).toMatchObject([
      { wiring: [{ parameterId: status.id }, { parameterId: region.id }] },
    ]);
  });

  it("says as it is applied which filter a variable of another type takes no more", async () => {
    const api = shop();
    const { user } = await editing(api);
    await inSql(user);
    const variables = within(screen.getByRole("list", { name: "Variables" }));
    await user.click(variables.getByRole("button", { name: /^Status/ }));
    await user.click(screen.getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Number" }));
    const dialog = await applying(user);
    expect(dialog.getByText(stops("“Status”"))).toBeDefined();
    await user.click(dialog.getByRole("button", { name: "Apply" }));
    await screen.findByRole("region", { name: "Paid orders" });
    await user.click(await screen.findByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.cards).toMatchObject([{ wiring: [{ parameterId: region.id }] }]);
  });

  it("says in a line why it cannot be opened by someone who may not write SQL on its source", async () => {
    const api = shop(false);
    const { app, user } = await editing(api);
    const menu = await openMenu(user);
    expect(await within(menu).findByText(HELD_BACK)).toBeDefined();
    expect(within(menu).queryByRole("menuitem", { name: "Edit question" })).toBeNull();
    // What the card does is theirs as before.
    await user.click(within(menu).getByRole("menuitem", { name: "Change title" }));
    const title = await screen.findByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Paid{Enter}");
    const card = await screen.findByRole("region", { name: "Paid" });
    card.focus();
    await user.keyboard("{ArrowRight}");
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)).toMatchObject({
      cards: [{ id: CARD, x: 1, w: 6, h: 5, overrides: { title: "Paid" } }],
      questions: [{ id: OWNED, revision: 3 }],
    });
    // The question itself is as it was.
    expect(api.questions.get(OWNED)?.revision).toBe(3);
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it.each([
    [true, "Edit question"],
    [false, HELD_BACK],
  ])("offers no edit while it is asked whether they may (%s)", async (may, then) => {
    const api = shop(may);
    api.sourcesGate.close();
    const { user } = await editing(api);
    const menu = await openMenu(user);
    expect(within(menu).getByText("Checking whether you can edit this question…")).toBeDefined();
    expect(within(menu).queryByText("Edit question")).toBeNull();
    api.sourcesGate.release();
    expect(await within(menu).findByText(then)).toBeDefined();
    expect(within(menu).queryByText(/^Checking/)).toBeNull();
  });

  it("offers no edit where that could not be asked, and asks again when told to", async () => {
    const api = shop();
    api.refuseSources = refuse(500, "internal", "Something went wrong.");
    const { user } = await editing(api);
    const menu = await openMenu(user);
    expect(
      await within(menu).findByText("Novi could not check whether you can edit this question."),
    ).toBeDefined();
    expect(within(menu).queryByText("Edit question")).toBeNull();
    api.refuseSources = null;
    await user.click(within(menu).getByRole("menuitem", { name: "Check again" }));
    await openMenu(user);
    expect(await screen.findByRole("menuitem", { name: "Edit question" })).toBeDefined();
  });

  it.each([
    ["is refused", refuse(403, "forbidden", "You do not have access to that.")],
    ["fails", refuse(500, "internal", "Something went wrong.")],
  ])("keeps no yes from before while it is asked again, nor once that %s", async (_how, answer) => {
    const api = shop();
    const { app, user } = await editing(api);
    const menu = await openMenu(user);
    expect(await within(menu).findByRole("menuitem", { name: "Edit question" })).toBeDefined();

    api.sourcesGate.close();
    api.refuseSources = answer;
    act(() => {
      void app.queryClient.invalidateQueries({ queryKey: apiKey(datasourceRoutes.list) });
    });
    expect(
      await within(menu).findByText("Checking whether you can edit this question…"),
    ).toBeDefined();
    expect(within(menu).queryByText("Edit question")).toBeNull();
    api.sourcesGate.release();
    expect(
      await within(menu).findByText("Novi could not check whether you can edit this question."),
    ).toBeDefined();
    expect(within(menu).queryByText("Edit question")).toBeNull();

    api.refuseSources = null;
    await user.click(within(menu).getByRole("menuitem", { name: "Check again" }));
    await openMenu(user);
    expect(await screen.findByRole("menuitem", { name: "Edit question" })).toBeDefined();
  });

  it("can be taken off the dashboard by someone who may not write SQL on its source", async () => {
    const api = shop(false);
    const { user } = await editing(api);
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Paid orders" })).toBeNull());
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.cards).toEqual([]);
    expect(api.questions.get(OWNED)?.archived).toBe(true);
  });

  it.each([
    [true, "Edit question"],
    [false, "Show it"],
    ["not known yet", "Show it"],
  ])("refused by a save, is led back to (may write SQL: %s) by “%s”", async (may, way) => {
    const api = shop(may !== false);
    if (may === "not known yet") api.sourcesGate.close();
    const { app, user } = await editing(api);
    // Kept by a page that did not check it.
    returnQuestion(app.keep, DASHBOARD_ID, {
      question: {
        id: OWNED,
        name: "Paid orders",
        description: "d".repeat(10_001),
        query,
        visualization: written.visualization,
      },
      resultColumns: [],
    });
    await act(() =>
      app.router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { "~built": OWNED },
      }),
    );
    await waitFor(() => expect(save().hasAttribute("disabled")).toBe(false));
    await user.click(save());
    await screen.findByText("Novi could not save “Paid orders”");
    await user.click(screen.getByRole("button", { name: way }));
    if (may === true) {
      expect((await sqlEditor()).state.doc.toString()).toBe(TEXT);
      expect(app.router.state.location.search).toMatchObject({ mode: "sql", owned: OWNED });
    } else {
      expect(screen.queryByRole("button", { name: "Edit question" })).toBeNull();
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
    }
  });
});

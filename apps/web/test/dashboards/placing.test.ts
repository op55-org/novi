import type { Question } from "@novi/core";
import { dashboardRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { returnQuestion } from "../../src/features/dashboards/stash.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { me, refuse } from "../admin/harness.tsx";
import { PASSWORD } from "../people.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, id, questionCard, textCard } from "./fixtures.ts";
import {
  FakeDashboardApi,
  Gate,
  openDashboard,
  QUESTIONS,
  question,
  questionReads,
  shownOf,
} from "./harness.tsx";

/**
 * What a person confirmed for a dashboard is part of its draft at once: a
 * save waits for it, a failure keeps it to try again, discarding and
 * leaving end it, and it is placed on the dashboard as the dashboard is by
 * then, wherever the address went meanwhile.
 */

useBoxes(1280, 800);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const save = () => screen.getByRole("button", { name: "Save" });
const saveDisabled = () => save().hasAttribute("disabled");
const nameField = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
const ORDERS = QUESTIONS.orders.question;

/** An editor on two tabs, the first with a note and a card of orders. */
async function edit(fresh: boolean) {
  const api = new FakeDashboardApi();
  // The questions made here run as orders does, so the cards placed have an answer to show.
  api.answer = () => QUESTIONS.orders.answer(1);
  const key = fresh ? id() : DASHBOARD_ID;
  const first = id();
  const second = id();
  const ordersCard = id();
  const content = {
    name: "Shop",
    tabs: [
      { id: first, name: "Summary" },
      { id: second, name: "Detail" },
    ],
    cards: [
      textCard("Hours", { x: 0, y: 0, w: 8, h: 4, tabId: first }),
      questionCard(
        shownOf(ORDERS),
        { x: 8, y: 0, w: 8, h: 4, tabId: first },
        { id: ordersCard, questionId: ORDERS.id },
      ),
    ],
  };
  if (fresh) {
    api.drafts.set(key, {
      kind: "dashboard",
      id: key,
      ...content,
      description: null,
      collectionId: dashboard().collectionId,
      parameters: [],
      replaces: null,
      questions: [],
      expiresAt: "2027-12-31T00:00:00.000Z",
    });
  } else api.board = dashboard(content);
  const app = openDashboard(api, fresh ? `/drafts/${key}` : `/dashboard/${key}`);
  const user = userEvent.setup();
  if (fresh) {
    const start = within(await screen.findByRole("dialog", { name: "New dashboard" }));
    await user.click(start.getByRole("button", { name: "Open editor" }));
  } else {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    // There is something else to save before the question arrives.
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " updated");
  }
  await screen.findByRole("region", { name: "Orders" });
  const writes = () =>
    fresh ? api.callsTo("POST", /\/dashboards$/) : api.callsTo("PUT", /\/dashboards\/[^/]+$/);
  return { api, app, user, key, first, second, ordersCard, writes, fresh };
}
type Edit = Awaited<ReturnType<typeof edit>>;

/** A saved question whose read waits for what is returned; `failure` answers it instead. */
function held(api: FakeDashboardApi, name = "Revenue"): { made: Question; gate: Gate } {
  const made = question(id(), name, ORDERS.query);
  const gate = new Gate();
  gate.close();
  api.questions.set(made.id, made);
  api.inputs.set(made.id, { gate, failure: null });
  return { made, gate };
}

/** Confirms saved questions in the list "Add" opens. */
async function addSaved({ user }: Edit, ...names: string[]) {
  await user.click(screen.getByRole("button", { name: "Add" }));
  await user.click(await screen.findByRole("menuitem", { name: "Saved question" }));
  const picker = within(await screen.findByRole("dialog", { name: "Add a question" }));
  for (const name of names)
    await user.click(await picker.findByRole("option", { name: new RegExp(name) }));
  await user.click(picker.getByRole("button", { name: `Add ${names.length}` }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

/** Confirms another question for the card of orders. */
async function replaceOrders({ user }: Edit, name: string) {
  await user.click(screen.getByRole("button", { name: "Options for Orders" }));
  await user.click(await screen.findByRole("menuitem", { name: "Replace question" }));
  const picker = within(await screen.findByRole("dialog", { name: "Replace question" }));
  await user.click(await picker.findByRole("option", { name: new RegExp(name) }));
}

/** The requests that read a question, alone or with others. */
const readsOf = (api: FakeDashboardApi, made: { id: string }) =>
  questionReads(api).filter((ids) => ids.includes(made.id));

const UNAVAILABLE = refuse(503, "unavailable", "Novi's server is restarting. Try again.");
const NO_ACCESS = refuse(403, "forbidden", "You do not have access to its data.");

for (const fresh of [true, false])
  describe(fresh ? "a new dashboard" : "a saved dashboard", () => {
    it.each(fresh ? ["an addition"] : ["an addition", "a replacement"])(
      "holds Save for %s until it is placed",
      async (what) => {
        const state = await edit(fresh);
        const { api, user, writes, ordersCard } = state;
        const { made, gate } = held(api);
        try {
          if (what === "an addition") await addSaved(state, "Revenue");
          else await replaceOrders(state, "Revenue");
          await waitFor(() => expect(readsOf(api, made)).not.toHaveLength(0));
          expect(saveDisabled()).toBe(true);
          expect(screen.getByText(/Adding the question/)).toBeDefined();
          await user.click(save());
          expect(writes()).toHaveLength(0);
        } finally {
          gate.release();
        }
        await screen.findByRole("region", { name: "Revenue" });
        expect(screen.queryByText(/Adding the question/)).toBeNull();
        await user.click(save());
        await screen.findByRole("button", { name: "Edit" });
        expect(writes()).toHaveLength(1);
        const saved = api.board.cards.filter(
          (card) => card.kind === "question" && card.questionId === made.id,
        );
        expect(saved).toHaveLength(1);
        if (what === "a replacement") expect(saved[0]?.id).toBe(ordersCard);
      },
    );

    it("keeps one confirmed while a save is on its way, for the next save", async () => {
      const state = await edit(fresh);
      const { api, user } = state;
      const { made, gate } = held(api);
      api.savesGate.close();
      try {
        await user.click(save());
        await addSaved(state, "Revenue");
      } finally {
        api.savesGate.release();
      }
      try {
        await waitFor(() => expect(api.saves).toHaveLength(1));
        // The answer came: the question still waits, and the page is still its editor.
        await waitFor(() => expect(saveDisabled()).toBe(true));
        expect(screen.getByText(/Adding the question/)).toBeDefined();
      } finally {
        gate.release();
      }
      await screen.findByRole("region", { name: "Revenue" });
      await waitFor(() => expect(saveDisabled()).toBe(false));
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.saves).toHaveLength(2);
      expect(api.board.cards).toContainEqual(expect.objectContaining({ questionId: made.id }));
    });

    it("holds the question built for it when only the address's search changes", async () => {
      const state = await edit(fresh);
      const { api, app, user, key, writes, second } = state;
      await user.click(screen.getByRole("tab", { name: "Detail" }));
      await screen.findByRole("tab", { name: "Detail", selected: true });
      await user.click(screen.getByRole("button", { name: "Add" }));
      await user.click(await screen.findByRole("menuitem", { name: "New question" }));
      await screen.findByRole("heading", { name: "New question", level: 1 });
      const owned = id();
      returnQuestion(app.keep, key, {
        question: {
          id: owned,
          name: "Every order",
          description: null,
          query: ORDERS.query,
          visualization: { type: "auto", settings: {} },
        },
        resultColumns: [],
      });
      const to = fresh ? "/drafts/$id" : "/dashboard/$id";
      api.fieldReadsGate.close();
      // Read anew, so the question waits for its fields.
      app.queryClient.removeQueries({ queryKey: ["api"] });
      try {
        await act(() =>
          app.router.navigate({ to, params: { id: key }, search: { "~built": owned } }),
        );
        await screen.findByText(/Adding the question/);
        await act(() => app.router.navigate({ to, params: { id: key }, search: {} }));
        expect(saveDisabled()).toBe(true);
        // Back and forward to the address that names it asks for it once.
        await act(() =>
          app.router.navigate({ to, params: { id: key }, search: { "~built": owned } }),
        );
        await user.click(save());
        expect(writes()).toHaveLength(0);
      } finally {
        api.fieldReadsGate.release();
      }
      await waitFor(() => expect(saveDisabled()).toBe(false));
      expect(app.router.state.location.search["~built"]).toBeUndefined();
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(
        api.board.cards.filter((card) => card.kind === "question" && card.questionId === owned),
      ).toMatchObject([{ tabId: second }]);
    });

    // What is chosen is read and placed the same way on either: a new one was asked above what
    // saving it and its own address make different.
    if (fresh) return;

    it("keeps a choice that could not be read, by name, to try again", async () => {
      const state = await edit(fresh);
      const { api, user } = state;
      const { made, gate } = held(api);
      api.inputs.set(made.id, { gate, failure: UNAVAILABLE });
      gate.release();
      await addSaved(state, "Revenue");
      await screen.findByText("Novi could not add Revenue");
      expect(screen.getByText("Novi's server is restarting. Try again.")).toBeDefined();
      expect(saveDisabled()).toBe(true);
      api.inputs.delete(made.id);
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("region", { name: "Revenue" });
      expect(screen.queryByText("Novi could not add Revenue")).toBeNull();
      expect(saveDisabled()).toBe(false);
    });

    it("gives Save back when a choice that cannot be read is left out", async () => {
      const state = await edit(fresh);
      const { api, user } = state;
      const { made, gate } = held(api);
      api.inputs.set(made.id, { gate, failure: UNAVAILABLE });
      gate.release();
      await replaceOrders(state, "Revenue");
      await screen.findByText("Novi could not add Revenue");
      await user.click(screen.getByRole("button", { name: "Leave it out" }));
      expect(screen.queryByText("Novi could not add Revenue")).toBeNull();
      expect(screen.getByRole("region", { name: "Orders" })).toBeDefined();
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.cards).toHaveLength(2);
    });

    it("places what can be read of several, in one step of undo, and keeps the rest", async () => {
      const state = await edit(fresh);
      const { api, user } = state;
      const names = ["Revenue", "Refunds", "Margin"];
      const made = names.map((name) => question(id(), name, ORDERS.query));
      for (const each of made) api.questions.set(each.id, each);
      const [, refunds] = made;
      if (!refunds) throw new Error("Three questions were made.");
      // Read together, one refused is the only one that fails.
      api.inputs.set(refunds.id, { gate: new Gate(), failure: NO_ACCESS });
      await addSaved(state, "Revenue", "Refunds", "Margin");
      await screen.findByRole("region", { name: "Margin" });
      expect(screen.getByRole("region", { name: "Revenue" })).toBeDefined();
      expect(screen.getByText("Novi could not add Refunds")).toBeDefined();
      expect(saveDisabled()).toBe(true);
      await user.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.queryByRole("region", { name: "Margin" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
      // What still waits is not undone with them.
      expect(screen.getByText("Novi could not add Refunds")).toBeDefined();
      await user.click(screen.getByRole("button", { name: "Redo" }));
      api.inputs.delete(refunds.id);
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("region", { name: "Refunds" });
      expect(saveDisabled()).toBe(false);
    });

    it("places it on the tab it was chosen on, wired to a filter added while it was read", async () => {
      const state = await edit(fresh);
      const { api, user, first } = state;
      const { made, gate } = held(api);
      try {
        await addSaved(state, "Revenue");
        await user.click(await screen.findByRole("button", { name: "Add a filter" }));
        await user.click(await screen.findByRole("menuitem", { name: "Date range" }));
        const drawer = await screen.findByRole("dialog", { name: "Created at" });
        await user.click(within(drawer).getByRole("button", { name: "Close" }));
        await user.click(screen.getByRole("tab", { name: "Detail" }));
        await screen.findByRole("tab", { name: "Detail", selected: true });
      } finally {
        gate.release();
      }
      await waitFor(() => expect(saveDisabled()).toBe(false));
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      const [filter] = api.board.parameters;
      expect(filter).toMatchObject({ name: "Created at" });
      expect(
        api.board.cards.find((card) => card.kind === "question" && card.questionId === made.id),
      ).toMatchObject({
        tabId: first,
        wiring: [
          { parameterId: filter?.id, target: { column: { type: "column", name: "created_at" } } },
        ],
      });
    });

    it("places it on the tab shown when the one it was chosen on was removed", async () => {
      const state = await edit(fresh);
      const { api, user, first } = state;
      await user.click(screen.getByRole("tab", { name: "Detail" }));
      await screen.findByRole("tab", { name: "Detail", selected: true });
      const { made, gate } = held(api);
      try {
        await addSaved(state, "Revenue");
        await user.click(screen.getByRole("button", { name: "Options for Detail" }));
        await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
        await waitFor(() => expect(screen.queryByRole("tab", { name: "Detail" })).toBeNull());
      } finally {
        gate.release();
      }
      await screen.findByRole("region", { name: "Revenue" });
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(
        api.board.cards.find((card) => card.kind === "question" && card.questionId === made.id),
      ).toMatchObject({ tabId: first });
    });
  });

it("places nothing that was still being read when the changes were discarded", async () => {
  const state = await edit(false);
  const { api, app, user } = state;
  const { made, gate } = held(api);
  await addSaved(state, "Revenue");
  await waitFor(() => expect(readsOf(api, made)).not.toHaveLength(0));
  await user.click(screen.getByRole("button", { name: "Discard" }));
  await screen.findByRole("button", { name: "Edit" });
  gate.release();
  await waitFor(() => expect(app.queryClient.isFetching()).toBe(0));
  expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
  expect(nameField().value).toBe("Shop");
});

it("asks before leaving with a question on its way, and lets go of it", async () => {
  const api = new FakeDashboardApi();
  api.board = dashboard({ cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4 })] });
  const app = openDashboard(api);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  const { gate } = held(api);
  try {
    await addSaved({ user } as Edit, "Revenue");
    void app.router.navigate({ to: "/account" });
    const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/account"));
  } finally {
    gate.release();
  }
  await act(() => app.router.navigate({ to: "/dashboard/$id", params: { id: DASHBOARD_ID } }));
  await screen.findByRole("button", { name: "Edit" });
  expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
});

it("keeps a question on its way for the person's next sign-in when their session ends", async () => {
  const state = await edit(false);
  const { api, app, user } = state;
  const { gate } = held(api);
  await addSaved(state, "Revenue");
  api.person = null;
  void app.queryClient.invalidateQueries({
    queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
  });
  await waitFor(() => expect(app.router.history.location.pathname).toBe("/auth/sign-in"));
  gate.release();
  await user.type(await screen.findByLabelText("Email"), me(true).user.email);
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("region", { name: "Revenue" });
  expect(nameField().value).toBe("Shop updated");
});

/** Goes from a new dashboard's editor to naming a question built for it. */
async function build(state: Edit) {
  const { app, user, key } = state;
  await user.click(screen.getByRole("button", { name: "Add" }));
  await user.click(await screen.findByRole("menuitem", { name: "New question" }));
  await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
  await act(() =>
    app.router.navigate({
      to: "/question/new",
      search: {
        ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
        dashboard: key,
      },
    }),
  );
  await user.click(await screen.findByRole("button", { name: "Add to dashboard" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Add to dashboard" }));
  const field = dialog.getByRole("textbox", { name: "Name" });
  await user.clear(field);
  await user.type(field, "Every order");
  return dialog;
}

it.each([true, false])(
  "keeps the changes for as long as the question takes to build (new dashboard: %s)",
  async (fresh) => {
    const state = await edit(fresh);
    const { app, user, key } = state;
    await user.type(nameField(), ", weekly");
    const name = nameField().value;
    const dialog = await build(state);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 26 * 60 * 60 * 1000);
    await user.click(dialog.getByRole("button", { name: "Add" }));
    await screen.findByRole("region", { name: "Every order" });
    expect(app.router.state.location.pathname).toBe(fresh ? `/drafts/${key}` : `/dashboard/${key}`);
    expect(nameField().value).toBe(name);
  },
);

it("says a built question this tab no longer keeps is gone, and never reads it as a saved one", async () => {
  const api = new FakeDashboardApi();
  api.board = dashboard({ cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4 })] });
  const built = id();
  const app = openDashboard(api, `/dashboard/${DASHBOARD_ID}?~built=${built}`);
  await screen.findByText("This browser no longer has the question you built. Build it again.");
  await waitFor(() => expect(app.router.state.location.search["~built"]).toBeUndefined());
  expect(readsOf(api, { id: built })).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
});

it("adds a saved question a link names once, however often the address names it", async () => {
  const api = new FakeDashboardApi();
  api.board = dashboard({ cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4 })] });
  const app = openDashboard(api, `/dashboard/${DASHBOARD_ID}?~add=${ORDERS.id}`);
  await screen.findByRole("region", { name: "Orders" });
  await waitFor(() => expect(app.router.state.location.search["~add"]).toBeUndefined());
  await act(() =>
    app.router.navigate({
      to: "/dashboard/$id",
      params: { id: DASHBOARD_ID },
      search: { "~add": ORDERS.id },
    }),
  );
  await waitFor(() => expect(app.router.state.location.search["~add"]).toBeUndefined());
  expect(screen.getAllByRole("region", { name: "Orders" })).toHaveLength(1);
});

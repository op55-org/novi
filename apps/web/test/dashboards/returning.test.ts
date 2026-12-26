import { datasourceRoutes } from "@novi/core";
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/queries.ts";
import { returnQuestion } from "../../src/features/dashboards/stash.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, id, textCard } from "./fixtures.ts";
import { FakeDashboardApi, Gate, openDashboard, QUESTIONS } from "./harness.tsx";

useBoxes(1280, 800);
afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

const save = () => screen.getByRole("button", { name: "Save" });

async function open(fresh: boolean) {
  const api = new FakeDashboardApi();
  const boardId = fresh ? id() : DASHBOARD_ID;
  const first = id();
  const second = id();
  const content = {
    name: "Shop",
    tabs: [
      { id: first, name: "Summary" },
      { id: second, name: "Detail" },
    ],
    cards: [textCard("Hours", { x: 0, y: 0, w: 8, h: 4, tabId: first })],
  };
  if (fresh)
    api.drafts.set(boardId, {
      kind: "dashboard",
      id: boardId,
      ...content,
      description: null,
      collectionId: dashboard().collectionId,
      parameters: [],
      replaces: null,
      questions: [],
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
  else api.board = dashboard(content);
  const app = openDashboard(api, fresh ? `/drafts/${boardId}` : `/dashboard/${boardId}`);
  const user = userEvent.setup();
  if (fresh) {
    const dialog = await screen.findByRole("dialog", { name: "New dashboard" });
    await user.click(within(dialog).getByRole("button", { name: "Open editor" }));
  } else {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    // A saved editor also has something else it could save before the question arrives.
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " updated");
  }
  await screen.findByText("Hours");
  const writes = () =>
    fresh ? api.callsTo("POST", /\/dashboards$/) : api.callsTo("PUT", /\/dashboards\/[^/]+$/);
  return { app, user, api, boardId, second, writes };
}

async function build(fresh: boolean) {
  const state = await open(fresh);
  const { app, user } = state;
  await user.click(screen.getByRole("tab", { name: "Detail" }));
  await screen.findByRole("tab", { name: "Detail", selected: true });
  await user.click(screen.getByRole("button", { name: "Add" }));
  await user.click(await screen.findByRole("menuitem", { name: "New question" }));
  await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
  return state;
}

async function confirmDialog({ app, user, boardId }: Awaited<ReturnType<typeof build>>) {
  await act(() =>
    app.router.navigate({
      to: "/question/new",
      search: {
        ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
        dashboard: boardId,
      },
    }),
  );
  await user.click(await screen.findByRole("button", { name: "Add to dashboard" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Add to dashboard" }));
  const field = dialog.getByRole("textbox", { name: "Name" });
  await user.clear(field);
  await user.type(field, "Shop orders");
  return dialog.getByRole("button", { name: "Add" });
}

/** Return a confirmed question without warming the table cache in the builder. */
async function back({ app, boardId }: Awaited<ReturnType<typeof build>>, fresh: boolean) {
  const owned = id();
  returnQuestion(app.keep, boardId, {
    question: {
      id: owned,
      name: "Every order",
      description: null,
      query: QUESTIONS.orders.question.query,
      visualization: { type: "auto", settings: {} },
    },
    resultColumns: [],
  });
  await act(() =>
    app.router.navigate({
      to: fresh ? "/drafts/$id" : "/dashboard/$id",
      params: { id: boardId },
      search: { "~add": owned },
      ignoreBlocker: true,
    }),
  );
  return owned;
}

for (const fresh of [true, false])
  describe(fresh ? "new dashboard" : "saved dashboard", () => {
    it("returns a newly built question to the selected tab", async () => {
      const state = await build(fresh);
      const { user, api, second } = state;
      await user.click(await confirmDialog(state));
      await screen.findByRole("region", { name: "Shop orders" });
      expect(screen.getByRole("tab", { selected: true }).textContent).toContain("Detail");
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.cards.find((c) => c.kind === "question")?.tabId).toBe(second);
      expect(screen.getByRole("tab", { selected: true }).textContent).toContain("Detail");
    });

    it.each(["before", "after"])(
      "keeps the confirmed question when fields arrive %s Save",
      async (order) => {
        const state = await build(fresh);
        const { user, api, second, writes } = state;
        api.fieldReadsGate.close();
        let owned: string;
        try {
          owned = await back(state, fresh);
          await waitFor(() =>
            expect(api.callsTo("POST", /tables\/fields$/).length).toBeGreaterThan(0),
          );
          if (order === "after") {
            await user.click(save());
            expect(writes()).toHaveLength(0);
            expect(save()).toHaveProperty("disabled", true);
            expect(screen.getByText(/Adding the question/)).toBeDefined();
          }
        } finally {
          api.fieldReadsGate.release();
        }
        await screen.findByRole("region", { name: "Every order" });
        await user.click(save());
        await screen.findByRole("button", { name: "Edit" });
        expect(writes()).toHaveLength(1);
        expect(api.board.questions).toMatchObject([{ id: owned, name: "Every order" }]);
        expect(api.board.cards.find((c) => c.kind === "question")).toMatchObject({
          questionId: owned,
          tabId: second,
        });
      },
    );

    it("waits for a refreshed source list after Add in the question builder", async () => {
      const state = await build(fresh);
      const { app, user, api, writes } = state;
      const add = await confirmDialog(state);
      await app.queryClient.invalidateQueries({
        queryKey: apiKey(datasourceRoutes.list),
        refetchType: "none",
      });
      const response = new Gate();
      response.close();
      let requested = false;
      vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith("/datasources")) {
          requested = true;
          await response.pass(init?.signal);
        }
        return api.fetch(url, init);
      });
      try {
        await user.click(add);
        await screen.findByRole("button", { name: "Save" });
        await waitFor(() => expect(requested).toBe(true));
        await user.click(save());
        expect(writes()).toHaveLength(0);
      } finally {
        response.release();
      }
      await screen.findByRole("region", { name: "Shop orders" });
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.questions).toMatchObject([{ name: "Shop orders" }]);
    });

    it("keeps a failed placement to retry and adds it just once", async () => {
      const state = await build(fresh);
      const { app, user, api, writes } = state;
      api.refuseFieldReads = {
        status: 503,
        body: { error: { code: "unavailable", message: "These fields failed." } },
      };
      const owned = await back(state, fresh);
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(app.router.state.location.search["~add"]).toBe(owned);
      expect(save()).toHaveProperty("disabled", true);
      api.refuseFieldReads = null;
      await user.click(retry);
      await screen.findByRole("region", { name: "Every order" });
      expect(app.router.state.location.search["~add"]).toBeUndefined();
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(writes()).toHaveLength(1);
      expect(api.board.questions).toMatchObject([{ id: owned }]);
      expect(api.board.cards.filter((c) => c.kind === "question")).toHaveLength(1);
    });

    it("keeps the confirmed question through a reload while placing it", async () => {
      const state = await build(fresh);
      const { app, api, user, second } = state;
      api.fieldReadsGate.close();
      try {
        await back(state, fresh);
        await waitFor(() =>
          expect(api.callsTo("POST", /tables\/fields$/).length).toBeGreaterThan(0),
        );
        const address = app.router.state.location.href;
        app.unmount();
        openDashboard(api, address, undefined, { reload: true });
      } finally {
        api.fieldReadsGate.release();
      }
      await screen.findByRole("region", { name: "Every order" });
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.questions).toHaveLength(1);
      expect(api.board.cards.find((card) => card.kind === "question")?.tabId).toBe(second);
    });

    it("says a save already sent may still finish and leaves its answer off the next page", async () => {
      const { app, api, user, writes } = await open(fresh);
      api.savesGate.close();
      try {
        await user.click(save());
        await waitFor(() => expect(writes()).toHaveLength(1));
        void app.router.navigate({ to: "/account" });
        const leave = await screen.findByRole("alertdialog");
        expect(leave.textContent).toContain("may still finish");
        await user.click(within(leave).getByRole("button", { name: "Leave" }));
        await waitFor(() => expect(app.router.state.location.pathname).toBe("/account"));
      } finally {
        api.savesGate.release();
      }
      await waitFor(() => expect(api.saves).toHaveLength(1));
      await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
      expect(app.router.state.location.pathname).toBe("/account");
    });

    const pauseSave = async () => {
      const state = await open(fresh);
      const { app, user, writes } = state;
      onlineManager.setOnline(false);
      await user.click(save());
      await waitFor(() =>
        expect(
          app.queryClient
            .getMutationCache()
            .getAll()
            .some((m) => m.state.isPaused),
        ).toBe(true),
      );
      expect(writes()).toHaveLength(0);
      return state;
    };

    it("on reconnect saves only the confirmed edit and leaves later typing in the editor", async () => {
      const { app, api, user, writes } = await pauseSave();
      const name = screen.getByRole("textbox", { name: "Name" });
      const confirmed = fresh ? "Shop" : "Shop updated";
      await user.type(name, " later");
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
      expect(writes()).toHaveLength(1);
      expect(api.board.name).toBe(confirmed);
      await screen.findByDisplayValue(`${confirmed} later`);
      await user.click(save());
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.name).toBe(`${confirmed} later`);
    });

    it("does not send a paused save after Leave without saving", async () => {
      const { app, user, writes } = await pauseSave();
      void app.router.navigate({ to: "/account" });
      const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
      await user.click(within(leave).getByRole("button", { name: "Leave" }));
      await waitFor(() => expect(app.router.state.location.pathname).toBe("/account"));
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(app.queryClient.isMutating()).toBe(0));
      expect(writes()).toHaveLength(0);
    });
  });

it("sends one create on a double click and lets the person retry a failed save", async () => {
  const { app, api, user, writes } = await open(true);
  let fail = true;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (fail && init?.method === "POST" && String(url).endsWith("/dashboards")) {
      fail = false;
      return Response.json(
        { error: { code: "unavailable", message: "Please retry." } },
        { status: 503 },
      );
    }
    return api.fetch(url, init);
  });
  await user.type(screen.getByRole("textbox", { name: "Name" }), " updated");
  await user.click(save());
  await screen.findByText("Novi could not save the dashboard");
  expect(screen.getByDisplayValue("Shop updated")).toBeDefined();
  api.savesGate.close();
  try {
    await user.dblClick(save());
    expect(writes()).toHaveLength(1);
  } finally {
    api.savesGate.release();
  }
  await screen.findByRole("button", { name: "Edit" });
  expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  expect(api.board.name).toBe("Shop updated");
});

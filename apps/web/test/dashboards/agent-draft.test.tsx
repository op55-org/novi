import type { Dashboard, Draft } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { draftOf } from "../../src/features/dashboards/document.ts";
import { peekStashedEdit, stashEdit } from "../../src/features/dashboards/stash.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, textCard } from "./fixtures.ts";
import { DRAFT_SAVED_ALREADY, FakeDashboardApi, openDashboard } from "./harness.tsx";

/**
 * A draft an agent made of changes to a dashboard opens in the dashboard's
 * editor as unsaved changes, and the save of them names the draft, so the
 * server finishes it: it leaves the person's list. Only that save names
 * it; changes dropped leave it waiting.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const DRAFT = "0193b000-0000-7000-8000-0000000a9001";
/** The dashboard the agent saved a draft as, before the person's save of it. */
const SAVED_AS = "0193b000-0000-7000-8000-0000000a9002";

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({ cards: [textCard("Opening hours", { x: 0, y: 0, w: 6, h: 3 })] });
  api.drafts.set(DRAFT, draftOfBoard(api.board, "Shop, as drafted"));
  return api;
}

/** The agent's draft of `board` renamed, made from the revision it is at. */
function draftOfBoard(board: Dashboard, name: string): Draft {
  return {
    kind: "dashboard",
    id: DRAFT,
    name,
    description: board.description,
    parameters: board.parameters,
    tabs: board.tabs,
    cards: board.cards,
    questions: board.questions,
    replaces: { id: board.id, revision: board.revision },
    collectionId: null,
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
}

/** Opens the draft's link; answers once its changes are in the editor. */
async function openDraft(api: FakeDashboardApi) {
  const app = openDashboard(api, `/drafts/${DRAFT}`);
  await waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
  );
  const name = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
  expect(name.value).toBe("Shop, as drafted");
  return { app, user: userEvent.setup() };
}

describe("an agent's draft of a dashboard", () => {
  useBoxes(1200, 800);

  it("is named by the save of its changes, and by no save after", async () => {
    const api = shop();
    const { user } = await openDraft(api);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(api.board.name).toBe("Shop, as drafted");
    // Done: its link opens it no more.
    expect(api.drafts.has(DRAFT)).toBe(false);

    await user.click(screen.getByRole("button", { name: "Edit" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Shop, weekly");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.savedDrafts).toEqual([DRAFT, null]);
  });

  it("is not named by a save after its changes were discarded", async () => {
    const api = shop();
    const { user } = await openDraft(api);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Shop, mine");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.savedDrafts).toEqual([null]);
    expect(api.drafts.has(DRAFT)).toBe(true);
  });

  it("is kept with changes put aside in the tab, and one kept that is not an id is not read", () => {
    const keep = new KeptWork();
    const board = dashboard();
    const kept = { revision: 1, base: draftOf(board), draft: draftOf(board), tabId: null };
    stashEdit(keep, board.id, { ...kept, fromDraft: DRAFT });
    expect(peekStashedEdit(keep, board.id)?.fromDraft).toBe(DRAFT);
    stashEdit(keep, board.id, kept);
    expect(peekStashedEdit(keep, board.id)).not.toHaveProperty("fromDraft");
    keep.put(`dashboard-edit.${board.id}`, { ...kept, at: Date.now(), fromDraft: "not an id" });
    expect(peekStashedEdit(keep, board.id)).toBeNull();
  });
});

describe("the link of a draft that is gone", () => {
  it("says so plainly, whatever became of it", async () => {
    openDashboard(new FakeDashboardApi(), `/drafts/${DRAFT}`);
    expect(
      await screen.findByRole("heading", { name: "This draft is not available", level: 1 }),
    ).toBeDefined();
    expect(
      screen.getByText(
        "It has expired or been saved, what it uses was deleted, or it is someone else's.",
      ),
    ).toBeDefined();
  });
});

describe("an agent's draft of a new dashboard", () => {
  useBoxes(1200, 800);

  /** The agent's draft of a new dashboard in the shop's collection. */
  function newDraft(): Extract<Draft, { kind: "dashboard" }> {
    return {
      kind: "dashboard",
      id: DRAFT,
      name: "Shop, as drafted",
      description: null,
      parameters: [],
      tabs: [],
      cards: [textCard("Opening hours", { x: 0, y: 0, w: 6, h: 3 })],
      questions: [],
      replaces: null,
      collectionId: dashboard().collectionId,
      expiresAt: "2027-01-01T00:00:00.000Z",
    };
  }

  /** Opens the editor without making anything in the collection. */
  async function makeFromDraft(api: FakeDashboardApi) {
    const app = openDashboard(api, `/drafts/${DRAFT}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "New dashboard" });
    await user.click(within(dialog).getByRole("button", { name: "Open editor" }));
    await screen.findByText("Opening hours");
    expect(app.router.state.location.pathname).toBe(`/drafts/${DRAFT}`);
    expect(api.callsTo("POST", /\/dashboards$/)).toHaveLength(0);
    return { app, user };
  }

  /** As the server: its agent published the draft meanwhile, as another dashboard. */
  function publishedMeanwhile(api: FakeDashboardApi, seen: boolean) {
    api.drafts.delete(DRAFT);
    api.finishedDrafts.set(DRAFT, { id: SAVED_AS, seen });
  }

  it("saves nothing where another save finished it as another dashboard, and says where", async () => {
    const api = new FakeDashboardApi();
    api.drafts.set(DRAFT, newDraft());
    const { app, user } = await makeFromDraft(api);
    await user.type(screen.getByRole("textbox", { name: "Name" }), " with edits");
    publishedMeanwhile(api, true);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Novi could not save the dashboard")).toBeDefined();
    expect(screen.getAllByText(DRAFT_SAVED_ALREADY).length).toBeGreaterThan(0);
    // Not someone else's change to merge with: nothing to keep on top of.
    expect(screen.queryByRole("dialog", { name: "Someone else saved this dashboard" })).toBeNull();
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(api.board).toMatchObject({ revision: 1, cards: [] });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    await user.click(save);
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(screen.getByDisplayValue("Shop, as drafted with edits")).toBeDefined();
    expect(screen.getByText(/Copy your changes before leaving/)).toBeDefined();
    const link = screen.getByRole("link", { name: "Open saved dashboard" });
    expect(link.getAttribute("href")).toBe(`/dashboard/${SAVED_AS}`);
    expect(link.getAttribute("target")).toBe("_blank");
    await user.click(screen.getByRole("button", { name: "Open it" }));
    // The editor still holds the draft's changes, unsaved: leaving them is the person's choice.
    const leave = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leave).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe(`/dashboard/${SAVED_AS}`));
  });

  it("names no dashboard the person may not see", async () => {
    const api = new FakeDashboardApi();
    api.drafts.set(DRAFT, newDraft());
    const { user } = await makeFromDraft(api);
    publishedMeanwhile(api, false);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Novi could not save the dashboard")).toBeDefined();
    expect(screen.getAllByText(DRAFT_SAVED_ALREADY).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Open it" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open saved dashboard" })).toBeNull();
    expect(api.board).toMatchObject({ revision: 1, cards: [] });
  });

  it("leaves the draft open and makes nothing on Discard", async () => {
    const api = new FakeDashboardApi();
    api.drafts.set(DRAFT, newDraft());
    const { app, user } = await makeFromDraft(api);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/account"));
    expect(api.callsTo("POST", /\/dashboards$/)).toEqual([]);
    expect(api.drafts.has(DRAFT)).toBe(true);
  });

  it("creates the whole first revision once and uses ordinary saves after that", async () => {
    const api = new FakeDashboardApi();
    const draft = newDraft();
    api.drafts.set(DRAFT, draft);
    const { app, user } = await makeFromDraft(api);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(api.board).toMatchObject({ revision: 1, name: draft.name, cards: draft.cards });
    expect(api.callsTo("PUT", /\/dashboards\//)).toHaveLength(0);
    expect(api.drafts.has(DRAFT)).toBe(false);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), " now");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.savedDrafts).toEqual([DRAFT, null]);
    expect(api.board.revision).toBe(2);
  });

  it.each(["Shop, as drafted later", ""])(
    "keeps the name %j typed while the first save is on its way",
    async (nextName) => {
      const api = new FakeDashboardApi();
      api.drafts.set(DRAFT, newDraft());
      const { user, app } = await makeFromDraft(api);
      api.savesGate.close();
      await user.click(screen.getByRole("button", { name: "Save" }));
      const name = screen.getByRole("textbox", { name: "Name" });
      if (nextName) await user.type(name, " later");
      else await user.clear(name);
      api.savesGate.release();
      await waitFor(() =>
        expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
      );
      const resumed = await screen.findByRole("textbox", { name: "Name" });
      expect(resumed).toHaveProperty("value", nextName);
      if (!nextName) await user.type(resumed, "Renamed");
      expect(api.board.name).toBe("Shop, as drafted");
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.name).toBe(nextName || "Renamed");
      expect(api.savedDrafts).toEqual([DRAFT, null]);
    },
  );

  it("restores an unanswered first save after reload and points to it once it commits", async () => {
    const api = new FakeDashboardApi();
    const draft = newDraft();
    api.drafts.set(DRAFT, draft);
    const { user, app } = await makeFromDraft(api);
    api.savesGate.close();
    await user.type(screen.getByRole("textbox", { name: "Name" }), " pending");
    await user.click(screen.getByRole("button", { name: "Save" }));
    app.unmount();
    const reopened = openDashboard(api, `/drafts/${DRAFT}`, undefined, { reload: true });
    await screen.findByDisplayValue("Shop, as drafted pending");
    api.savesGate.release();
    await waitFor(() => expect(api.board.name).toBe("Shop, as drafted pending"));
    expect(reopened.router.state.location.pathname).toBe(`/drafts/${DRAFT}`);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Open it" });
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    expect(api.board).toMatchObject({ revision: 1, cards: draft.cards });
  });

  it("returns from building a question and previews it before anything is saved", async () => {
    const api = new FakeDashboardApi();
    api.drafts.set(DRAFT, newDraft());
    const { app, user } = await makeFromDraft(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    await act(() =>
      app.router.navigate({
        to: "/question/new",
        search: {
          ...newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
          dashboard: DRAFT,
        },
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Add to dashboard" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add to dashboard" }));
    await user.click(dialog.getByRole("button", { name: "Add" }));
    await screen.findByText("Opening hours");
    await waitFor(() => expect(api.callsTo("POST", /dashboard-run$/)).toHaveLength(1));
    expect(api.runs[0]?.draft?.cards[0]?.query).toBeDefined();
    expect(api.callsTo("POST", /\/(questions|dashboards)$/)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.questions).toHaveLength(1);
    expect(api.board.cards).toHaveLength(2);
    expect(api.savedDrafts).toEqual([DRAFT]);
  });
});

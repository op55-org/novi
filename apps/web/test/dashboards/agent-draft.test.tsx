import type { Dashboard, Draft } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { draftOf } from "../../src/features/dashboards/document.ts";
import { peekStashedEdit, stashEdit } from "../../src/features/dashboards/stash.ts";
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
  function newDraft(): Draft {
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

  /** Makes the dashboard from the draft's link; answers once its cards are in the editor. */
  async function makeFromDraft(api: FakeDashboardApi) {
    const app = openDashboard(api, `/drafts/${DRAFT}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "New dashboard" });
    await user.click(within(dialog).getByRole("button", { name: "Create dashboard" }));
    await waitFor(() =>
      expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    await screen.findByText("Opening hours");
    expect(api.board.cards).toEqual([]);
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
    publishedMeanwhile(api, true);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Novi could not save the dashboard")).toBeDefined();
    expect(screen.getAllByText(DRAFT_SAVED_ALREADY).length).toBeGreaterThan(0);
    // Not someone else's change to merge with: nothing to keep on top of.
    expect(screen.queryByRole("dialog", { name: "Someone else saved this dashboard" })).toBeNull();
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(api.board).toMatchObject({ revision: 1, cards: [] });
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
    expect(api.board).toMatchObject({ revision: 1, cards: [] });
  });

  it("is saved where its save is taken again, as a retry is", async () => {
    const api = new FakeDashboardApi();
    api.drafts.set(DRAFT, newDraft());
    const { user } = await makeFromDraft(api);
    // The server took this dashboard's save of it already; its answer did not arrive.
    api.drafts.delete(DRAFT);
    api.finishedDrafts.set(DRAFT, { id: DASHBOARD_ID, seen: true });
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.savedDrafts).toEqual([DRAFT]);
    expect(api.board.cards).toHaveLength(1);
  });
});

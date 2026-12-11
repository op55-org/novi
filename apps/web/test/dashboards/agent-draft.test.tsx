import type { Dashboard, Draft } from "@novi/core";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { draftOf } from "../../src/features/dashboards/document.ts";
import { peekStashedEdit, stashEdit } from "../../src/features/dashboards/stash.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, textCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard } from "./harness.tsx";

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

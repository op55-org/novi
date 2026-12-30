import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { refusingStorage } from "../storage.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard, textCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Saving on a slow connection: what was sent is saved, and what the person
 * changed while it was on its way stays, unsaved, until they save again.
 */

const NOTE = "0193b000-0000-7000-8000-0000000f1001";

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 6, h: 4 },
        { questionId: QUESTIONS.orders.question.id },
      ),
      // Laid out with a gap, so a card moved down stays where it is put.
      textCard("Notes", { x: 6, y: 5, w: 6, h: 3 }, NOTE),
    ],
  });
  return api;
}

async function editing(api: FakeDashboardApi) {
  await opened(api);
  return userEvent.setup();
}

/** Opens the dashboard and begins to edit it. */
async function opened(api: FakeDashboardApi) {
  const app = openDashboard(api);
  await screen.findByRole("region", { name: "Orders" });
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  return app;
}

const nameField = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a save that answers late", () => {
  useBoxes(1200, 800);

  it("keeps the changes made while it was on its way, unsaved, and says Saved only when nothing is left", async () => {
    const api = shop();
    const user = await editing(api);
    await user.clear(nameField());
    await user.type(nameField(), "Shop");
    api.savesGate.close();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(0));
    // While it is on its way, the person goes on.
    await user.type(nameField(), ", weekly");
    api.savesGate.release();
    await waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]?.name).toBe("Shop");

    // The save answered: the later change is still there, still unsaved, and editing goes on.
    await waitFor(() => expect(api.board.revision).toBe(2));
    expect(nameField().value).toBe("Shop, weekly");
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    expect(screen.queryByText("Saved")).toBeNull();

    await user.click(save);
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves[1]).toMatchObject({ revision: 2, name: "Shop, weekly" });
    expect(await screen.findByText("Saved")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Shop, weekly" })).toBeDefined();
  });

  it("asks before leaving when what was sent was undone since", async () => {
    const api = shop();
    const { router } = await opened(api);
    const user = userEvent.setup();
    screen.getByRole("region", { name: "Text" }).focus();
    await user.keyboard("{ArrowDown}");
    api.savesGate.close();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    void router.navigate({ to: "/account" });
    await screen.findByRole("alertdialog", { name: "Leave while saving?" });

    // It was saved as it was sent: undoing it is a change, and leaving loses that.
    api.savesGate.release();
    await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(api.board.revision).toBe(2);
    expect(router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("keeps a card moved while the save of another change was on its way", async () => {
    const api = shop();
    const user = await editing(api);
    await user.clear(nameField());
    await user.type(nameField(), "Shop");
    api.savesGate.close();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const note = screen.getByRole("region", { name: "Text" });
    note.focus();
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByText("Text: column 7, row 7")).toBeDefined();
    api.savesGate.release();
    await waitFor(() => expect(api.board.revision).toBe(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves[1]?.cards.find((card) => card.id === NOTE)).toMatchObject({ x: 6, y: 6 });
    expect(within(screen.getByRole("region", { name: "Text" })).getByText("Notes")).toBeDefined();
  });
});

describe("building a new question from the editor", () => {
  useBoxes(1200, 800);

  it("keeps the draft in memory when the browser's storage refuses it, says so, and brings it back whole", async () => {
    const storage = refusingStorage();
    const api = shop();
    const { router } = openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.clear(nameField());
    await user.type(nameField(), "Shop, weekly");
    await user.click(screen.getByRole("button", { name: "Options for Text" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    expect(screen.queryByRole("region", { name: "Text" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/question/new"));
    // The dashboard's page is gone: the question page is drawn in its place.
    await screen.findByRole("heading", { level: 1, name: "New question" });
    expect(screen.queryByRole("region", { name: "Orders" })).toBeNull();
    // Held in memory alone, the dashboard's draft is lost by a reload: the page says so, and asks.
    expect(storage.refused).toBeGreaterThan(0);
    expect(
      await screen.findByText(
        "This browser is not keeping your changes. Save before you close or reload this tab.",
      ),
    ).toBeDefined();
    expect(
      router.history._getBlockers().some((blocker) => blocker.enableBeforeUnload !== false),
    ).toBe(true);

    // Back on the dashboard: the draft is there, whole, and still being edited.
    router.history.back();
    await screen.findByRole("button", { name: "Save" });
    expect(nameField().value).toBe("Shop, weekly");
    expect(screen.queryByRole("region", { name: "Text" })).toBeNull();
    expect(screen.getByRole("region", { name: "Orders" })).toBeDefined();
  });

  it("stays, and says why, when the draft cannot be kept anywhere", async () => {
    vi.spyOn(KeptWork.prototype, "put").mockReturnValue(null);
    const api = shop();
    const { router } = openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.clear(nameField());
    await user.type(nameField(), "Shop, weekly");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    expect(
      await screen.findByText(
        "This browser could not keep your changes while you build a question. Save them first.",
      ),
    ).toBeDefined();
    expect(router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
    expect(nameField().value).toBe("Shop, weekly");
  });
});

describe("coming back from building a question after someone else saved", () => {
  useBoxes(1200, 800);

  it("puts my draft on their save as a conflict does, saying once what of theirs mine replaced", async () => {
    const api = shop();
    const { router, queryClient } = openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.clear(nameField());
    await user.type(nameField(), "Mine");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "New question" }));
    await screen.findByRole("heading", { level: 1, name: "New question" });

    // Someone renames the dashboard and adds a note while the question is built.
    api.board = {
      ...api.board,
      revision: api.board.revision + 1,
      name: "Theirs",
      cards: [...api.board.cards, textCard("Their note", { x: 0, y: 9, w: 6, h: 3 })],
    };
    // The page reads the dashboard afresh on the way back (a reload, or a cache that let it go).
    queryClient.removeQueries();
    router.history.back();

    await screen.findByRole("button", { name: "Save" });
    expect(nameField().value).toBe("Mine");
    expect(await screen.findByText("Their note")).toBeDefined();
    expect(await screen.findByText("Yours replaced their changes to the name")).toBeDefined();

    // Saved, it goes on top of their save: their note stays.
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)?.name).toBe("Mine");
    expect(api.board.cards.some((card) => card.kind === "text" && card.text === "Their note")).toBe(
      true,
    );
  });
});

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A dashboard made and filled on a phone: an empty one offers its next act
 * to whoever may edit it, and the editor works in the layout a phone shows,
 * cards in one column moved a step from their menus, the desktop layout
 * each card has kept, and what is added going last. The draft, its
 * revision, conflicts, and leaving with unsaved changes hold as on a desktop.
 */

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

beforeEach(() => {
  (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
});
afterEach(() => {
  (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
});

const ORDERS = "0193b000-0000-7000-8000-0000000e0001";
const BY_STATUS = "0193b000-0000-7000-8000-0000000e0002";

function filled() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 12, h: 7 },
        { id: ORDERS, questionId: QUESTIONS.orders.question.id },
      ),
      questionCard(
        shownOf(QUESTIONS.byStatus.question),
        { x: 12, y: 0, w: 12, h: 7 },
        { id: BY_STATUS, questionId: QUESTIONS.byStatus.question.id },
      ),
    ],
  });
  return api;
}

const cardTitles = () =>
  [...document.querySelectorAll(".dash-grid__item .dash-card__title")].map(
    (title) => title.textContent,
  );

describe("a dashboard on a phone", () => {
  useBoxes(390, 300);

  it("offers an empty dashboard's next act, and is filled, saved, and shown in its order", async () => {
    const api = new FakeDashboardApi();
    openDashboard(api);
    const user = userEvent.setup();
    expect(await screen.findByRole("heading", { name: "Nothing here yet." })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add a question" }));
    const picker = await screen.findByRole("dialog", { name: "Add a question" });
    await user.click(await within(picker).findByRole("option", { name: /^Orders by status/ }));
    await user.click(within(picker).getByRole("button", { name: "Add 1" }));
    await screen.findByRole("region", { name: "Orders by status" });
    // No grid library on a phone: the cards stand in one column.
    expect(document.querySelector(".react-grid-layout")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "Saved question" }));
    const again = await screen.findByRole("dialog", { name: "Add a question" });
    await user.click(await within(again).findByRole("option", { name: /^Customers/ }));
    await user.click(within(again).getByRole("button", { name: "Add 1" }));
    await screen.findByRole("region", { name: "Customers" });
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(await screen.findByRole("menuitem", { name: "Heading" }));
    await user.keyboard("Weekly numbers");
    // What a phone adds goes last.
    await waitFor(() => expect(cardTitles()).toEqual(["Orders by status", "Customers"]));
    const heading = await screen.findByRole("textbox", { name: /Heading/ });
    expect(heading.closest("[data-card-id]")).toBe(
      document.querySelectorAll(".dash-grid__item").item(2),
    );

    // The heading is moved to the top, a step at a time.
    for (let step = 0; step < 2; step++) {
      const frame = heading.closest(".dash-card") as HTMLElement;
      await user.click(within(frame).getByRole("button", { name: /^Options for/ }));
      await user.click(await screen.findByRole("menuitem", { name: "Move up" }));
    }
    const first = document.querySelectorAll(".dash-grid__item").item(0);
    expect(within(first as HTMLElement).queryByRole("textbox", { name: /Heading/ })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(1));
    const sent = api.saves[0];
    // Every card has a place on the desktop grid, in the order the phone showed.
    const boxes = (sent?.cards ?? []).map((card) => ({
      kind: card.kind,
      x: card.x,
      y: card.y,
      w: card.w,
      h: card.h,
    }));
    const order = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x).map((box) => box.kind);
    expect(order).toEqual(["heading", "question", "question"]);
    for (const box of boxes) expect(box.x + box.w).toBeLessThanOrEqual(24);
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("moves a card down from its menu, keeping each card's desktop size", async () => {
    const api = filled();
    openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const orders = await screen.findByRole("region", { name: "Orders" });
    // The first offers no way up.
    await user.click(within(orders).getByRole("button", { name: "Options for Orders" }));
    expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
    await user.click(await screen.findByRole("menuitem", { name: "Move down" }));
    expect(cardTitles()).toEqual(["Orders by status", "Orders"]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(1));
    const cards = api.saves[0]?.cards ?? [];
    expect(cards.find((card) => card.id === ORDERS)).toMatchObject({ x: 12, y: 0, w: 12, h: 7 });
    expect(cards.find((card) => card.id === BY_STATUS)).toMatchObject({ x: 0, y: 0, w: 12, h: 7 });
  });

  it("adds a filter that wires itself, and saves it", async () => {
    const api = filled();
    openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    // Wired once each card's question is read with its fields.
    await waitFor(() =>
      expect(api.callsTo("GET", /^\/api\/v1\/datasources\/[^/]+\/tables$/)).toHaveLength(1),
    );
    await user.click(await screen.findByRole("button", { name: "Add a filter" }));
    await user.click(screen.getByRole("menuitem", { name: "Date range" }));
    const drawer = await screen.findByRole("dialog", { name: "Created at" });
    expect(within(drawer).getByRole("combobox", { name: "Orders" }).textContent).toContain(
      "Created at",
    );
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(1));
    const document = api.saves[0];
    expect(document?.parameters).toMatchObject([{ name: "Created at", type: "date-range" }]);
    const orders = document?.cards.find((card) => card.id === ORDERS);
    expect(orders?.kind === "question" ? orders.wiring : []).toHaveLength(1);
  });

  it("removes a card, and undoes it", async () => {
    const api = filled();
    openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const orders = await screen.findByRole("region", { name: "Orders" });
    await user.click(within(orders).getByRole("button", { name: "Options for Orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(cardTitles()).toEqual(["Orders by status"]));
    const toast = document.querySelector<HTMLElement>(".ui-toast");
    if (!toast) throw new Error("The removal says nothing.");
    expect(toast.textContent).toContain("Removed “Orders”");
    await user.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(cardTitles()).toEqual(["Orders", "Orders by status"]));
  });

  it("keeps the person's changes on top of someone else's save, as on a desktop", async () => {
    const api = filled();
    openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Phone numbers");
    api.theirs = { ...api.board, revision: 2, description: "Theirs" };
    await user.click(screen.getByRole("button", { name: "Save" }));
    const choice = await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });
    await user.click(
      within(choice).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.board.name).toBe("Phone numbers"));
    expect(api.board.description).toBe("Theirs");
    expect(api.saves.at(-1)?.revision).toBe(2);
  });

  it("asks before leaving with changes not saved", async () => {
    const api = filled();
    const app = openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const orders = await screen.findByRole("region", { name: "Orders" });
    await user.click(within(orders).getByRole("button", { name: "Options for Orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move down" }));
    void app.router.navigate({ to: "/" });
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeTruthy();
  });
});

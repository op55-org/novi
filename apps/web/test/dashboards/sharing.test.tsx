import type { CollectionNode, Question } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Sharing a dashboard: it says who can open it, and moves it where others
 * can with the questions on it they could not open, through the routes
 * Move uses; one already shared tells its author of questions its readers
 * cannot see.
 */

const MINE = "0193b000-0000-7000-8000-0000000f0001";
const TEAM = "0193b000-0000-7000-8000-0000000f0002";

/** The person signed in, whose own collection My items is. */
const ME = new FakeDashboardApi().person?.user.id ?? null;

const place = (id: string, name: string, audience: CollectionNode["audience"]): CollectionNode => ({
  id,
  name,
  parentId: null,
  personalOwnerId: audience.kind === "personal" ? ME : null,
  canEdit: true,
  hasChildren: false,
  audience,
});

/** Who can open a question in a collection: who can open the collection. */
const at = (question: Question, node: CollectionNode): Question => ({
  ...question,
  collectionId: node.id,
  audience: node.audience,
});

function office(where: "mine" | "team") {
  const api = new FakeDashboardApi();
  const mine = place(MINE, "My items", { kind: "personal" });
  const team = place(TEAM, "Team", { kind: "everyone" });
  api.collections = [mine, team];
  const orders = at(QUESTIONS.orders.question, mine);
  const customers = at(QUESTIONS.customers.question, mine);
  const byStatus = at(QUESTIONS.byStatus.question, team);
  for (const each of [orders, customers, byStatus]) api.questions.set(each.id, each);
  const home = where === "mine" ? mine : team;
  api.board = dashboard({
    collectionId: home.id,
    audience: home.audience,
    cards: [
      questionCard(shownOf(orders), { x: 0, y: 0, w: 8, h: 4 }, { questionId: orders.id }),
      questionCard(shownOf(customers), { x: 8, y: 0, w: 8, h: 4 }, { questionId: customers.id }),
      questionCard(shownOf(byStatus), { x: 16, y: 0, w: 8, h: 4 }, { questionId: byStatus.id }),
    ],
  });
  return { api, orders, customers };
}

describe("sharing a dashboard", () => {
  useBoxes(1200, 800);

  it("moves it where everyone can open it, with the questions on it only its owner could", async () => {
    const { api, orders, customers } = office("mine");
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    expect(await within(dialog).findByText("Only you can open this dashboard.")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    // The questions in My items move with it; the one already in Team is not named.
    const along = within(dialog).getByRole("group", {
      name: "These questions on it move with it:",
    });
    expect(within(along).getByRole("checkbox", { name: "Orders" })).toBeTruthy();
    expect(within(along).getByRole("checkbox", { name: "Customers" })).toBeTruthy();
    expect(within(along).queryByRole("checkbox", { name: "Orders by status" })).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    expect(await within(dialog).findByText("Everyone can open this dashboard.")).toBeTruthy();
    // Its questions first, then itself, each over the revision read.
    const moves = api.calls.filter((call) => call.path.endsWith("/move"));
    expect(moves.map((call) => [call.path, call.body])).toEqual([
      [`/api/v1/questions/${orders.id}/move`, { revision: 1, collectionId: TEAM }],
      [`/api/v1/questions/${customers.id}/move`, { revision: 1, collectionId: TEAM }],
      [`/api/v1/dashboards/${DASHBOARD_ID}/move`, { revision: 1, collectionId: TEAM }],
    ]);
    expect(api.board.collectionId).toBe(TEAM);
  });

  it("leaves a question unchecked where it is", async () => {
    const { api, customers } = office("mine");
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    await user.click(within(dialog).getByRole("checkbox", { name: "Customers" }));
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await within(dialog).findByText("Everyone can open this dashboard.");
    expect(api.questions.get(customers.id)?.collectionId).toBe(MINE);
    // Its author is told, once it is shared, and offered the move again.
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(
      await screen.findByText("People who open it cannot see 1 of its questions."),
    ).toBeTruthy();
  });

  it("tells the author of a shared dashboard which questions its readers cannot see, and moves them", async () => {
    const { api, orders, customers } = office("team");
    openDashboard(api);
    const user = userEvent.setup();
    const notice = await screen.findByText("People who open it cannot see 2 of its questions.");
    await user.click(
      within(notice.closest(".ui-notice") as HTMLElement).getByRole("button", { name: "Share" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    expect(await within(dialog).findByText("Everyone can open this dashboard.")).toBeTruthy();
    within(dialog).getByRole("group", { name: "People who open it cannot see these questions:" });
    await user.click(within(dialog).getByRole("button", { name: "Move them to Team" }));
    await waitFor(() => expect(api.questions.get(orders.id)?.collectionId).toBe(TEAM));
    expect(api.questions.get(customers.id)?.collectionId).toBe(TEAM);
    // Nothing moved the dashboard, which was already there.
    expect(api.calls.some((call) => call.path === `/api/v1/dashboards/${DASHBOARD_ID}/move`)).toBe(
      false,
    );
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText(/People who open it cannot see/)).toBeNull());
  });

  it("is refused as the server refuses a dashboard someone else changed, and says so", async () => {
    const { api } = office("mine");
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    api.board = { ...api.board, revision: 2 };
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    expect(
      await within(dialog).findByText("Someone changed this dashboard since you opened it."),
    ).toBeTruthy();
    expect(api.board.collectionId).toBe(MINE);
  });
});

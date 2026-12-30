import type { CollectionNode, Question } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerWaits } from "../answer-waits.ts";
import { pickCollection, pressReady } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Sharing a dashboard: it says who can open it, and moves it where others
 * can with the questions on it they could not open, in one request; one
 * already shared tells its author of questions its readers cannot see.
 */

const MINE = "0193b000-0000-7000-8000-0000000f0001";
const TEAM = "0193b000-0000-7000-8000-0000000f0002";
const CASEYS = "0193b000-0000-7000-8000-0000000f0003";
const CASEY = "0193b000-0000-7000-8000-0000000f0004";
const ANALYSTS = "0193b000-0000-7000-8000-0000000f0005";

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

afterEach(() => vi.restoreAllMocks());

describe("sharing a dashboard", () => {
  useBoxes(1200, 800);

  it("moves it where everyone can open it, with the questions on it only its owner could", async () => {
    const { api, orders, customers } = office("mine");
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    expect(
      await within(dialog).findByText("Only you and administrators can open this dashboard."),
    ).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    // The questions in My items move with it; the one already in Team is not named.
    const along = await within(dialog).findByRole("group", {
      name: "These questions on it can move with it:",
    });
    expect(within(along).getByRole("checkbox", { name: "Orders" })).toBeTruthy();
    expect(within(along).getByRole("checkbox", { name: "Customers" })).toBeTruthy();
    expect(within(along).queryByRole("checkbox", { name: "Orders by status" })).toBeNull();

    await pressReady(user, dialog, "Move");
    expect(await within(dialog).findByText("Everyone can open this dashboard.")).toBeTruthy();
    // Itself and its questions in one request, each over the revision read: all or nothing.
    const moves = api.calls.filter((call) => call.path.endsWith("/move"));
    expect(moves.map((call) => [call.path, call.body])).toEqual([
      [
        `/api/v1/dashboards/${DASHBOARD_ID}/move`,
        {
          revision: 1,
          collectionId: TEAM,
          // In the order the server's account lists them: by name.
          questions: [
            { id: customers.id, revision: 1 },
            { id: orders.id, revision: 1 },
          ],
        },
      ],
    ]);
    expect(api.board.collectionId).toBe(TEAM);
  });

  /** Opens Share by the page's own button, not the notice's. */
  async function openShare(user: ReturnType<typeof userEvent.setup>) {
    const [share] = await screen.findAllByRole("button", { name: "Share" });
    await user.click(share as HTMLElement);
    return screen.findByRole("dialog", { name: "Share “Shop overview”" });
  }

  /** Share, on a dashboard of the person's own, with Team chosen to move it to. */
  async function choosingTeam(api: FakeDashboardApi) {
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    await within(dialog).findByRole("group");
    return { user, dialog };
  }

  it("says nothing of its questions after a move until that is read anew", async () => {
    const { api } = office("mine");
    const { user, dialog } = await choosingTeam(api);
    const unsaid = () => {
      expect(within(dialog).queryByRole("group")).toBeNull();
      expect(within(dialog).queryByText(/can open this dashboard/)).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Move them to Team" })).toBeNull();
    };
    // The page reads the dashboard where it now is before the rest that follows a move.
    api.treeGate.close();
    api.previewsGate.close();
    await pressReady(user, dialog, "Move");
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: /Move it to/ })).toBeNull(),
    );
    unsaid();
    api.treeGate.release();
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Done" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
    unsaid();
    api.previewsGate.release();
    await within(dialog).findByText("Everyone can open this dashboard.");
    expect(within(dialog).queryByRole("group")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Move them to Team" })).toBeNull();
  });

  it.each(["answered", "on its way"])(
    "offers questions as the dashboard has them when Share is opened again, what was asked before %s",
    async (before) => {
      const { api, customers } = office("team");
      openDashboard(api);
      const user = userEvent.setup();
      const open = async () => {
        const [share] = await screen.findAllByRole("button", { name: "Share" });
        await user.click(share as HTMLElement);
        return screen.findByRole("dialog", { name: "Share “Shop overview”" });
      };
      if (before === "on its way") api.previewsGate.close();
      let dialog = await openShare(user);
      if (before === "answered") await within(dialog).findByRole("checkbox", { name: "Customers" });
      await pressReady(user, dialog, "Done");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      api.board = {
        ...api.board,
        cards: api.board.cards.filter(
          (card) => card.kind !== "question" || card.questionId !== customers.id,
        ),
      };
      api.previewsGate.close();
      dialog = await openShare(user);
      expect(within(dialog).queryByRole("group")).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Move them to Team" })).toBeNull();
      api.previewsGate.release();
      expect(await within(dialog).findByRole("checkbox", { name: "Orders" })).toBeTruthy();
      expect(within(dialog).queryByRole("checkbox", { name: "Customers" })).toBeNull();
    },
  );

  it.each(["answered", "on its way"])(
    "no longer offers questions a late move took along, what Share asked when opened again %s",
    async (asked) => {
      const { api } = office("team");
      openDashboard(api);
      const user = userEvent.setup();
      let dialog = await openShare(user);
      const move = await within(dialog).findByRole("button", { name: "Move them to Team" });
      api.savesGate.close();
      const waitOver = answerWaits();
      await user.click(move);
      waitOver();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      if (asked === "on its way") api.previewsGate.close();
      dialog = await openShare(user);
      if (asked === "answered")
        await within(dialog).findByRole("button", { name: "Move them to Team" });
      api.savesGate.release();
      expect(await screen.findByText("Moved the questions of “Shop overview”")).toBeTruthy();
      api.previewsGate.release();
      await within(dialog).findByText("Everyone can open this dashboard.");
      await waitFor(() => expect(within(dialog).queryByRole("group")).toBeNull());
      expect(within(dialog).queryByRole("button", { name: "Move them to Team" })).toBeNull();
    },
  );

  it("leaves a question unchecked where it is", async () => {
    const { api, customers } = office("mine");
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    await user.click(await within(dialog).findByRole("checkbox", { name: "Customers" }));
    await pressReady(user, dialog, "Move");
    await within(dialog).findByText("Everyone can open this dashboard.");
    expect(api.questions.get(customers.id)?.collectionId).toBe(MINE);
    // Its author is told, once it is shared, and offered the move again.
    const unseen = await within(dialog).findByRole("group", {
      name: "People who open it cannot see these questions:",
    });
    expect(within(unseen).getAllByRole("checkbox")).toHaveLength(1);
    expect(within(unseen).getByRole("checkbox", { name: "Customers" })).toBeTruthy();
    await pressReady(user, dialog, "Done");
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
    // And the dialog no longer says it.
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Move them to Team" })).toBeNull(),
    );
    await within(dialog).findByText("Everyone can open this dashboard.");
    expect(within(dialog).queryByRole("group")).toBeNull();
    // One request, which leaves the dashboard where it already was.
    expect(api.board.collectionId).toBe(TEAM);
    expect(
      api.calls.filter((call) => call.path.endsWith("/move")).map((call) => call.path),
    ).toEqual([`/api/v1/dashboards/${DASHBOARD_ID}/move`]);
    await pressReady(user, dialog, "Done");
    await waitFor(() => expect(screen.queryByText(/People who open it cannot see/)).toBeNull());
  });

  it("says who of those who can open it can see the data of its cards", async () => {
    const { api } = office("team");
    api.dataSeen.set(TEAM, {
      groups: [{ id: ANALYSTS, name: "Analysts" }],
      others: false,
      questions: 2,
    });
    openDashboard(api);
    const user = userEvent.setup();
    // The page's own Share, not the notice's.
    const [share] = await screen.findAllByRole("button", { name: "Share" });
    await user.click(share as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    expect(
      await within(dialog).findByText(
        "Everyone can open this dashboard, but only Analysts can see the data of 2 of its cards.",
      ),
    ).toBeTruthy();
  });

  it("lists someone else's question unchecked, says they will lose it, and moves it when checked", async () => {
    const { api, orders } = office("mine");
    const theirs: CollectionNode = {
      id: CASEYS,
      name: "Casey Sales's items",
      parentId: null,
      personalOwnerId: CASEY,
      canEdit: true,
      hasChildren: false,
      audience: { kind: "personal" },
    };
    api.collections = [...api.collections, theirs];
    api.names.set(CASEY, "Casey Sales");
    api.opens = () => false;
    const customers = at(QUESTIONS.customers.question, theirs);
    api.questions.set(customers.id, customers);
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Shop overview”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Team"]);
    const along = await within(dialog).findByRole("group", {
      name: "These questions on it can move with it:",
    });
    const casey = within(along).getByRole("checkbox", { name: /^Customers/ }) as HTMLInputElement;
    expect(casey.checked).toBe(false);
    expect(within(along).getByText("Casey Sales will no longer be able to open it.")).toBeTruthy();
    // The person's own question goes with it as before.
    expect(
      (within(along).getByRole("checkbox", { name: "Orders" }) as HTMLInputElement).checked,
    ).toBe(true);
    await user.click(casey);
    await pressReady(user, dialog, "Move");
    await within(dialog).findByText("Everyone can open this dashboard.");
    const move = api.calls.find((call) => call.path.endsWith("/move"));
    expect(move?.body).toMatchObject({
      questions: [
        { id: customers.id, revision: 1 },
        { id: orders.id, revision: 1 },
      ],
    });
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
    await pressReady(user, dialog, "Move");
    expect(
      await within(dialog).findByText(/^Someone saved this dashboard since you opened it\./),
    ).toBeTruthy();
    expect(api.board.collectionId).toBe(MINE);
  });
});

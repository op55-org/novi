import type { CollectionNode, Dashboard, OwnedQuestion } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, id, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * What a dashboard's page does with the whole dashboard, as its row in its
 * collection does: move it, make a copy of it, put it in the trash and
 * take that back. Each is sent for the dashboard as it was when it was
 * asked, and says what it was refused for.
 */

const SHOP = dashboard().collectionId;
const TEAM = "0193b000-0000-7000-8000-0000000f0002";
const OLD = "0193b000-0000-7000-8000-0000000f0006";
const MINE = new FakeDashboardApi().person?.user.personalCollectionId ?? "";
const STALE = /^Someone saved this dashboard since you opened it\./;

const place = (id: string, name: string): CollectionNode => ({
  id,
  name,
  parentId: null,
  personalOwnerId: null,
  canEdit: true,
  hasChildren: false,
  audience: { kind: "everyone" },
});

function shop(changes: Partial<Dashboard> = {}, prepare?: (api: FakeDashboardApi) => void) {
  const api = new FakeDashboardApi();
  api.collections = [...api.collections, place(TEAM, "Team"), place(OLD, "Old")];
  const { question } = QUESTIONS.orders;
  api.board = dashboard({
    description: "What the *team* reads.",
    cards: [
      questionCard(shownOf(question), { x: 0, y: 0, w: 8, h: 4 }, { questionId: question.id }),
    ],
    ...changes,
  });
  prepare?.(api);
  const app = openDashboard(api);
  const user = userEvent.setup();
  return { api, app, user };
}

/** Chooses an entry of the page's menu. */
async function choose(user: UserEvent, entry: string) {
  await user.click(await screen.findByRole("button", { name: "More" }));
  await user.click(await screen.findByRole("menuitem", { name: entry }));
}

/** The bodies sent to one of the dashboard's routes, in order. */
const sent = (api: FakeDashboardApi, action: "move" | "copy" | "trash" | "restore") =>
  api
    .callsTo("POST", new RegExp(`^/api/v1/dashboards/${DASHBOARD_ID}/${action}$`))
    .map((call) => call.body);

const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

useBoxes(1200, 800);
afterEach(() => vi.unstubAllGlobals());

describe("the page's menu", () => {
  it("offers what the person may do with the dashboard", async () => {
    const { user } = shop();
    await user.click(await screen.findByRole("button", { name: "More" }));
    const names = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(names).toEqual(expect.arrayContaining(["Move", "Make a copy", "Move to trash"]));
  });

  it("offers someone who may only see it a copy, into their own items", async () => {
    const actions = {
      rename: false,
      edit: false,
      move: false,
      trash: false,
      restore: false,
      delete: false,
    };
    const { api, user } = shop({ actions }, (fake) => {
      fake.collections.push({
        ...place(MINE, "Mine"),
        personalOwnerId: fake.person?.user.id ?? null,
        audience: { kind: "personal" },
      });
    });
    await user.click(await screen.findByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Make a copy" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Move" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Move to trash" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Make a copy" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Copy “Shop overview”" }));
    // Its field says where the copy goes, and who can open that, before it is made.
    const where = dialog.getByRole("button", { name: /Where it goes/ });
    await waitFor(() => expect(where.textContent).toBe("My items, You and admins"));
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(sent(api, "copy")).toMatchObject([{ collectionId: MINE }]));
  });

  it("offers nothing of the kind while the dashboard is in the trash", async () => {
    const { user } = shop({
      archived: true,
      actions: {
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: true,
        delete: false,
      },
    });
    await user.click(await screen.findByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: "History" });
    for (const name of ["Move", "Make a copy", "Move to trash"])
      expect(screen.queryByRole("menuitem", { name })).toBeNull();
  });
});

describe("Move", () => {
  it("moves it to the collection chosen, over the revision seen, and stays on it", async () => {
    const { api, app, user } = shop();
    await choose(user, "Move");
    const dialog = within(await screen.findByRole("dialog", { name: "Move “Shop overview”" }));
    await user.click(dialog.getByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Team"]);
    await user.click(dialog.getByRole("button", { name: "Move" }));
    expect(await screen.findByText("Moved “Shop overview”")).toBeDefined();
    expect(sent(api, "move")).toEqual([{ revision: 1, collectionId: TEAM }]);
    expect(api.board).toMatchObject({ collectionId: TEAM, revision: 2 });
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("says someone else saved it first, and moves it as it is now when asked again", async () => {
    const { api, user } = shop();
    await choose(user, "Move");
    const dialog = within(await screen.findByRole("dialog", { name: "Move “Shop overview”" }));
    await user.click(dialog.getByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Team"]);
    api.theirs = { ...api.board, name: "Shop, by Bo", revision: 2 };
    await user.click(dialog.getByRole("button", { name: "Move" }));
    expect(await dialog.findByText(STALE)).toBeDefined();
    expect(api.board.collectionId).toBe(SHOP);
    // The page shows theirs beneath, and the next press is asked of that.
    await screen.findByRole("heading", { level: 1, name: "Shop, by Bo", hidden: true });
    await user.click(dialog.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(api.board.collectionId).toBe(TEAM));
    expect(sent(api, "move").map((body) => body?.revision)).toEqual([1, 2]);
  });
});

describe("Make a copy", () => {
  const dialogOf = async () =>
    within(await screen.findByRole("dialog", { name: "Copy “Shop overview”" }));

  it("asks the name, description and collection, and opens the copy", async () => {
    const { api, app, user } = shop();
    const before = structuredClone(api.board);
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    // Nothing is left out, and nothing is said of it.
    expect(dialog.queryByText(/not be copied/)).toBeNull();
    const name = dialog.getByRole("textbox", { name: "Name" });
    expect(name).toHaveProperty("value", "Shop overview (copy)");
    expect(dialog.getByRole("textbox", { name: /Description/ })).toHaveProperty(
      "value",
      "What the *team* reads.",
    );
    await user.clear(name);
    await user.type(name, "Team shop");
    await user.click(dialog.getByRole("button", { name: /Where it goes/ }));
    await pickCollection(user, ["Team"]);
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Team shop" })).toBeDefined();
    expect(sent(api, "copy")).toEqual([
      {
        revision: 1,
        name: "Team shop",
        description: "What the *team* reads.",
        collectionId: TEAM,
      },
    ]);
    const [copy] = api.copies.values();
    expect(app.router.state.location.pathname).toBe(`/dashboard/${copy?.id}`);
    expect(api.board).toEqual(before);
  });

  it("sends one copy however often it is pressed", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    api.savesGate.close();
    const button = dialog.getByRole("button", { name: "Make a copy" });
    await user.click(button);
    await user.click(button);
    await user.type(dialog.getByRole("textbox", { name: "Name" }), "{Enter}");
    api.savesGate.release();
    await screen.findByRole("heading", { level: 1, name: "Shop overview (copy)" });
    expect(sent(api, "copy")).toHaveLength(1);
  });

  it("says a collection it may not go in at that field, until another is chosen", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    const where = () => dialog.getByRole("button", { name: /Where it goes/ });
    await user.click(where());
    await pickCollection(user, ["Old"]);
    api.trashed.add(OLD);
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    const refusal = "That collection is in the trash. Restore it, or choose another collection.";
    expect(await dialog.findAllByText(refusal)).toHaveLength(1);
    expect(where().getAttribute("aria-invalid")).toBe("true");
    await user.click(where());
    await pickCollection(user, ["Team"]);
    expect(dialog.queryByText(refusal)).toBeNull();
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await screen.findByRole("heading", { level: 1, name: "Shop overview (copy)" });
  });

  it("keeps what was typed when someone else saved it first, and copies theirs when asked again", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    const name = dialog.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Mine");
    api.theirs = { ...api.board, name: "Shop, by Bo", cards: [], revision: 2 };
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await dialog.findByText(STALE)).toBeDefined();
    expect(api.copies.size).toBe(0);
    await screen.findByRole("heading", { level: 1, name: "Shop, by Bo", hidden: true });
    expect(name).toHaveProperty("value", "Mine");
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await screen.findByRole("heading", { level: 1, name: "Mine" });
    expect([...api.copies.values()]).toMatchObject([{ name: "Mine", cards: [] }]);
  });

  const PAY = "0193b000-0000-7000-8000-0000000f0011";
  const BONUS = "0193b000-0000-7000-8000-0000000f0012";
  it("offers what theirs is called and says of itself where nothing else was typed", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    const field = (name: RegExp) => dialog.getByRole("textbox", { name });
    await user.type(field(/Description/), " Mine.");
    api.theirs = { ...api.board, name: "Shop, by Bo", description: "Theirs.", revision: 2 };
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await dialog.findByText(STALE)).toBeDefined();
    await screen.findByRole("dialog", { name: "Copy “Shop, by Bo”" });
    expect(field(/Name/)).toHaveProperty("value", "Shop, by Bo (copy)");
    expect(field(/Description/)).toHaveProperty("value", "What the *team* reads. Mine.");
  });

  it("closed while it was on its way, changes nothing of what is asked next", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    api.savesGate.close();
    const copying = await dialogOf();
    await user.click(copying.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(sent(api, "copy")).toHaveLength(1));
    // What it sent is held in view: only Cancel closes it.
    await user.keyboard("{Escape}");
    await user.click(copying.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose(user, "Move to trash");
    const confirm = within(
      await screen.findByRole("alertdialog", { name: "Move “Shop overview” to the trash?" }),
    );
    // Someone renames it. The copy is refused for that, and so is what is confirmed here, which
    // names it as it was.
    api.theirs = { ...api.board, name: "Shop, by Bo", revision: 2 };
    api.savesGate.release();
    await screen.findByRole("heading", { level: 1, name: "Shop, by Bo", hidden: true });
    await settle();
    expect(confirm.getByRole("heading").textContent).toBe("Move “Shop overview” to the trash?");
    await user.click(confirm.getByRole("button", { name: "Move to trash" }));
    expect(await confirm.findByText(STALE)).toBeDefined();
    expect(sent(api, "trash").map((body) => body?.revision)).toEqual([1]);
    expect(api.board.archived).toBe(false);
  });

  it("closed while it was on its way, changes nothing of the copy asked next", async () => {
    const { api, user } = shop();
    await choose(user, "Make a copy");
    api.savesGate.close();
    const copying = await dialogOf();
    await user.click(copying.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(sent(api, "copy")).toHaveLength(1));
    // What it sent is held in view: only Cancel closes it.
    await user.keyboard("{Escape}");
    await user.click(copying.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose(user, "Make a copy");
    const again = await dialogOf();
    api.theirs = { ...api.board, name: "Shop, by Bo", revision: 2 };
    api.savesGate.release();
    await settle();
    expect(again.getByRole("heading").textContent).toBe("Copy “Shop overview”");
    expect(again.queryByText(STALE)).toBeNull();
    expect(again.getByRole("textbox", { name: "Name" })).toHaveProperty(
      "value",
      "Shop overview (copy)",
    );
  });

  /** A card of a question the person may not see, the dashboard's own or not: they are not told. */
  const unseen = (y: number, questionId: string) =>
    questionCard({ available: false }, { x: 0, y, w: 8, h: 4 }, { questionId });
  /** One they may see, one in the trash that they may, and two they may not. */
  const withUnseen = () => {
    const { question } = QUESTIONS.orders;
    const seen = questionCard(
      shownOf(question),
      { x: 0, y: 0, w: 8, h: 4 },
      { questionId: question.id },
    );
    const trashed = questionCard(
      { available: false, message: "This question is in the trash." },
      { x: 0, y: 12, w: 8, h: 4 },
    );
    return shop({ cards: [seen, unseen(4, PAY), unseen(8, BONUS), trashed] });
  };
  const will = (count: 1 | 2) =>
    count === 1
      ? "1 card will not be copied: you can't see it, or it is built on a question that is not copied."
      : "2 cards will not be copied: you can't see them, or they are built on a question that is not copied.";
  const were = (count: 1 | 2) =>
    count === 1
      ? "1 card was not copied: you can't see it, or it is built on a question that was not copied."
      : "2 cards were not copied: you can't see them, or they are built on a question that was not copied.";

  it("says how many cards it leaves out, before it is made and after", async () => {
    const { api, user } = withUnseen();
    await choose(user, "Make a copy");
    // The dialog is described by it, so it is read out with its title.
    const dialog = await screen.findByRole("dialog", {
      name: "Copy “Shop overview”",
      description: will(2),
    });
    await user.click(within(dialog).getByRole("button", { name: "Make a copy" }));
    await screen.findByRole("heading", { level: 1, name: "Shop overview (copy)" });
    expect(await screen.findByText(were(2))).toBeDefined();
    // The card of a question in the trash is there, as it was.
    const [copy] = api.copies.values();
    expect(copy?.cards).toMatchObject([
      { question: { available: true } },
      { question: { available: false } },
    ]);
  });

  it("counts one they may see that is built on one in the trash, and what is built on it", async () => {
    const { question } = QUESTIONS.orders;
    const own = (name: string, on?: string): OwnedQuestion => ({
      id: id(),
      name,
      description: null,
      query:
        on === undefined
          ? question.query
          : {
              type: "structured",
              version: 1,
              datasourceId: question.datasourceId,
              source: { type: "question", questionId: on },
              stages: [{}],
            },
      visualization: question.visualization,
      revision: 1,
    });
    const gone = own("Every order");
    const big = own("Big orders", gone.id);
    const biggest = own("Biggest orders", big.id);
    const whole = own("Orders here");
    const saved = own("Orders, narrowed", question.id);
    const questions = [big, biggest, whole, saved];
    const { api, user } = shop(
      {
        questions,
        cards: questions.map((each, at) =>
          questionCard(
            shownOf(ownedQuestion(each)),
            { x: 0, y: at * 4, w: 8, h: 4 },
            { questionId: each.id },
          ),
        ),
      },
      (made) => {
        made.questions.set(gone.id, { ...ownedQuestion(gone), archived: true });
        for (const each of questions) made.questions.set(each.id, ownedQuestion(each));
      },
    );
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    expect(dialog.getByText(will(2))).toBeDefined();
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await screen.findByText(were(2))).toBeDefined();
    // One built on a question in a collection comes along, still built on that one.
    const [copy] = api.copies.values();
    expect(copy?.questions.map((each) => each.name)).toEqual(["Orders here", "Orders, narrowed"]);
    expect(copy?.questions[1]?.query).toEqual(saved.query);
  });

  it("says what the server left out where that changed since the page was read", async () => {
    const { api, user } = withUnseen();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    expect(dialog.getByText(will(2))).toBeDefined();
    // Someone gave them access to one of the two.
    const { question } = QUESTIONS.customers;
    const cards = api.board.cards.map((card) =>
      card.kind === "question" && card.questionId === BONUS
        ? { ...card, question: shownOf(question) }
        : card,
    );
    api.board = { ...api.board, cards };
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await screen.findByText(were(1))).toBeDefined();
  });

  it("counts them again when someone else saved it first", async () => {
    const { api, user } = withUnseen();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    api.theirs = { ...api.board, cards: [unseen(0, PAY)], revision: 2 };
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    expect(await dialog.findByText(STALE)).toBeDefined();
    expect(await dialog.findByText(will(1))).toBeDefined();
  });

  it("says the copy was made to someone who left the page, and moves nothing", async () => {
    const { api, app, user } = withUnseen();
    await choose(user, "Make a copy");
    const dialog = await dialogOf();
    api.savesGate.close();
    await user.click(dialog.getByRole("button", { name: "Make a copy" }));
    await waitFor(() => expect(sent(api, "copy")).toHaveLength(1));
    await act(() => app.router.navigate({ to: "/collection/$id", params: { id: TEAM } }));
    api.savesGate.release();
    expect(await screen.findByText("Created “Shop overview (copy)”")).toBeDefined();
    expect(screen.getByText(were(2))).toBeDefined();
    await settle();
    expect(app.router.state.location.pathname).toBe(`/collection/${TEAM}`);
  });
});

describe("Move to trash", () => {
  const confirm = async (user: UserEvent) => {
    const dialog = within(
      await screen.findByRole("alertdialog", { name: "Move “Shop overview” to the trash?" }),
    );
    await user.click(dialog.getByRole("button", { name: "Move to trash" }));
    return dialog;
  };

  it("goes to its collection, and Undo takes it out again", async () => {
    const { api, app, user } = shop();
    await choose(user, "Move to trash");
    await confirm(user);
    expect(await screen.findByText("Moved “Shop overview” to the trash")).toBeDefined();
    expect(sent(api, "trash")).toEqual([{ revision: 1 }]);
    expect(api.board.archived).toBe(true);
    expect(app.router.state.location.pathname).toBe(`/collection/${SHOP}`);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.board.archived).toBe(false));
    // Over the revision the trash made: a change since would be refused, not undone.
    expect(sent(api, "restore")).toEqual([{ revision: 2 }]);
  });

  it("trashes nothing over someone else's save, and says so", async () => {
    const { api, app, user } = shop();
    await choose(user, "Move to trash");
    api.theirs = { ...api.board, name: "Shop, by Bo", revision: 2 };
    const dialog = await confirm(user);
    expect(await dialog.findByText(STALE)).toBeDefined();
    expect(api.board.archived).toBe(false);
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
    // What the next press trashes is what the dialog names now.
    await screen.findByRole("alertdialog", { name: "Move “Shop, by Bo” to the trash?" });
    await user.click(dialog.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(api.board.archived).toBe(true));
    expect(sent(api, "trash").map((body) => body?.revision)).toEqual([1, 2]);
  });

  it("leaves someone who went elsewhere where they are", async () => {
    const { api, app, user } = shop();
    await choose(user, "Move to trash");
    api.savesGate.close();
    await confirm(user);
    await waitFor(() => expect(sent(api, "trash")).toHaveLength(1));
    await act(() => app.router.navigate({ to: "/collection/$id", params: { id: TEAM } }));
    api.savesGate.release();
    expect(await screen.findByText("Moved “Shop overview” to the trash")).toBeDefined();
    await settle();
    expect(app.router.state.location.pathname).toBe(`/collection/${TEAM}`);
  });
});

describe("in the trash", () => {
  const actions = {
    rename: false,
    edit: false,
    move: false,
    trash: false,
    restore: true,
    delete: false,
  };
  const restore = () => screen.findByRole("button", { name: "Restore" });
  const LINE = "This dashboard is in the trash.";

  it("is restored where the page says it is in the trash, once however often it is pressed", async () => {
    const { api, app, user } = shop({ archived: true, actions, revision: 4 });
    const button = await restore();
    expect(within(screen.getByRole("note")).getByText(LINE)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    api.savesGate.close();
    await user.click(button);
    await user.click(button);
    api.savesGate.release();
    // Back as it was: what may be done with it is offered again, and the line is gone.
    expect(await screen.findByText("Restored “Shop overview”")).toBeDefined();
    expect(await screen.findByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.queryByText(LINE)).toBeNull();
    expect(sent(api, "restore")).toEqual([{ revision: 4 }]);
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("offers no Restore to someone who may not take it out", async () => {
    shop({ archived: true, actions: { ...actions, restore: false } });
    expect(await screen.findByText(LINE)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("says there what it was refused for, and asks again of the dashboard as it is now", async () => {
    const { api, user } = shop({ archived: true, actions, revision: 4 });
    await restore();
    api.theirs = { ...api.board, name: "Shop, renamed", revision: 6 };
    await user.click(await restore());
    expect((await screen.findByRole("alert")).textContent).toMatch(/Someone saved this dashboard/);
    await screen.findByRole("heading", { level: 1, name: "Shop, renamed" });
    await user.click(await restore());
    expect(await screen.findByText("Restored “Shop, renamed”")).toBeDefined();
    expect(sent(api, "restore")).toEqual([{ revision: 4 }, { revision: 6 }]);
  });

  it("shows the dashboard out of the trash when someone else restored it first", async () => {
    const { api, user } = shop({ archived: true, actions, revision: 4 });
    await restore();
    api.theirs = {
      ...api.board,
      archived: false,
      actions: dashboard().actions,
      revision: 5,
    };
    await user.click(await restore());
    expect(await screen.findByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.queryByText(LINE)).toBeNull();
    expect(api.board.revision).toBe(5);
  });
});

describe("the description", () => {
  const field = () => screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;
  const save = () => screen.getByRole("button", { name: "Save" });
  const edit = async (user: UserEvent) => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
  };

  it("is on the page as it was written, and is changed there with the rest of the draft", async () => {
    const { api, user } = shop({ description: "Read <b>me</b>, *then* the rest." });
    expect(await screen.findByText("Read <b>me</b>, *then* the rest.")).toBeDefined();
    await edit(user);
    await user.clear(field());
    await user.type(field(), "First line{Enter}second");
    await user.type(screen.getByRole("textbox", { name: "Name" }), ", weekly");
    // Its typing is a step of its own.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Shop overview");
    expect(field().value).toBe("First line\nsecond");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves).toMatchObject([
      { revision: 1, name: "Shop overview", description: "First line\nsecond" },
    ]);
    expect(document.querySelector(".dash__description")?.textContent).toBe("First line\nsecond");
  });

  it("puts back on Escape what the field showed, and saves nothing", async () => {
    const { api, user } = shop();
    await edit(user);
    await user.type(field(), " And more.");
    await user.keyboard("{Escape}");
    expect(field().value).toBe("What the *team* reads.");
    expect(save()).toHaveProperty("disabled", true);
    expect(api.saves).toEqual([]);
  });

  it("is added from Add where there is none, and leaves nothing when left empty", async () => {
    const { api, user } = shop({ description: null });
    await edit(user);
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();
    const add = async () => {
      await user.click(screen.getByRole("button", { name: "Add" }));
      await user.click(await screen.findByRole("menuitem", { name: "Description" }));
      await waitFor(() => expect(document.activeElement).toBe(field()));
    };
    await add();
    await user.click(screen.getByRole("textbox", { name: "Name" }));
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();
    await add();
    // Emptied while typing, the field stays under the person's hands.
    await user.type(field(), "O{Backspace}Ours");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.description).toBe("Ours");
  });

  it("says at the field what a save would refuse, and saves once it is mended", async () => {
    const { user } = shop({ description: "d".repeat(10_000) });
    await edit(user);
    await user.type(field(), "d");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("A description can be at most 10,000 characters.")).toBeDefined();
    expect(save()).toHaveProperty("disabled", true);
    await user.type(field(), "{Backspace}");
    expect(screen.queryByText("A description can be at most 10,000 characters.")).toBeNull();
  });
});

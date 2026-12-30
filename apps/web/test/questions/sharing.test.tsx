import type { Item } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { pickCollection, pressReady } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { ordersQuery } from "./fixtures.tsx";
import {
  BO,
  COLLECTION_ID,
  FakeQuestionApi,
  OTHER_COLLECTION_ID,
  openQuestion,
  savedQuestion,
} from "./harness.tsx";

/**
 * A saved question is shared from its own page: Share says who can open it
 * now, copies its link, and moves it where others can open it through the
 * move route; Add to dashboard puts it on one the person may edit.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const QUESTION = "0193b000-0000-7000-8000-00000000d001";

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

/** A dashboard as search lists it, which the person may edit or only see. */
const dashboardItem = (id: string, name: string, edit: boolean): Item => ({
  type: "dashboard",
  id,
  name,
  description: null,
  collectionId: OTHER_COLLECTION_ID,
  dashboardId: null,
  place: { type: "collection", id: OTHER_COLLECTION_ID, name: "Team" },
  display: null,
  archived: false,
  updatedAt: "2026-12-05T10:00:00.000Z",
  revision: 1,
  actions: { rename: edit, edit, move: edit, trash: edit, restore: false, delete: false },
});

function shop() {
  const api = new FakeQuestionApi();
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
  api.questions.set(QUESTION, savedQuestion(QUESTION, "Monthly sales", ordersQuery()));
  return api;
}

describe("sharing a question", () => {
  useBoxes(1200, 800);

  it("says only its owner can open it, and moves it where everyone can, as Move does", async () => {
    const api = shop();
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Monthly sales”" });
    expect(
      await within(dialog).findByText("Only you and administrators can open this question."),
    ).toBeTruthy();

    // Only collections others can open are offered; My items is not one.
    await user.click(within(dialog).getByRole("button", { name: /Move it to/ }));
    const tree = await screen.findByRole("dialog", { name: "Collections" });
    expect(
      (within(tree).getByRole("button", { name: "My items" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await pickCollection(user, ["Sales"]);
    const moves = api.wire.calls.filter((call) => call.path.endsWith("/move"));
    await pressReady(user, dialog, "Move");
    expect(await within(dialog).findByText("Everyone can open this question.")).toBeTruthy();
    const sent = api.wire.calls.filter((call) => call.path.endsWith("/move"));
    expect(sent.length - moves.length).toBe(1);
    expect(sent.at(-1)?.body).toEqual({ revision: 1, collectionId: OTHER_COLLECTION_ID });
    expect(api.questions.get(QUESTION)?.collectionId).toBe(OTHER_COLLECTION_ID);
    // Shared, it offers nothing more to move.
    expect(within(dialog).queryByRole("button", { name: /Move it to/ })).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    // (The clipboard user-event gives the page.)
    expect(await navigator.clipboard.readText()).toMatch(new RegExp(`/question/${QUESTION}$`));
    expect(within(dialog).getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it.each([
    {
      who: "named",
      data: {
        groups: [
          { id: "0193b000-0000-7000-8000-0000000e0001", name: "Analysts" },
          { id: "0193b000-0000-7000-8000-0000000e0002", name: "Sales" },
        ],
        others: false,
        questions: 1,
      },
      there: "There, only Analysts and Sales could see its data.",
      after: "Everyone can open this question, but only Analysts and Sales can see its data.",
    },
    {
      who: "the person may not know by name",
      data: { groups: [], others: true, questions: 1 },
      there: "There, only some groups could see its data.",
      after: "Everyone can open this question, but only some groups can see its data.",
    },
    {
      who: "none",
      data: { groups: [], others: false, questions: 1 },
      there: "There, only administrators could see its data.",
      after: "Everyone can open this question, but only administrators can see its data.",
    },
  ])("says who can see its data where some who can open it cannot: $who", async (seen) => {
    const api = shop();
    api.dataSeen.set(OTHER_COLLECTION_ID, seen.data);
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Monthly sales”" });
    expect(
      await within(dialog).findByText("Only you and administrators can open this question."),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Sales"]);
    expect(await within(dialog).findByText(seen.there)).toBeTruthy();
    await pressReady(user, dialog, "Move");
    expect(await within(dialog).findByText(seen.after)).toBeTruthy();
  });

  it("says, before moving someone else's question, that they will no longer be able to open it", async () => {
    const api = shop();
    const bos = "01a24000-0000-7000-8000-0000000000b1";
    api.collections = [
      ...api.collections,
      {
        id: bos,
        name: "Bo's personal collection",
        parentId: null,
        personalOwnerId: BO.user.id,
        canEdit: true,
        hasChildren: false,
        audience: { kind: "personal" },
      },
    ];
    const question = api.questions.get(QUESTION);
    if (!question) throw new Error("No question.");
    api.questions.set(QUESTION, { ...question, collectionId: bos, audience: { kind: "personal" } });
    api.opens = () => false;
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Monthly sales”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    expect(await within(dialog).findByText("Bo will no longer be able to open it.")).toBeTruthy();
    // It may still be moved: the line says what the move does.
    expect(
      (within(dialog).getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("says where it was chosen that only the person who made it may make it private", async () => {
    const api = shop();
    const question = api.questions.get(QUESTION);
    if (!question) throw new Error("No question.");
    // In Sales, made by Bo.
    api.questions.set(QUESTION, {
      ...question,
      collectionId: OTHER_COLLECTION_ID,
      audience: { kind: "everyone" },
      createdBy: { id: BO.user.id, name: BO.user.name },
    });
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Monthly sales”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["My items"]);
    expect(
      await within(dialog).findByText(
        "Only the person who made it or an administrator can make this private.",
      ),
    ).toBeTruthy();
    expect(
      (within(dialog).getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.wire.calls.filter((call) => call.path.endsWith("/move"))).toEqual([]);
  });

  it("says whom to ask where the person may add to no shared collection", async () => {
    const api = shop();
    api.collections = api.collections.map((node) =>
      node.id === OTHER_COLLECTION_ID ? { ...node, canEdit: false } : node,
    );
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Monthly sales”" });
    expect(
      await within(dialog).findByText(
        "There is no shared collection you can add to. Ask an administrator.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Move" })).toBeNull();
  });

  it("is refused as the server refuses a move someone else got ahead of, and says so", async () => {
    const api = shop();
    openQuestion(api, `/question/${QUESTION}`);
    // Its answer first: one that came after the rename below would say so, the page would read
    // the question again, and the move would go on top of the rename and not meet it.
    await screen.findByText("3");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Share" }));
    const dialog = await screen.findByRole("dialog", { name: "Share “Monthly sales”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move it to/ }));
    await pickCollection(user, ["Sales"]);
    // Someone renames it meanwhile: the move meets the server's conflict, and the person chooses.
    const theirs = api.questions.get(QUESTION);
    if (theirs) api.questions.set(QUESTION, { ...theirs, name: "Sales by month", revision: 2 });
    await pressReady(user, dialog, "Move");
    expect(await screen.findByText("Someone else saved this question")).toBeTruthy();
    expect(api.questions.get(QUESTION)?.collectionId).toBe(COLLECTION_ID);
  });
});

describe("adding a saved question to a dashboard", () => {
  useBoxes(1200, 800);

  it("offers the dashboards the person may edit, and opens the one chosen with the question on it", async () => {
    const api = shop();
    api.dashboards = [
      dashboardItem("0193b000-0000-7000-8000-00000000e001", "Sales overview", true),
      dashboardItem("0193b000-0000-7000-8000-00000000e002", "Board pack", false),
    ];
    const tab = openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add to dashboard" }));
    const dialog = await screen.findByRole("dialog", { name: "Add to dashboard" });
    const list = await within(dialog).findByRole("listbox", { name: "Dashboards you can edit" });
    // One the person may only see is not offered.
    expect(within(list).queryByRole("option", { name: "Board pack" })).toBeNull();
    await user.click(within(list).getByRole("option", { name: "Sales overview Team" }));
    await waitFor(() =>
      expect(tab.router.state.location.pathname).toBe(
        "/dashboard/0193b000-0000-7000-8000-00000000e001",
      ),
    );
    expect(tab.router.state.location.search).toMatchObject({ "~add": QUESTION });
  });

  it("is offered beside Share, or where the header has no room in the menu, never in both", async () => {
    const viewport = (width: number) =>
      act(() => (window as Happy).happyDOM?.setViewport({ width, height: 900 }));
    const user = userEvent.setup();
    const before = window.innerWidth;
    try {
      viewport(1440);
      openQuestion(shop(), `/question/${QUESTION}`);
      const button = await screen.findByRole("button", { name: "Add to dashboard" });
      expect(button.previousElementSibling?.textContent).toBe("Share");
      await user.click(screen.getByRole("button", { name: "More" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).queryByRole("menuitem", { name: "Add to dashboard" })).toBeNull();
      await user.keyboard("{Escape}");
      viewport(820);
      expect(screen.queryByRole("button", { name: "Add to dashboard" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "More" }));
      const first = within(await screen.findByRole("menu")).getAllByRole("menuitem")[0];
      expect(first?.textContent).toBe("Add to dashboard");
    } finally {
      viewport(before);
    }
  });

  it("says the dashboards could not be loaded, with Retry, never that there are none", async () => {
    const api = shop();
    api.dashboards = [
      dashboardItem("0193b000-0000-7000-8000-00000000e001", "Sales overview", true),
    ];
    openQuestion(api, `/question/${QUESTION}`);
    const user = userEvent.setup();
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/search$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add to dashboard" }));
    const dialog = await screen.findByRole("dialog", { name: "Add to dashboard" });
    expect(await within(dialog).findByText("Novi could not load the dashboards")).toBeDefined();
    expect(within(dialog).queryByText(/No dashboards/)).toBeNull();
    recover();
    await user.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(
      await within(dialog).findByRole("option", { name: "Sales overview Team" }),
    ).toBeDefined();
  });
});

import type { CardInput, CardWiring, Dashboard, Parameter } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import {
  columnTarget,
  DASHBOARD_ID,
  dashboard,
  parameter,
  questionCard,
  textCard,
} from "./fixtures.ts";
import {
  addFilter,
  column,
  FakeDashboardApi,
  filterQuestions,
  openDashboard,
  QUESTIONS,
  question,
  STORED_FILTER_REFUSED,
  shownOf,
  tableReads,
} from "./harness.tsx";

/**
 * Editing a dashboard on its own page: placing cards from the keyboard,
 * adding each kind of card, adding a filter that wires itself, and a save
 * that someone else's save got ahead of.
 */

const ORDERS = "0193b000-0000-7000-8000-0000000d0001";
const BY_STATUS = "0193b000-0000-7000-8000-0000000d0002";
const CUSTOMERS = "0193b000-0000-7000-8000-0000000d0003";
const HIDDEN = "0193b000-0000-7000-8000-0000000d0004";

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          id: ORDERS,
          questionId: QUESTIONS.orders.question.id,
        },
      ),
      questionCard({ available: false }, { x: 0, y: 4, w: 6, h: 4 }, { id: HIDDEN }),
      questionCard(
        shownOf(QUESTIONS.byStatus.question),
        { x: 12, y: 0, w: 12, h: 7 },
        {
          id: BY_STATUS,
          questionId: QUESTIONS.byStatus.question.id,
        },
      ),
      questionCard(
        shownOf(QUESTIONS.customers.question),
        { x: 12, y: 7, w: 12, h: 4 },
        {
          id: CUSTOMERS,
          questionId: QUESTIONS.customers.question.id,
        },
      ),
    ],
  });
  return api;
}

async function editing(api: FakeDashboardApi) {
  const app = openDashboard(api);
  await screen.findByRole("region", { name: "Orders" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  // The editor's grid is loaded when editing starts.
  await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
  return { app, user };
}

const saved = (api: FakeDashboardApi) => {
  const document = api.saves.at(-1);
  if (!document) throw new Error("Nothing was saved.");
  return document;
};
const cardIn = (cards: readonly CardInput[], id: string) => cards.find((card) => card.id === id);

describe("editing a dashboard", () => {
  useBoxes(1200, 800);

  it.each(["Plan\u202e", "خطة المبيعات"])(
    "isolates a link destination from the label %s in view and edit",
    async (title) => {
      const api = shop();
      api.board.cards.push({
        id: "0193b000-0000-7000-8000-0000000d0011",
        kind: "link",
        x: 0,
        y: 20,
        w: 8,
        h: 2,
        tabId: null,
        title,
        url: "https://evil.example\\@good.example/",
      });
      openDashboard(api);
      const link = await screen.findByRole("link", { name: /Plan|خطة/ });
      expect(link.getAttribute("href")).toBe("https://evil.example/@good.example/");
      function check() {
        expect(screen.getByText(title).closest("bdi")?.dir).toBe("auto");
        expect(screen.getByText("(evil.example)").closest("bdi")?.dir).toBe("ltr");
      }
      check();
      await userEvent.setup().click(screen.getByRole("button", { name: "Edit" }));
      await screen.findByRole("button", { name: "Save" });
      await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
      check();
    },
  );

  it("shows the name from its start wherever it is scrolled to, unless someone types in it", async () => {
    const { user } = await editing(shop());
    const name = screen.getByRole("textbox", { name: "Name" });
    const scrollTo = (left: number) => {
      name.scrollLeft = left;
      fireEvent.scroll(name);
      return name.scrollLeft;
    };
    expect(scrollTo(300)).toBe(0);
    await user.click(name);
    expect(scrollTo(300)).toBe(300);
    await user.tab();
    expect(scrollTo(200)).toBe(0);
  });

  it("moves and resizes a card from the keyboard, says so, undoes it, and saves it", async () => {
    const api = shop();
    const { user } = await editing(api);
    const orders = screen.getByRole("region", { name: "Orders" });
    orders.focus();
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByText("Orders: column 2, row 1")).toBeDefined();
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    expect(await screen.findByText("Orders: 6 columns wide, 5 rows tall")).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Redo" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const document = saved(api);
    expect(document.revision).toBe(1);
    expect(cardIn(document.cards, ORDERS)).toMatchObject({ x: 1, y: 0, w: 6, h: 5 });
    // The card under it made room.
    expect(cardIn(document.cards, HIDDEN)).toMatchObject({ x: 0, y: 5 });
    expect(await screen.findByText("Saved")).toBeDefined();
  });

  it("adds each kind of card in the first free space, and saves them", async () => {
    const api = shop();
    const revenue = {
      ...question(
        "0193b000-0000-7000-8000-00000000a010",
        "Revenue",
        QUESTIONS.orders.question.query,
      ),
      resultColumns: [column("sum_total", "Sum of Total", "aggregation", "decimal")],
    };
    api.questions.set(revenue.id, revenue);
    const { user } = await editing(api);

    // A saved question, found by its name.
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    await user.type(screen.getByRole("combobox", { name: "Search questions" }), "Rev");
    await user.click(await screen.findByRole("option", { name: /Revenue/ }));
    await user.click(screen.getByRole("button", { name: "Add 1" }));
    expect(await screen.findByRole("region", { name: "Revenue" })).toBeDefined();

    // Text, written in Markdown in place.
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Text" }));
    await user.type(
      screen.getByRole("textbox", { name: "Text, in Markdown" }),
      "Refunds show as **Returned**.",
    );
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect((await screen.findByText("Returned")).tagName).toBe("STRONG");

    // A heading, typed where it shows.
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Heading" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Heading" })),
    );
    await user.keyboard("Customers");

    // A link.
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Link" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a link" });
    await user.type(
      within(dialog).getByRole("textbox", { name: "Address" }),
      "javascript:alert(1)",
    );
    await user.click(within(dialog).getByRole("button", { name: "Add link" }));
    expect(
      within(dialog).getByText("Give an address starting with https://, http://, or mailto:"),
    ).toBeDefined();
    await user.clear(within(dialog).getByRole("textbox", { name: "Address" }));
    await user.type(
      within(dialog).getByRole("textbox", { name: "Address" }),
      "https://example.com/pricing",
    );
    await user.type(within(dialog).getByRole("textbox", { name: /Text/ }), "Pricing guide");
    await user.click(within(dialog).getByRole("button", { name: "Add link" }));
    // While editing, a link is not followed: a click there selects the card.
    expect(await screen.findByRole("region", { name: "Pricing guide" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.getByRole("link", { name: /Pricing guide/ }).getAttribute("href")).toBe(
      "https://example.com/pricing",
    );
    const added = saved(api).cards.slice(4);
    expect(added.map((card) => card.kind)).toEqual(["question", "text", "heading", "link"]);
    // A number is small and goes in the first space free, beside Orders.
    expect(added[0]).toMatchObject({ questionId: revenue.id, x: 6, y: 0, w: 6, h: 4 });
    expect(added[1]).toMatchObject({ text: "Refunds show as **Returned**.", w: 12, h: 3 });
    expect(added[2]).toMatchObject({ text: "Customers", w: 24, h: 1 });
    expect(added[3]).toMatchObject({ url: "https://example.com/pricing", title: "Pricing guide" });
  });

  it("adds several saved questions at once, in the order checked, as one step of undo", async () => {
    const api = shop();
    const made = ["Revenue", "Refunds", "Margin"].map((name, index) =>
      question(
        `0193b000-0000-7000-8000-00000000a0${20 + index}`,
        name,
        QUESTIONS.orders.question.query,
      ),
    );
    for (const each of made) api.questions.set(each.id, each);
    const [revenue, refunds, margin] = made;
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    const picker = await screen.findByRole("dialog", { name: "Add a question" });
    expect(within(picker).getByRole("listbox").getAttribute("aria-multiselectable")).toBe("true");
    const option = (name: string) =>
      within(picker).findByRole("option", { name: new RegExp(name) });
    // Nothing checked, nothing to add.
    expect(within(picker).getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(true);

    // Checked by a click, unchecked by another, and checked again.
    await user.click(await option("Refunds"));
    expect((await option("Refunds")).getAttribute("aria-selected")).toBe("true");
    await user.click(await option("Revenue"));
    await user.click(await option("Refunds"));
    expect((await option("Refunds")).getAttribute("aria-selected")).toBe("false");
    await user.click(await option("Refunds"));
    // A search keeps what is checked, and Enter checks the option the keyboard is on.
    const field = within(picker).getByRole("combobox", { name: "Search questions" });
    await user.type(field, "Marg");
    await waitFor(() => expect(within(picker).getAllByRole("option")).toHaveLength(1));
    await user.keyboard("{Enter}");
    expect((await option("Margin")).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("region", { name: "Margin" })).toBeNull();
    await user.click(within(picker).getByRole("button", { name: "Add 3" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    for (const name of ["Revenue", "Refunds", "Margin"]) {
      expect(await screen.findByRole("region", { name })).toBeDefined();
    }
    // One Undo takes all three back, and one Redo brings them.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    for (const name of ["Revenue", "Refunds", "Margin"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
    }
    expect(screen.getByRole("region", { name: "Orders" })).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(await screen.findByRole("region", { name: "Margin" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const added = saved(api).cards.slice(4);
    expect(added.map((card) => ("questionId" in card ? card.questionId : card.kind))).toEqual([
      revenue?.id,
      refunds?.id,
      margin?.id,
    ]);
  });

  it("adds the questions it can read, and says by name which one it could not", async () => {
    const api = shop();
    const made = ["Revenue", "Refunds"].map((name, index) =>
      question(
        `0193b000-0000-7000-8000-00000000a0${30 + index}`,
        name,
        QUESTIONS.orders.question.query,
      ),
    );
    for (const each of made) api.questions.set(each.id, each);
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    const picker = await screen.findByRole("dialog", { name: "Add a question" });
    await user.click(await within(picker).findByRole("option", { name: /Revenue/ }));
    await user.click(await within(picker).findByRole("option", { name: /Refunds/ }));
    // Someone put Revenue in the trash since the list was read.
    api.questions.delete(made[0]?.id ?? "");
    await user.click(within(picker).getByRole("button", { name: "Add 2" }));

    expect(await screen.findByRole("region", { name: "Refunds" })).toBeDefined();
    expect(await screen.findByText("Novi could not add Revenue")).toBeDefined();
    expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
  });

  it("offers the questions a person may see before they have opened or typed anything", async () => {
    const api = shop();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    expect((await screen.findAllByRole("option")).length).toBe(api.questions.size);
  });

  it("offers the questions a person opened recently first, and each once", async () => {
    const api = shop();
    const revenue = question(
      "0193b000-0000-7000-8000-00000000a011",
      "Revenue",
      QUESTIONS.orders.question.query,
    );
    api.questions.set(revenue.id, revenue);
    api.opened.add(revenue.id);
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    const options = await screen.findAllByRole("option");
    expect(options[0]?.textContent).toContain("Revenue");
    expect(options.length).toBe(api.questions.size);
  });

  it("leaves the keyboard in a list opened before a card just added is on the page", async () => {
    const { user } = await editing(shop());
    const frames = new Map<number, FrameRequestCallback>();
    const asked = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(frames.size + 1, callback);
      return frames.size;
    });
    const taken = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => void frames.set(id, () => {}));
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Heading" }));
    await screen.findByRole("textbox", { name: "Heading" });
    await user.click(screen.getByRole("button", { name: "Add a filter" }));
    const list = await screen.findByRole("dialog", { name: "Add a filter" });
    asked.mockRestore();
    taken.mockRestore();
    act(() => {
      for (const frame of frames.values()) frame(performance.now());
    });
    expect(list.contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("dialog", { name: "Add a filter" })).toBe(list);
  });

  it("puts the keyboard in the first heading of an empty dashboard, once the editor's grid has it", async () => {
    const api = new FakeDashboardApi();
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a question" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Heading" }));
    await waitFor(() => {
      expect(document.querySelector(".dash-edit-grid")).not.toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Heading" }));
    });
    await user.keyboard("Sales");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(saved(api).cards).toMatchObject([{ kind: "heading", text: "Sales" }]);
  });

  it("builds a new question for the dashboard, keeping what was being edited", async () => {
    const api = shop();
    const { app, user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "New question" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/question/new"));
    expect(app.router.state.location.search).toMatchObject({ dashboard: DASHBOARD_ID });
  });

  it("adds a filter on a column, wired at once to every card that has it", async () => {
    const api = shop();
    const { user } = await editing(api);
    // What each question offers is read while editing.
    // A card reads each table: one request reads them both, and no second round is needed.
    await waitFor(() => expect(tableReads(api)).toEqual([["orders", "customers"]]));

    const drawer = await addFilter(user, "Created at");
    const choice = await filterQuestions(user, drawer);
    expect(choice("Orders").textContent).toContain("Created at");
    expect(choice("Orders by status").textContent).toContain("Created at");
    expect(choice("Customers").textContent).toContain("No matching column");
    expect(
      choice("Customers").hasAttribute("disabled") ||
        choice("Customers").getAttribute("data-disabled") !== null,
    ).toBe(true);
    expect(choice("A question you don't have access to").textContent).toContain("Not filtered");

    // Not filtered on one card.
    await user.click(choice("Orders by status"));
    await user.click(await screen.findByRole("option", { name: "Not filtered" }));
    await user.click(within(drawer).getByRole("button", { name: "Close" }));

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const document = saved(api);
    expect(document.parameters).toMatchObject([
      { name: "Created at", slug: "created-at", type: "date-range" },
    ]);
    const parameterId = document.parameters[0]?.id;
    expect(cardIn(document.cards, ORDERS)).toMatchObject({
      wiring: [
        {
          parameterId,
          target: { type: "column", stage: 0, column: { type: "column", name: "created_at" } },
        },
      ],
    });
    expect(cardIn(document.cards, BY_STATUS)).not.toHaveProperty("wiring");
    // The new filter is in the bar.
    expect(
      within(screen.getByRole("group", { name: "Filters" })).getByRole("button", {
        name: /^Created at/,
      }),
    ).toBeDefined();
  });

  it("keeps the revision editing began on through a background read, so Save meets the conflict", async () => {
    const api = shop();
    const { app, user } = await editing(api);
    await user.clear(screen.getByRole("textbox", { name: "Name" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Shop, weekly");
    api.board = { ...api.board, revision: 2, name: "Shop (theirs)" };
    await app.queryClient.refetchQueries({ queryKey: ["api"] });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.method === "GET" && call.path.endsWith(DASHBOARD_ID)),
      ).toHaveLength(2),
    );
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Shop, weekly",
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByRole("dialog", { name: "Someone else saved this dashboard" }),
    ).toBeDefined();
    expect(saved(api).revision).toBe(1);
    expect(api.board.name).toBe("Shop (theirs)");
  });

  it("waits for the person's choice through a reload, and asks it again", async () => {
    const api = shop();
    const { app, user } = await editing(api);
    await user.clear(screen.getByRole("textbox", { name: "Name" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Shop, weekly");
    api.theirs = { ...api.board, revision: 2, name: "Shop (theirs)" };
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });

    app.unmount();
    openDashboard(api, undefined, undefined, { reload: true });
    const again = await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });
    expect(
      (screen.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement).value,
    ).toBe("Shop, weekly");
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(saved(api)).toMatchObject({ revision: 2, name: "Shop, weekly" });
  });

  it("brings back changes whose save was on its way at a reload, unless the server took it", async () => {
    const api = shop();
    const first = await editing(api);
    await first.user.clear(screen.getByRole("textbox", { name: "Name" }));
    await first.user.type(screen.getByRole("textbox", { name: "Name" }), "Shop, weekly");
    api.savesGate.close();
    await first.user.click(screen.getByRole("button", { name: "Save" }));
    first.app.unmount();
    // Not answered yet: the changes come back to be saved.
    const second = openDashboard(api, undefined, undefined, { reload: true });
    expect(((await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement).value).toBe(
      "Shop, weekly",
    );
    // The server takes the first save after all: the next reload finds it saved, and keeps nothing.
    api.savesGate.release();
    await waitFor(() => expect(api.board.name).toBe("Shop, weekly"));
    second.unmount();
    openDashboard(api, undefined, undefined, { reload: true });
    expect(await screen.findByRole("heading", { level: 1, name: "Shop, weekly" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
  });

  it("keeps my changes on top of someone else's save, losing neither", async () => {
    const api = shop();
    const { user } = await editing(api);
    await user.clear(screen.getByRole("textbox", { name: "Name" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "Shop, weekly");

    const theirs: Dashboard = {
      ...api.board,
      revision: 2,
      name: "Shop (theirs)",
      cards: [...api.board.cards, textCard("Their note", { x: 6, y: 0, w: 6, h: 3 })],
    };
    api.theirs = theirs;
    await user.click(screen.getByRole("button", { name: "Save" }));
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else saved this dashboard",
    });
    // Focus starts on the choice that loses nothing.
    await waitFor(() =>
      expect(globalThis.document.activeElement).toBe(
        within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
      ),
    );
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Their note")).toBeDefined();
    // Both of us renamed it: mine is kept, and the person is told once.
    expect(await screen.findByText("Yours replaced their changes to the name")).toBeDefined();
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Shop, weekly",
    );

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const document = saved(api);
    expect(document.revision).toBe(2);
    expect(document.name).toBe("Shop, weekly");
    expect(document.cards.some((card) => card.kind === "text" && card.text === "Their note")).toBe(
      true,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Shop, weekly" })).toBeDefined();
  });

  it("discards back to the dashboard as it was", async () => {
    const api = shop();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Options for Customers" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(screen.queryByRole("region", { name: "Customers" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("region", { name: "Customers" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Edit" })).toBeDefined();
    expect(api.saves).toHaveLength(0);
  });

  it("adds tabs, and asks where a removed tab's cards go", async () => {
    const api = shop();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Tab" }));
    const tabs = screen.getByRole("tablist", { name: "Tabs" });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Tab 1", "Tab 2"]);
    // The new tab is shown, empty; the cards so far are on the first.
    expect(within(tabs).getByRole("tab", { name: "Tab 2" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByRole("region", { name: "Orders" })).toBeNull();

    await user.click(within(tabs).getByRole("tab", { name: "Tab 1" }));
    await user.click(screen.getByRole("button", { name: "Options for Tab 1" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove “Tab 1”?" });
    expect(within(dialog).getByRole("radio", { name: "Move to Tab 2" })).toBeDefined();
    await user.click(within(dialog).getByRole("button", { name: "Remove tab" }));
    // One tab left: its cards stay, and the dashboard needs no tabs.
    await user.click(screen.getByRole("button", { name: "Options for Tab 2" }));
    await user.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(await screen.findByRole("region", { name: "Orders" })).toBeDefined();
  });
});

describe("placing a question on a dashboard that has filters", () => {
  useBoxes(1200, 800);

  const status = parameter("Status", "text", { id: "status" });

  /** Orders by SQL, whose variable takes one Status. */
  function bySql(options: { parameters?: Parameter[]; wiring?: CardWiring[] } = {}) {
    const api = new FakeDashboardApi();
    const saved = QUESTIONS.orders.question;
    const sql = question(saved.id, "Orders", {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: saved.datasourceId,
      text: "select id from orders where {{state}}",
      tags: [
        {
          name: "state",
          kind: "field-filter",
          type: "text",
          field: { schema: null, table: "orders", column: "status" },
        },
      ],
    });
    api.questions.set(sql.id, sql);
    api.board = dashboard({
      parameters: options.parameters ?? [],
      cards: [
        questionCard(
          shownOf(sql),
          { x: 0, y: 0, w: 6, h: 4 },
          { id: ORDERS, questionId: sql.id, wiring: options.wiring ?? [] },
        ),
      ],
    });
    return api;
  }

  it("adds a filter of text that the only card's SQL takes, which Save takes too", async () => {
    const api = bySql();
    const { user } = await editing(api);
    const drawer = await addFilter(user, "Status");
    const settings = within(drawer);
    const card = await filterQuestions(user, drawer);
    const choices = () => card("Orders");
    expect(choices().textContent).toContain("{{state}}");
    const several = settings.getByRole("switch", { name: "Several values" });
    expect(several.getAttribute("aria-checked")).toBe("false");
    await user.click(settings.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const [filter] = api.board.parameters;
    expect(filter).toMatchObject({ name: "Status", type: "text", values: { source: "targets" } });
    expect(filter?.multiple).toBeUndefined();
    expect(cardIn(saved(api).cards, ORDERS)).toMatchObject({
      wiring: [{ parameterId: filter?.id, target: { type: "tag", name: "state" } }],
    });

    // Asked for several, it is marked, and Save is refused as the server refuses it.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.click(screen.getByRole("button", { name: /^Status/ }));
    const again = within(await screen.findByRole("dialog", { name: "Status" }));
    await user.click(again.getByRole("switch", { name: "Several values" }));
    expect(again.getByRole("combobox", { name: "Orders" }).textContent).toContain(
      "No longer matches",
    );
    await user.click(again.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      (await screen.findAllByText(/The filter “Status” can ask for more than one value/)).length,
    ).toBeGreaterThan(0);
    expect(api.board.revision).toBe(2);
  });

  it("marks an incompatible SQL wire without saying the column is gone", async () => {
    const wiring = [{ parameterId: status.id, target: { type: "tag" as const, name: "state" } }];
    const { user } = await editing(bySql({ parameters: [status], wiring }));
    await user.click(screen.getByRole("button", { name: /^Status/ }));
    const drawer = await screen.findByRole("dialog", { name: "Status" });
    const settings = within(drawer);
    const card = await filterQuestions(user, drawer);
    const choices = () => card("Orders");
    await waitFor(() => expect(choices().textContent).toContain("{{state}}"));
    await user.click(settings.getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Is not" }));
    expect(choices().textContent).toContain("No longer matches");
    await user.click(settings.getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Is" }));
    expect(choices().textContent).toContain("{{state}}");
  });

  /** A question of orders that is on no card yet. */
  const revenue = {
    ...question("0193b000-0000-7000-8000-00000000a010", "Revenue", QUESTIONS.orders.question.query),
    resultColumns: [column("sum_total", "Sum of Total", "aggregation", "decimal")],
  };

  /** Orders, wired to Status by its column. */
  function filtered() {
    const api = new FakeDashboardApi();
    api.questions.set(revenue.id, revenue);
    api.board = dashboard({
      parameters: [status],
      cards: [
        questionCard(
          shownOf(QUESTIONS.orders.question),
          { x: 0, y: 0, w: 6, h: 4 },
          {
            id: ORDERS,
            questionId: QUESTIONS.orders.question.id,
            wiring: [{ parameterId: status.id, target: columnTarget("status") }],
          },
        ),
      ],
    });
    return api;
  }

  async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
    const picker = await screen.findByRole("dialog");
    await user.type(within(picker).getByRole("combobox", { name: "Search questions" }), name);
    await user.click(await within(picker).findByRole("option", { name: new RegExp(name) }));
    // Adding takes several, and adds them on Add; replacing takes the one clicked.
    const add = within(picker).queryByRole("button", { name: "Add 1" });
    if (add) await user.click(add);
  }

  it("wires a question added to the filters at once, and Undo takes back the card and its wires", async () => {
    const api = filtered();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    await choose(user, "Revenue");
    expect(await screen.findByRole("region", { name: "Revenue" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByRole("region", { name: "Revenue" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(await screen.findByRole("region", { name: "Revenue" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    const added = saved(api).cards.find(
      (card) => "questionId" in card && card.questionId === revenue.id,
    );
    expect(added).toMatchObject({
      wiring: [{ parameterId: status.id, target: columnTarget("status") }],
    });
  });

  it("runs a card it adds with the draft's filters before the save", async () => {
    const api = filtered();
    api.answer = (questionId, values) =>
      QUESTIONS.orders.answer(questionId === revenue.id && values.status === "Paid" ? 7 : 3);
    const app = openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid`);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    await choose(user, "Revenue");
    const added = await screen.findByRole("region", { name: "Revenue" });
    await waitFor(() => expect(within(added).getByText("7")).toBeDefined());
    const asked = api.runs.at(-1);
    expect(asked?.parameters).toEqual({ status: "Paid" });
    expect(asked?.draft?.cards).toEqual([
      expect.objectContaining({
        questionId: revenue.id,
        wiring: [{ parameterId: status.id, target: columnTarget("status") }],
      }),
    ]);
    expect(app.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("fails a card it adds alone, naming the filter, for a wire the person may not make", async () => {
    const api = filtered();
    api.unwirable.add(status.id);
    openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid`);
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(orders).getByText("1")).toBeDefined());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: "Saved question" }));
    await choose(user, "Revenue");
    const refused = await screen.findByRole("region", { name: "Revenue" });
    expect(
      await within(refused).findByText(/You may not filter this card by “Status”/),
    ).toBeDefined();
    // Orders, wired as saved, keeps its answer.
    expect(within(orders).getByText("1")).toBeDefined();
  });

  it("wires a question that replaces a card's to the filters the card had", async () => {
    const api = filtered();
    const { user } = await editing(api);
    const card = screen.getByRole("region", { name: "Orders" });
    await user.click(within(card).getByRole("button", { name: "Options for Orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Replace question" }));
    await choose(user, "Revenue");
    expect(await screen.findByRole("region", { name: "Revenue" })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(cardIn(saved(api).cards, ORDERS)).toMatchObject({
      questionId: revenue.id,
      wiring: [{ parameterId: status.id, target: columnTarget("status") }],
    });
  });
});

describe("a filter stored on a dashboard with a card the person may not see", () => {
  useBoxes(1200, 800);

  const status = parameter("Status", "text", { id: "status" });

  /** Orders wired to Status, and a card whose question the person may not see. */
  function withHidden() {
    const api = new FakeDashboardApi();
    api.board = dashboard({
      parameters: [status],
      cards: [
        questionCard(
          shownOf(QUESTIONS.orders.question),
          { x: 0, y: 0, w: 6, h: 4 },
          {
            id: ORDERS,
            questionId: QUESTIONS.orders.question.id,
            wiring: [{ parameterId: status.id, target: columnTarget("status") }],
          },
        ),
        questionCard({ available: false }, { x: 6, y: 0, w: 6, h: 4 }, { id: HIDDEN }),
      ],
    });
    return api;
  }

  it("says why one taken off is not saved, and saves nothing", async () => {
    const api = withHidden();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: /^Status/ }));
    await user.click(await screen.findByRole("button", { name: "Remove filter" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Novi could not save the dashboard")).toBeDefined();
    expect(screen.getAllByText(STORED_FILTER_REFUSED).length).toBeGreaterThan(0);
    expect(api.saves.map((saved) => saved.parameters)).toEqual([[]]);
    // Nothing saved: the dashboard keeps its filter, and the draft stays open to change.
    expect(api.board.parameters).toEqual([status]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDefined();
  });

  it("names one asked anew in its settings", async () => {
    const api = withHidden();
    const { user } = await editing(api);
    await user.click(screen.getByRole("button", { name: /^Status/ }));
    const settings = await screen.findByRole("dialog", { name: "Status" });
    await user.click(within(settings).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Is not" }));
    await user.click(within(settings).getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    const shown = await screen.findByRole("dialog", { name: "Status" });
    expect(await within(shown).findByRole("alert")).toHaveProperty(
      "textContent",
      STORED_FILTER_REFUSED,
    );
    expect(api.board.parameters).toEqual([status]);
  });
});

import { type Card, dashboardRoutes, type Parameter } from "@novi/core";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  FakeDashboardApi,
  openDashboard,
  QUESTIONS,
  question,
  shownOf,
  tableReads,
} from "./harness.tsx";

/**
 * Viewing a dashboard: its cards answered in one run, each card's own
 * failure, filters of every kind changing only the cards wired to them,
 * and a click on a bar filtering the dashboard.
 */

const status = parameter("Status", "text", {
  id: "status",
  values: { source: "targets" },
  multiple: true,
});
const total = parameter("Total", "number", { id: "total", operator: "greater-than" });
const created = parameter("Created at", "date-range", { id: "created" });
const day = parameter("Day", "date", { id: "day" });
const gift = parameter("Gift", "boolean", { id: "gift" });

const ORDERS = "0193b000-0000-7000-8000-0000000c0001";
const BY_STATUS = "0193b000-0000-7000-8000-0000000c0002";
const CUSTOMERS = "0193b000-0000-7000-8000-0000000c0003";
const HIDDEN = "0193b000-0000-7000-8000-0000000c0004";
const BROKEN = "0193b000-0000-7000-8000-0000000c0005";
const broken = question(
  "0193b000-0000-7000-8000-00000000a009",
  "Broken",
  QUESTIONS.orders.question.query,
);

function shop(parameters: Parameter[] = [status, total, created, day, gift]) {
  const api = new FakeDashboardApi();
  api.questions.set(broken.id, broken);
  const cards: Card[] = [
    questionCard(
      shownOf(QUESTIONS.orders.question),
      { x: 0, y: 0, w: 6, h: 4 },
      {
        id: ORDERS,
        questionId: QUESTIONS.orders.question.id,
        wiring: [
          { parameterId: status.id, target: columnTarget("status") },
          { parameterId: total.id, target: columnTarget("total") },
          { parameterId: created.id, target: columnTarget("created_at") },
          { parameterId: day.id, target: columnTarget("created_at") },
          { parameterId: gift.id, target: columnTarget("gift") },
        ].filter((wire) => parameters.some((each) => each.id === wire.parameterId)),
      },
    ),
    questionCard({ available: false }, { x: 0, y: 4, w: 6, h: 4 }, { id: HIDDEN }),
    questionCard(
      shownOf(broken),
      { x: 0, y: 8, w: 6, h: 4 },
      { id: BROKEN, questionId: broken.id },
    ),
    questionCard(
      shownOf(QUESTIONS.byStatus.question),
      { x: 12, y: 0, w: 12, h: 7 },
      {
        id: BY_STATUS,
        questionId: QUESTIONS.byStatus.question.id,
        wiring: parameters.some((each) => each.id === status.id)
          ? [{ parameterId: status.id, target: columnTarget("status") }]
          : [],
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
  ];
  api.board = dashboard({ parameters, cards });
  const answerOrders = api.answer;
  api.answer = (questionId, values) =>
    questionId === broken.id
      ? { code: "query-failed", message: "The database refused the query." }
      : questionId === QUESTIONS.orders.question.id
        ? QUESTIONS.orders.answer(Object.keys(values).length === 0 ? 29521 : 11419)
        : answerOrders(questionId, values);
  api.filterValues.set(status.id, {
    values: [{ value: "Paid" }, { value: "Shipped" }, { value: "Returned" }],
    truncated: false,
    timedOut: false,
    someFailed: false,
  });
  return api;
}

const lastRun = (api: FakeDashboardApi) => {
  const run = api.runs.at(-1);
  return run ? { ...run, cardIds: [...run.cardIds].sort() } : undefined;
};

/** Waits for the next run, and gives it. */
async function nextRun(api: FakeDashboardApi, before: number) {
  await waitFor(() => expect(api.runs.length).toBe(before + 1));
  return lastRun(api);
}

describe("viewing a dashboard", () => {
  useBoxes(1200, 800);

  it("answers the cards in one run, each failure on its own card with Retry, and a hidden question without its name", async () => {
    const api = shop();
    openDashboard(api);
    expect(await screen.findByRole("heading", { level: 1, name: "Shop overview" })).toBeDefined();
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(orders).getByText("29,521")).toBeDefined());
    expect(api.runs).toHaveLength(1);
    expect(lastRun(api)?.cardIds).toEqual([ORDERS, BROKEN, BY_STATUS, CUSTOMERS].sort());

    const hidden = screen.getByRole("region", { name: "A question you don't have access to" });
    expect(within(hidden).getByText("You don't have access to this question")).toBeDefined();
    expect(within(hidden).queryByRole("heading", { level: 2 })).toBeNull();

    const failing = screen.getByRole("region", { name: "Broken" });
    const alert = await within(failing).findByRole("alert");
    expect(alert.textContent).toContain("The database refused the query.");
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect((await nextRun(api, 1))?.cardIds).toEqual([BROKEN]);
    // The others kept their answers.
    expect(within(orders).getByText("29,521")).toBeDefined();
  });

  it("shows a title its card cuts short whole to a pointer over it, while viewing and editing", async () => {
    const user = userEvent.setup();
    openDashboard(shop());
    const titleOf = async (name: string) =>
      within(await screen.findByRole("region", { name })).getByRole("heading", { level: 2, name });
    /** Lays a title out as the browser would: its words `needs` pixels in a box of `has`. */
    const over = async (name: string, needs: number, has: number) => {
      const title = await titleOf(name);
      Object.defineProperty(title, "scrollWidth", { configurable: true, value: needs });
      Object.defineProperty(title, "clientWidth", { configurable: true, value: has });
      fireEvent.pointerOver(title);
      return title.getAttribute("title");
    };
    expect(await over("Orders by status", 400, 240)).toBe("Orders by status");
    expect(await over("Orders", 60, 240)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.querySelector(".dash-edit-grid")).not.toBeNull());
    expect(await over("Orders by status", 400, 240)).toBe("Orders by status");
  });

  it("takes a title's hover title away as the card is renamed, twice without another hover, editing and viewing", async () => {
    const user = userEvent.setup();
    const api = shop();
    const tab = openDashboard(api);
    const titleOf = async (name: string) =>
      within(await screen.findByRole("region", { name })).getByRole("heading", { level: 2, name });
    const hover = (title: HTMLElement) => {
      Object.defineProperty(title, "scrollWidth", { configurable: true, value: 400 });
      Object.defineProperty(title, "clientWidth", { configurable: true, value: 240 });
      fireEvent.pointerOver(title);
    };
    /** Renames a card, which keeps the heading it has, and gives the title left on it. */
    const left = async (title: HTMLElement, next: string, rename: () => Promise<void>) => {
      await rename();
      expect(await titleOf(next)).toBe(title);
      await waitFor(() => expect(title.hasAttribute("title")).toBe(false));
    };

    // Viewing: someone else renames it, and the page reads the dashboard again.
    const viewed = await titleOf("Orders by status");
    hover(viewed);
    expect(viewed.title).toBe("Orders by status");
    const theirs = (next: string) => async () => {
      api.board = {
        ...api.board,
        revision: api.board.revision + 1,
        cards: api.board.cards.map((card) =>
          card.id === BY_STATUS && card.kind === "question"
            ? { ...card, overrides: { ...card.overrides, title: next } }
            : card,
        ),
      };
      await tab.queryClient.invalidateQueries({
        queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
      });
    };
    await left(
      viewed,
      "Returns from first-time customers",
      theirs("Returns from first-time customers"),
    );
    await left(viewed, "Short", theirs("Short"));

    // Editing: the person renames it.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.querySelector(".dash-edit-grid")).not.toBeNull());
    const edited = await titleOf("Short");
    hover(edited);
    expect(edited.title).toBe("Short");
    const mine = (from: string, next: string) => async () => {
      const options = within(await screen.findByRole("region", { name: from })).getByRole(
        "button",
        { name: `Options for ${from}` },
      );
      // Its own click: the title goes for the new words, not for a pointer that left.
      fireEvent.keyDown(options, { key: "Enter" });
      await user.click(await screen.findByRole("menuitem", { name: "Change title" }));
      const field = within(await screen.findByRole("dialog", { name: "Change title" })).getByRole(
        "textbox",
        { name: "Title" },
      );
      expect(edited.isConnected).toBe(true);
      await user.clear(field);
      await user.type(field, `${next}{Enter}`);
    };
    await left(
      edited,
      "October orders in the South West",
      mine("Short", "October orders in the South West"),
    );
    await left(edited, "Few", mine("October orders in the South West", "Few"));
  });

  it("says why a card's question the person may see is not shown, and does not run it", async () => {
    const api = shop();
    const board = api.board;
    api.board = {
      ...board,
      cards: board.cards.map((card) =>
        card.id === HIDDEN && card.kind === "question"
          ? { ...card, question: { available: false, message: "This question is in the trash." } }
          : card,
      ),
    };
    openDashboard(api);
    const card = await screen.findByRole("region", { name: "A question that cannot be shown" });
    expect(within(card).getByText("This question is in the trash.")).toBeDefined();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.cardIds).not.toContain(HIDDEN);
  });

  it("says once that the cards' run failed, above quiet cards, and retries them all", async () => {
    const api = shop();
    api.runsFail = "unreachable";
    openDashboard(api);
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(orders).getByText("Could not run")).toBeDefined());
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain("Novi's server could not be reached.");
    expect(within(orders).queryByRole("button", { name: "Retry" })).toBeNull();
    // No trail above the title: it would only repeat it.
    expect(screen.queryByRole("navigation", { name: "Breadcrumbs" })).toBeNull();

    const before = api.runs.length;
    const retry = alerts[0] ? within(alerts[0]).getByRole("button", { name: "Retry" }) : null;
    if (!retry) throw new Error("No Retry beside the message.");
    await userEvent.click(retry);
    expect((await nextRun(api, before))?.cardIds).toEqual(
      [ORDERS, BROKEN, BY_STATUS, CUSTOMERS].sort(),
    );
  });

  it("leaves each card to say its own failure, though every card failed in the same words", async () => {
    const api = shop();
    api.answer = () => ({ code: "unavailable", message: "The data source could not be reached." });
    openDashboard(api);
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() =>
      expect(within(orders).getByText("The data source could not be reached.")).toBeDefined(),
    );
    expect(within(orders).getByRole("button", { name: "Retry" })).toBeDefined();
    const customers = screen.getByRole("region", { name: "Customers" });
    expect(within(customers).getByText("The data source could not be reached.")).toBeDefined();
  });

  it("says once that a run ended before it answered the cards", async () => {
    const api = shop();
    api.runsFail = "ends early";
    openDashboard(api);
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(orders).getByText("Could not run")).toBeDefined());
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain("closed before the answer arrived");
    expect(within(orders).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("refreshes every card past the cache", async () => {
    const api = shop();
    openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(api.runs).toHaveLength(1));
    const refresh = screen.getByRole("button", { name: "Refresh" });
    await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBeNull());
    api.runsGate.close();
    await userEvent.click(refresh);
    const run = await nextRun(api, 1);
    expect(run?.fresh).toBe(true);
    expect(run?.cardIds).toEqual([ORDERS, BROKEN, BY_STATUS, CUSTOMERS].sort());
    // Working, it shows so, and does nothing when pressed again.
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(refresh.querySelector(".ui-button__spinner")).not.toBeNull();
    await userEvent.click(refresh);
    api.runsGate.release();
    await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBeNull());
    expect(api.runs).toHaveLength(2);
  });

  it("refreshes past the cache while a card of the first load still runs", async () => {
    const api = shop();
    api.runsGate.close();
    openDashboard(api);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(api.runs[0]?.fresh).toBe(false);
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(refresh.getAttribute("aria-busy")).toBeNull();
    await userEvent.click(refresh);
    expect((await nextRun(api, 1))?.fresh).toBe(true);
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    api.runsGate.release();
    await waitFor(() => expect(refresh.getAttribute("aria-busy")).toBeNull());
  });

  it("refreshes by itself past the cache", async () => {
    const intervals = vi.spyOn(window, "setInterval");
    const api = shop();
    openDashboard(api, `/dashboard/${DASHBOARD_ID}?refresh=1`);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    await screen.findByRole("figure", { name: "Orders by status" });
    // The page looks every 15 seconds whether its minute has passed.
    const looks = intervals.mock.calls.flatMap(([look, every]) =>
      every === 15_000 && typeof look === "function" ? [look] : [],
    );
    intervals.mockRestore();
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      act(() => {
        for (const look of looks) look();
      });
    } finally {
      clock.mockRestore();
    }
    expect((await nextRun(api, 1))?.fresh).toBe(true);
  });

  it("says what an empty dashboard needs, in one line and one action", async () => {
    const api = new FakeDashboardApi();
    openDashboard(api);
    expect(await screen.findByRole("heading", { name: "Nothing here yet." })).toBeDefined();
    expect(screen.getByRole("button", { name: "Add a question" })).toBeDefined();
  });

  it("refuses a dashboard the person may not see", async () => {
    const api = new FakeDashboardApi();
    api.refuseDashboard = {
      status: 403,
      body: { error: { code: "forbidden", message: "You may not see this dashboard." } },
    };
    openDashboard(api);
    expect(await screen.findByText("You don't have access to this dashboard")).toBeDefined();
    expect(api.runs).toHaveLength(0);
  });
});

describe("filtering a dashboard", () => {
  useBoxes(1200, 800);

  async function opened() {
    const api = shop();
    const app = openDashboard(api);
    const orders = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(orders).getByText("29,521")).toBeDefined());
    const filters = screen.getByRole("group", { name: "Filters" });
    const chip = (name: string) =>
      within(filters).getByRole("button", { name: new RegExp(`^${name}`) });
    const popover = () => screen.getByRole("dialog");
    const search = () => app.router.state.location.search as Record<string, unknown>;
    return { api, app, orders, chip, popover, search };
  }

  it("says a filter's values could not be listed, with Retry, and lists them when they can be", async () => {
    const { api, chip, popover } = await opened();
    const user = userEvent.setup();
    const kept = api.filterValues.get("status");
    if (!kept) throw new Error("No values for Status.");
    api.filterValues.delete("status");
    await user.click(chip("Status"));
    const failed = await within(popover()).findByText(
      "The values could not be listed. Type the ones you want.",
    );
    api.filterValues.set("status", kept);
    await user.click(
      within(failed.closest(".ui-list-failure") as HTMLElement).getByRole("button", {
        name: "Retry",
      }),
    );
    expect(await within(popover()).findByRole("checkbox", { name: "Paid" })).toBeTruthy();
  });

  it("says when a filter's values were read where they were kept, and reads them again on Refresh", async () => {
    const { api, chip, popover } = await opened();
    const user = userEvent.setup();
    const now = api.filterValues.get("status");
    if (!now) throw new Error("No values for Status.");
    const readAt = new Date(Date.now() - 4 * 60_000).toISOString();
    api.keptFilterValues.set("status", { ...now, values: [{ value: "Paid" }], readAt });
    await user.click(chip("Status"));
    await user.click(await within(popover()).findByRole("checkbox", { name: "Paid" }));
    expect(within(popover()).getAllByRole("checkbox")).toHaveLength(1);
    expect(within(popover()).getByText("Listed 4 minutes ago")).toBeDefined();
    const refresh = within(popover()).getByRole("button", { name: "Refresh" });

    // A list that cannot be read again leaves the one before, and says so.
    api.filterValuesFail = true;
    await user.click(refresh);
    await within(popover()).findByText(
      "The values could not be listed again. Listed 4 minutes ago",
    );
    expect(within(popover()).getAllByRole("checkbox")).toHaveLength(1);

    api.filterValuesFail = false;
    await user.click(refresh);
    await waitFor(() =>
      expect(within(popover()).getAllByRole("checkbox")).toHaveLength(now.values.length),
    );
    expect(within(popover()).getByText("Listed now")).toBeDefined();
    // What was chosen stays, and so does the focus.
    const paid = within(popover()).getByRole("checkbox", { name: "Paid" });
    expect((paid as HTMLInputElement).checked).toBe(true);
    expect(document.activeElement).toBe(refresh);

    // Opened again it is the same list, which still says when it was read.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const asked = api.callsTo("POST", /\/values$/).length;
    await user.click(chip("Status"));
    await within(popover()).findByText("Listed now");
    within(popover()).getByRole("button", { name: "Refresh" });
    expect(api.callsTo("POST", /\/values$/)).toHaveLength(asked);
  });

  it("says nothing of a list read as it is opened, and when it was read where it is opened again", async () => {
    const { chip, popover } = await opened();
    const user = userEvent.setup();
    await user.click(chip("Status"));
    await within(popover()).findByRole("checkbox", { name: "Paid" });
    expect(within(popover()).queryByRole("button", { name: "Refresh" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(chip("Status"));
    await within(popover()).findByText("Listed now");
    within(popover()).getByRole("button", { name: "Refresh" });
  });

  it("says when the values offered for what is typed were read, and offers none for what was typed before", async () => {
    const { api, chip, popover } = await opened();
    const user = userEvent.setup();
    const now = api.filterValues.get("status");
    if (!now) throw new Error("No values for Status.");
    const readAt = new Date(Date.now() - 4 * 60_000).toISOString();
    api.filterValues.set("status", { ...now, truncated: true });
    api.keptFilterValues.set("status", { ...now, truncated: true, readAt });
    await user.click(chip("Status"));
    const box = await within(popover()).findByRole("combobox");
    await user.type(box, "Pa");
    await within(popover()).findByRole("option", { name: "Paid" });
    within(popover()).getByText("Listed 4 minutes ago");
    await user.click(within(popover()).getByRole("button", { name: "Refresh" }));
    await within(popover()).findByText("Listed now");
    within(popover()).getByRole("option", { name: "Paid" });
    // At once, before the search for the new text is sent.
    fireEvent.change(box, { target: { value: "Sh" } });
    expect(within(popover()).queryByRole("option")).toBeNull();
    expect(within(popover()).queryByText(/^Listed/)).toBeNull();
    await within(popover()).findByRole("option", { name: "Shipped" });
  });

  it("sets and clears each kind of filter, running again only the cards wired to it", async () => {
    const { api, chip, popover, search } = await opened();
    const user = userEvent.setup();

    // A list of values from the filter's own route.
    await user.click(chip("Status"));
    await user.click(await within(popover()).findByRole("checkbox", { name: "Paid" }));
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    let run = await nextRun(api, 1);
    expect(run?.cardIds).toEqual([ORDERS, BY_STATUS].sort());
    expect(run?.parameters).toEqual({ status: ["Paid"] });
    expect(search().status).toEqual(["Paid"]);
    expect(chip("Status").textContent).toContain("Paid");
    expect(api.callsTo("POST", /\/parameters\/status\/values$/)).not.toHaveLength(0);

    // A number.
    await user.click(chip("Total"));
    await user.type(within(popover()).getByRole("textbox", { name: "Total" }), "100");
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    run = await nextRun(api, 2);
    expect(run?.cardIds).toEqual([ORDERS]);
    expect(run?.parameters).toMatchObject({ total: 100 });

    // A quick range of dates, taken at once.
    await user.click(chip("Created at"));
    await user.click(within(popover()).getByRole("button", { name: "Previous 30 days" }));
    run = await nextRun(api, 3);
    expect(run?.cardIds).toEqual([ORDERS]);
    expect(run?.parameters).toMatchObject({
      created: {
        type: "relative",
        direction: "last",
        amount: 30,
        unit: "day",
        includeCurrent: false,
      },
    });
    expect(search()["created-at"]).toBe("last-30-day");

    // One day.
    await user.click(chip("Day"));
    fireEvent.change(within(popover()).getByLabelText("Day"), { target: { value: "2026-03-01" } });
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    run = await nextRun(api, 4);
    expect(run?.cardIds).toEqual([ORDERS]);
    expect(run?.parameters).toMatchObject({ day: "2026-03-01" });

    // Yes or no, taken at once.
    await user.click(chip("Gift"));
    await user.click(within(popover()).getByRole("button", { name: "Yes" }));
    run = await nextRun(api, 5);
    expect(run?.parameters).toMatchObject({ gift: true });

    // Cleared: the value goes, and the address says that it did, which a reload keeps.
    await user.click(chip("Status"));
    await user.click(within(popover()).getByRole("button", { name: "Clear" }));
    run = await nextRun(api, 6);
    expect(run?.cardIds).toEqual([ORDERS, BY_STATUS].sort());
    expect(run?.parameters.status).toBeNull();
    expect(search().status).toBe("");

    // Reset: every filter back to its default; By status had none left to change.
    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    run = await nextRun(api, 7);
    expect(run?.cardIds).toEqual([ORDERS]);
    expect(run?.parameters).toEqual({});
    expect(screen.queryByRole("button", { name: "Reset filters" })).toBeNull();
  });

  it("undoes a filter with the browser's back button", async () => {
    const { api, app, chip, popover } = await opened();
    const user = userEvent.setup();
    await user.click(chip("Gift"));
    await user.click(within(popover()).getByRole("button", { name: "No" }));
    await nextRun(api, 1);
    app.router.history.back();
    const run = await nextRun(api, 2);
    expect(run?.parameters).toEqual({});
  });

  it("filters the dashboard by a bar clicked on a card", async () => {
    const { api, search } = await opened();
    // What a click means is read from the cards' questions, loaded once the first answers are in.
    // A card reads each table: one request reads them both, and no second round is needed.
    await waitFor(() => expect(tableReads(api)).toEqual([["orders", "customers"]]));
    const card = screen.getByRole("region", { name: "Orders by status" });
    const figure = await waitFor(() => {
      const found = card.querySelector<HTMLElement>("[role=figure]");
      if (!found) throw new Error("The bar chart is not drawn yet.");
      return found;
    });
    figure.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    const item = await screen.findByRole("menuitem", {
      name: "Filter this dashboard by Status is Paid",
    });
    await user.click(item);
    const run = await nextRun(api, 1);
    expect(run?.cardIds).toEqual([ORDERS, BY_STATUS].sort());
    expect(run?.parameters).toEqual({ status: ["Paid"] });
    expect(search().status).toEqual(["Paid"]);
  });

  it("asks for a required filter's value on the cards that need it, and runs them once it has one", async () => {
    const required = { ...gift, required: true };
    const api = shop([required]);
    openDashboard(api);
    const chip = (name: string) =>
      within(screen.getByRole("group", { name: "Filters" })).getByRole("button", {
        name: new RegExp(`^${name}`),
      });
    const orders = await screen.findByRole("region", { name: "Orders" });
    expect(
      await within(orders).findByRole("heading", { name: "Gift needs a value" }),
    ).toBeDefined();
    // The chip says so in words anyone can read, with no icon dressing it.
    const needs = within(chip("Gift")).getByText(/needs a value/i);
    expect(needs.closest(".visually-hidden")).toBeNull();
    expect(chip("Gift").querySelectorAll("svg")).toHaveLength(1);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.cardIds).not.toContain(ORDERS);

    const user = userEvent.setup();
    await user.click(within(orders).getByRole("button", { name: "Choose a value" }));
    await user.click(
      await within(screen.getByRole("dialog")).findByRole("button", { name: "Yes" }),
    );
    const run = await nextRun(api, 1);
    expect(run?.cardIds).toEqual([ORDERS]);

    // Cleared again, then refreshed: the card waits for its value and is not asked for.
    await user.click(chip("Gift"));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Clear" }));
    expect(
      await within(orders).findByRole("heading", { name: "Gift needs a value" }),
    ).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    const refreshed = await nextRun(api, 2);
    expect(refreshed?.cardIds).not.toContain(ORDERS);
    expect(refreshed?.fresh).toBe(true);
  });
});

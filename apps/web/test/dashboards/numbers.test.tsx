import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  column,
  FakeDashboardApi,
  openDashboard,
  QUESTIONS,
  question,
  resultOf,
  shownOf,
} from "./harness.tsx";

/**
 * Numbers in a dashboard's filters keep every digit: typed in each kind of
 * control, clicked on a card, or given in a shared link, a number a double
 * would change reaches the server as the text it was written as.
 */

const LARGE = "9007199254740993";
const LONG = "0.12345678901234567891";
const ORDERS = "0193b000-0000-7000-8000-0000000f2001";
const BY_CUSTOMER = "0193b000-0000-7000-8000-0000000f2002";

const customer = parameter("Customer", "number", { id: "customer", multiple: true });
const total = parameter("Total", "number", { id: "total", operator: "greater-than" });
const range = parameter("Range", "number", { id: "range", operator: "between" });

/** Orders by customer, whose identifiers are past what a double holds. */
const byCustomer = question(
  "0193b000-0000-7000-8000-00000000a0f2",
  "Orders by customer",
  {
    ...QUESTIONS.byStatus.question.query,
    stages: [
      {
        breakouts: [{ name: "customer_id", expr: { type: "column", name: "customer_id" } }],
        aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
      },
    ],
  } as typeof QUESTIONS.byStatus.question.query,
  "bar",
);

function shop() {
  const api = new FakeDashboardApi();
  api.questions.set(byCustomer.id, byCustomer);
  api.board = dashboard({
    parameters: [customer, total, range],
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          id: ORDERS,
          questionId: QUESTIONS.orders.question.id,
          wiring: [
            { parameterId: customer.id, target: columnTarget("customer_id") },
            { parameterId: total.id, target: columnTarget("total") },
            { parameterId: range.id, target: columnTarget("total") },
          ],
        },
      ),
      questionCard(
        shownOf(byCustomer),
        { x: 6, y: 0, w: 12, h: 7 },
        {
          id: BY_CUSTOMER,
          questionId: byCustomer.id,
          wiring: [{ parameterId: customer.id, target: columnTarget("customer_id") }],
        },
      ),
    ],
  });
  const plain = api.answer;
  api.answer = (questionId, values) =>
    questionId === byCustomer.id
      ? resultOf(
          [
            {
              ...column("customer_id", "Customer ID", "breakout", "integer", {
                schema: null,
                table: "orders",
                column: "customer_id",
              }),
              encoding: "string",
            },
            column("count", "Count", "aggregation", "integer"),
          ],
          [
            [LARGE, 3],
            ["9007199254740995", 2],
          ],
        )
      : plain(questionId, values);
  return api;
}

const lastParameters = (api: FakeDashboardApi) => api.runs.at(-1)?.parameters;

async function opened(path = `/dashboard/${DASHBOARD_ID}`) {
  const api = shop();
  const app = openDashboard(api, path);
  await screen.findByRole("region", { name: "Orders" });
  await waitFor(() => expect(api.runs).toHaveLength(1));
  const bar = () => screen.getByRole("group", { name: "Filters" });
  const chip = (name: string) =>
    within(bar()).getByRole("button", { name: new RegExp(`^${name}`) });
  const popover = () => screen.getByRole("dialog");
  return { api, app, chip, popover };
}

describe("numbers in a dashboard's filters", () => {
  useBoxes(1200, 800);

  it("keeps a shared link's digits", async () => {
    const { api } = await opened(`/dashboard/${DASHBOARD_ID}?total=${LONG}&customer=[${LARGE}]`);
    expect(lastParameters(api)).toEqual({ total: LONG, customer: [LARGE] });
  });

  it("keeps the digits typed in a list, in one number, and in two", async () => {
    const { api, app, chip, popover } = await opened();
    const user = userEvent.setup();

    await user.click(chip("Customer"));
    await user.type(within(popover()).getByRole("combobox"), `${LARGE}{Enter}`);
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastParameters(api)).toEqual({ customer: [LARGE] }));

    await user.click(chip("Total"));
    await user.type(within(popover()).getByRole("textbox", { name: "Total" }), LONG);
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastParameters(api)).toMatchObject({ total: LONG }));

    await user.click(chip("Range"));
    await user.type(within(popover()).getByRole("textbox", { name: "From" }), LARGE);
    await user.type(within(popover()).getByRole("textbox", { name: "To" }), "9007199254740995");
    await user.click(within(popover()).getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(lastParameters(api)).toMatchObject({ range: [LARGE, "9007199254740995"] }),
    );

    // The address holds them as written, and reading it back gives them again.
    expect(app.router.state.location.search).toMatchObject({
      customer: [LARGE],
      total: LONG,
      range: [LARGE, "9007199254740995"],
    });
  });

  it("keeps the digits of a value clicked on a card", async () => {
    const { api } = await opened();
    await waitFor(() =>
      expect(api.callsTo("GET", /^\/api\/v1\/datasources\/[^/]+\/tables$/)).toHaveLength(1),
    );
    const card = screen.getByRole("region", { name: "Orders by customer" });
    const figure = await waitFor(() => {
      const found = card.querySelector<HTMLElement>("[role=figure]");
      if (!found) throw new Error("The bar chart is not drawn yet.");
      return found;
    });
    figure.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}{Enter}");
    await user.click(
      await screen.findByRole("menuitem", {
        name: `Filter this dashboard by Customer is ${LARGE}`,
      }),
    );
    await waitFor(() => expect(lastParameters(api)).toEqual({ customer: [LARGE] }));
  });
});

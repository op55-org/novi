import { call, col, lit, type NativeQuery, type Query, questionRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, datasource, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A time in a question's words is on the clock of the report, wherever the
 * page says it: in the sentence, and in what an edit says it removed.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b0c1";

describe("a filter on a time of day", () => {
  useBoxes(1200, 800);

  it("is named the same in the sentence and once other data has removed it", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    // 14:30 in UTC, 09:30 in New York, where the report is.
    const since = call("<", [col("created_at"), lit("2026-03-05T14:30:00.000Z", "datetime")]);
    api.questions.set(
      ID,
      savedQuestion(ID, "Early orders", {
        ...ordersQuery(),
        stages: [{ filters: [since], aggregations: [{ name: "count", expr: call("count", []) }] }],
      }),
    );
    api.answer = () => ({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
      timeZone: "America/New_York",
    });
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const words = "Created at is before March 5, 2026 at 09:30";
    await screen.findByRole("button", { name: `Filter: ${words}` });

    await user.click(screen.getByRole("button", { name: "Data: Orders" }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(await within(data).findByRole("option", { name: /^Customers/ }));
    await screen.findByRole("button", { name: "Data: Customers" });
    expect(await screen.findByText(new RegExp(`^Removed “${words}”: `))).toBeDefined();
  });
});

/** Another data source, whose Orders another revision of the question asks. */
const WAREHOUSE = "0193a000-0000-7000-8000-00000000ca5e";

/** 03:30 on March 5 in Berlin, 02:30 in UTC, and 21:30 the evening before in New York. */
const EARLY = "2026-03-05T02:30:00.000Z";

const earlyOrders = (datasourceId: string): Query => ({
  ...ordersQuery(),
  datasourceId,
  stages: [
    {
      filters: [call("<", [col("created_at"), lit(EARLY, "datetime")])],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

/**
 * An answer's zone is the zone of the question it answers. While the next
 * question's answer is awaited, its own data source and the instance say
 * whose clock its times are on; until they have, no time is said.
 */
describe("a filter on a time of day, before the question is answered", () => {
  useBoxes(1200, 800);

  it.each([
    ["the data source's own clock", { source: "America/New_York", instance: "UTC" }],
    ["the instance's clock", { source: null, instance: "America/New_York" }],
  ])("is on %s once the question changed, not the last answer's", async (_, zones) => {
    const api = new FakeQuestionApi();
    api.settings = { ...api.settings, reportTimeZone: zones.instance };
    api.datasource = { ...datasource, timeZone: "Europe/Berlin" };
    api.others = [
      {
        source: { ...datasource, id: WAREHOUSE, name: "Warehouse", timeZone: zones.source },
        tables: [
          { ...orders, id: "0193a000-0000-7000-9000-00000000ca5e", datasourceId: WAREHOUSE },
        ],
      },
    ];
    api.questions.set(ID, savedQuestion(ID, "Early orders", earlyOrders(DATASOURCE)));
    api.answer = () => ({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
      timeZone: "Europe/Berlin",
    });
    const { queryClient } = openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    await screen.findByRole("button", {
      name: "Filter: Created at is before March 5, 2026 at 03:30",
    });

    // Someone else saves it on the other data source; its answer is not here yet.
    api.runsGate.close();
    api.questions.set(ID, {
      ...savedQuestion(ID, "Early orders", earlyOrders(WAREHOUSE)),
      datasourceId: WAREHOUSE,
      revision: 2,
    });
    await act(() => queryClient.refetchQueries({ queryKey: apiKey(questionRoutes.get) }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    await screen.findByRole("button", {
      name: "Filter: Created at is before March 4, 2026 at 21:30",
    });
    api.runsGate.release();
  });

  it("waits for the instance's clock where the data source has none of its own", async () => {
    const api = new FakeQuestionApi();
    api.settings = { ...api.settings, reportTimeZone: "America/New_York" };
    api.runsGate.close();
    const settings = api.wire.hold("GET", /^\/api\/v1\/settings$/);
    api.questions.set(ID, savedQuestion(ID, "Early orders", earlyOrders(DATASOURCE)));
    openQuestion(api, `/question/${ID}`);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    await waitFor(() => expect(settings.count()).toBe(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
    act(() => settings.end());
    await screen.findByRole("button", {
      name: "Filter: Created at is before March 4, 2026 at 21:30",
    });
    api.runsGate.release();
  });

  it("is on the data source's own clock in the default of a question written in SQL", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    api.datasource = { ...datasource, timeZone: "America/New_York" };
    api.runsGate.close();
    const query: NativeQuery = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "SELECT count(*) FROM orders WHERE {{made}}",
      tags: [
        {
          name: "made",
          kind: "field-filter",
          type: "date-range",
          field: { schema: null, table: "orders", column: "created_at" },
          default: { type: "absolute", from: EARLY, to: "2026-03-05T04:30:00.000Z" },
        },
      ],
    };
    api.questions.set(ID, savedQuestion(ID, "Orders made", query));
    openQuestion(api, `/question/${ID}`);
    const variables = await screen.findByRole("list", { name: "Variables" });
    await user.click(within(variables).getByRole("button", { name: /^Made/ }));
    await screen.findByRole("button", {
      name: /^Mar 4, 2026, 9:30\sPM – Mar 4, 2026, 11:30\sPM/,
    });
    api.runsGate.release();
  });
});

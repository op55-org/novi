import type { Field, StructuredQuery, TableMetadata } from "@novi/core";
import { outputColumns, resolve, sentence } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect } from "vitest";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { sentenceText } from "../../src/features/questions/naming.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { customers, DATASOURCE, datasource, openLimit, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * The shop the question builder's tests work in: Orders, Customers, and
 * Reviews, which have no key to Orders and several to a customer, on a
 * source that joins every way; and what those tests ask of the page.
 */

/** A field like `base`, as another column with an id of its own. */
const fieldLike = (base: Field | undefined, id: string, changes: Partial<Field>): Field => {
  if (!base) throw new Error("No field to copy.");
  return { ...base, id, foreignKey: null, semanticType: null, primaryKey: false, ...changes };
};

/** Reviews of the shop: by customer, with no key to Orders, several to a customer. */
export const reviews: TableMetadata = {
  ...customers,
  id: "0193a000-0000-7000-9000-0000000000f0",
  name: "reviews",
  displayName: "Reviews",
  fields: [
    fieldLike(customers.fields[0], "0193a000-0000-7000-8000-0000000000f1", {
      primaryKey: true,
      semanticType: "key",
    }),
    fieldLike(orders.fields[1], "0193a000-0000-7000-8000-0000000000f2", {}),
    fieldLike(orders.fields[0], "0193a000-0000-7000-8000-0000000000f3", {
      name: "rating",
      displayName: "Rating",
    }),
  ],
};

/** A new question on Orders. */
export const ORDERS = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
/** A saved question on Customers, "Big customers", which the shop holds. */
export const BIG = "0193b000-0000-7000-8000-00000000d001";

/** Orders, Customers, and Reviews on a source that joins every way, and Big customers saved. */
export function shop(): FakeQuestionApi {
  const api = new FakeQuestionApi();
  api.tables = [orders, customers, reviews];
  api.datasource = { ...datasource, joinStrategies: ["inner", "left", "right", "full"] };
  const big: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: null, table: "customers" },
    stages: [{}],
  };
  // Stored with the columns it returns, as the server stores them.
  const resultColumns = outputColumns(
    resolve(big, questionMetadata(api.datasource, api.tables, {}).provider),
  );
  api.questions.set(BIG, { ...savedQuestion(BIG, "Big customers", big), resultColumns });
  return api;
}

/** Orders and Customers, and a question saved at revision 1: "Order count", of one row, 42. */
export function countedShop(id: string): { api: FakeQuestionApi; counted: StructuredQuery } {
  const api = new FakeQuestionApi();
  const counted: StructuredQuery = {
    ...ordersQuery(),
    stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
  };
  api.questions.set(id, savedQuestion(id, "Order count", counted));
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return { api, counted };
}

/** Limits the question to `rows` rows, one of the numbers the page offers. */
export async function limitTo(user: ReturnType<typeof userEvent.setup>, rows: 10 | 100) {
  const editor = await openLimit(user);
  await user.click(within(editor).getByRole("button", { name: `${rows} rows` }));
}

/** The answer's chart, once it is drawn. */
export async function answerChart(): Promise<HTMLElement> {
  const answer = await screen.findByRole("region", { name: "Answer" });
  return waitFor(() => {
    const found = answer.querySelector<HTMLElement>("[role=figure]");
    if (!found) throw new Error("The chart is not drawn yet.");
    return found;
  });
}

/** The query the page ran last: one it composed, or a saved question as saved. */
export function ran(api: FakeQuestionApi): StructuredQuery {
  const run = api.runs.at(-1);
  const query = run?.query ?? (run?.questionId ? api.questions.get(run.questionId)?.query : null);
  if (query?.type !== "structured") throw new Error("Nothing was run.");
  return query;
}

/** The last query run, as its sentence reads, knowing the other data sources it may join. */
export const said = (api: FakeQuestionApi) =>
  sentenceText(
    sentence(
      ran(api),
      questionMetadata(
        api.datasource,
        [...api.tables, ...api.others.flatMap((other) => other.tables)],
        {},
        [api.datasource, ...api.others.map((other) => other.source)],
      ).provider,
    ),
  );

/** Opens Add and chooses `kind` in it; the popover it opened. */
export async function add(user: ReturnType<typeof userEvent.setup>, kind: string) {
  await user.click(await screen.findByRole("button", { name: "Add to the question" }));
  const popover = await screen.findByRole("dialog", { name: "Add" });
  await user.click(within(popover).getByRole("option", { name: kind }));
  return popover;
}

/** Opens the page on Orders, its first rows run. */
export async function onOrders(api: FakeQuestionApi = shop()) {
  openQuestion(api, ORDERS);
  await screen.findByRole("button", { name: "Data: Orders" });
  await waitFor(() => expect(api.runs.length).toBeGreaterThan(0));
  return { api, user: userEvent.setup() };
}

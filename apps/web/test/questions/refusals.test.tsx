import type { StructuredQuery, TableMetadata } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, ordersQuery } from "./fixtures.tsx";
import {
  COLLECTION_ID,
  FakeQuestionApi,
  OTHER_COLLECTION_ID,
  openQuestion,
  savedQuestion,
} from "./harness.tsx";

/**
 * What the server refuses, refused through the page: the access the page
 * read can change before a change is sent. A change of a question the
 * person may no longer edit, of a query they may no longer build, and a
 * new or moved question in a collection they may no longer add to are
 * refused with the server's words, which the person reads where they
 * acted, and nothing is changed.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b301";
const ORDERS = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;

function shop() {
  const api = new FakeQuestionApi();
  const counted: StructuredQuery = {
    ...ordersQuery(),
    stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
  };
  api.questions.set(ID, savedQuestion(ID, "Order count", counted));
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return api;
}

/** The person's edit access to the question is taken away after the page read it. */
function loseEdit(api: FakeQuestionApi) {
  const stored = api.questions.get(ID);
  if (!stored) throw new Error("No question.");
  api.questions.set(ID, { ...stored, actions: { ...stored.actions, rename: false, edit: false } });
}

/** The person may no longer add to a collection they could when the page read it. */
function loseCollection(api: FakeQuestionApi, id: string) {
  api.collections = api.collections.map((each) =>
    each.id === id ? { ...each, canEdit: false } : each,
  );
}

async function addLimit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^(Limit the rows|Row limit)/ }));
  const editor = await screen.findByRole("dialog", { name: "Row limit" });
  await user.click(within(editor).getByRole("button", { name: "First 10 rows" }));
}

describe("a change the server refuses", () => {
  useBoxes(1200, 800);

  it("of a question the person may no longer edit: Save changes says so, and nothing is saved", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    loseEdit(api);
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Novi could not save your changes")).toBeDefined();
    expect(
      screen.getByText(
        "You can see this question but not change it. Ask an administrator for edit access.",
      ),
    ).toBeDefined();
    expect(api.questions.get(ID)?.revision).toBe(1);
    // The change is still the person's, to save as a new question.
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();
  });

  it("of the name of a question the person may no longer edit: the field says so under it", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    loseEdit(api);
    await user.clear(title);
    await user.type(title, "Weekly orders{Enter}");
    expect(
      await screen.findByText(
        "You can see this question but not change it. Ask an administrator for edit access.",
      ),
    ).toBeDefined();
    expect(title.value).toBe("Weekly orders");
    expect(api.questions.get(ID)?.name).toBe("Order count");
  });

  it("of a query the person may no longer build on: Save changes says what access is missing", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const stored = api.questions.get(ID);
    if (!stored) throw new Error("No question.");
    api.questions.set(ID, { ...stored, canEditQuery: false });
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByText(
        "You may see saved questions on this data, but not build your own on it. Ask an administrator for query access.",
      ),
    ).toBeDefined();
    expect(api.questions.get(ID)?.query).toEqual(stored.query);
  });

  it("of a new question in a collection the person may no longer add to: its dialog says so", async () => {
    const api = shop();
    api.tables = api.tables.map(
      (table): TableMetadata => ({ ...table, access: { ...table.access, level: "query" } }),
    );
    openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await addLimit(user);
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    loseCollection(api, COLLECTION_ID);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(
        "You can see this collection but not change it. Ask an administrator for edit access.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("dialog", { name: "Save question" })).toBeDefined();
    expect([...api.questions.keys()]).toEqual([ID]);
  });

  it("of a move to a collection the person may no longer add to: its dialog says so", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Order count”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    loseCollection(api, OTHER_COLLECTION_ID);
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    expect(
      await within(dialog).findByText(
        "You can see this collection but not change it. Ask an administrator for edit access.",
      ),
    ).toBeDefined();
    await waitFor(() => expect(api.questions.get(ID)?.collectionId).toBe(COLLECTION_ID));
  });
});

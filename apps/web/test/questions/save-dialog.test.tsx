import { call, col, lit, type StructuredQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../../src/features/questions/draft.ts";
import { DASHBOARD_ID } from "../dashboards/fixtures.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { datasource, ordersQuery } from "./fixtures.tsx";
import {
  COLLECTION_ID,
  FakeQuestionApi,
  OTHER_COLLECTION_ID,
  openQuestion,
  withDraft,
} from "./harness.tsx";

/**
 * A save's dialog is filled once for each opening. What it suggests may be
 * told better while it is open (the first answer says the report's zone);
 * what the person typed, and where the question goes, no answer changes.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 02:30 on March 5 in UTC, 21:30 the evening before in New York. */
const IN_UTC = "Count from Orders where Created at is before March 5, 2026 at 02:30";
const IN_NEW_YORK = "Count from Orders where Created at is before March 4, 2026 at 21:30";

const early = (options?: StructuredQuery["options"]) =>
  draftOf({
    ...ordersQuery(),
    stages: [
      {
        filters: [call("<", [col("created_at"), lit("2026-03-05T02:30:00.000Z", "datetime")])],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
    ...(options ? { options } : {}),
  });

/** A new question started in Sales, or for a dashboard, whose answer, in New York's zone, waits. */
function waiting(rest = `&collection=${OTHER_COLLECTION_ID}`) {
  const api = new FakeQuestionApi();
  api.runsGate.close();
  api.answer = () => ({
    ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
    timeZone: "America/New_York",
  });
  const open = () => openQuestion(api, (keep) => withDraft("/question/new", early())(keep) + rest);
  /** The answer comes, and the page has drawn it: its sentence is on the answer's clock. */
  const answered = async () => {
    api.runsGate.release();
    await screen.findByText("42");
  };
  return { api, open, answered, user: userEvent.setup() };
}

async function opened(user: ReturnType<typeof userEvent.setup>, button = "Save") {
  await user.click(await screen.findByRole("button", { name: button }));
  const dialog = await screen.findByRole("dialog", {
    name: button === "Save" ? "Save question" : button,
  });
  return {
    dialog: within(dialog),
    name: within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" }),
    description: within(dialog).getByRole<HTMLTextAreaElement>("textbox", {
      name: /^Description/,
    }),
    place: () => within(dialog).getByRole("button", { name: /Where it goes/ }),
  };
}

describe("a save's dialog, open when the first answer comes", () => {
  useBoxes(1200, 800);

  it("keeps the title, the description, and the place the person gave, and saves them", async () => {
    const { api, open, answered, user } = waiting();
    open();
    const { dialog, name, description, place } = await opened(user);
    await waitFor(() => expect(place().textContent).toContain("Sales"));
    await user.clear(name);
    await user.type(name, "Early orders");
    await user.type(description, "Before the sale.");
    await user.click(place());
    await pickCollection(user, ["My items"]);
    await answered();
    expect([name.value, description.value]).toEqual(["Early orders", "Before the sale."]);
    expect(place().textContent).toContain("My items");
    await user.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toMatchObject({
      name: "Early orders",
      description: "Before the sale.",
      collectionId: COLLECTION_ID,
    });
  });

  it("takes the later words for a name nobody touched, and for nothing else", async () => {
    const { open, answered, user } = waiting();
    open();
    const { name, description, place } = await opened(user);
    expect(name.value).toBe(IN_UTC);
    await user.type(description, "Before the sale.");
    await user.click(place());
    await pickCollection(user, ["My items"]);
    await answered();
    await waitFor(() => expect(name.value).toBe(IN_NEW_YORK));
    expect(description.value).toBe("Before the sale.");
    expect(place().textContent).toContain("My items");
  });

  it("leaves a name the person emptied empty", async () => {
    const { open, answered, user } = waiting();
    open();
    const { name } = await opened(user);
    await user.clear(name);
    await answered();
    expect(name.value).toBe("");
  });

  it("is filled afresh when it is opened again", async () => {
    const { open, answered, user } = waiting();
    open();
    const first = await opened(user);
    await user.clear(first.name);
    await user.type(first.name, "Early orders");
    await user.type(first.description, "Before the sale.");
    await user.click(first.place());
    await pickCollection(user, ["My items"]);
    await user.click(first.dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await answered();
    const again = await opened(user);
    expect([again.name.value, again.description.value]).toEqual([IN_NEW_YORK, ""]);
    await waitFor(() => expect(again.place().textContent).toContain("Sales"));
  });

  it("keeps what was typed for a dashboard's question too", async () => {
    const { open, answered, user } = waiting(`&dashboard=${DASHBOARD_ID}`);
    open();
    const { name, description } = await opened(user, "Add to dashboard");
    await user.clear(name);
    await user.type(name, "Early orders");
    await user.type(description, "Before the sale.");
    await answered();
    expect([name.value, description.value]).toEqual(["Early orders", "Before the sale."]);
  });
});

describe("a question's sentence before its first answer", () => {
  useBoxes(1200, 800);

  it("is on the clock of its data source, as after it", async () => {
    const { api, open, answered, user } = waiting();
    api.datasource = { ...datasource, timeZone: "America/New_York" };
    open();
    const { name } = await opened(user);
    expect(name.value).toBe(IN_NEW_YORK);
    await answered();
    expect(name.value).toBe(IN_NEW_YORK);
  });

  it("is on the clock the question names, whatever its data source's is", async () => {
    const api = new FakeQuestionApi();
    api.runsGate.close();
    api.datasource = { ...datasource, timeZone: "Asia/Tokyo" };
    openQuestion(api, withDraft("/question/new", early({ timeZone: "America/New_York" })));
    const { name } = await opened(userEvent.setup());
    expect(name.value).toBe(IN_NEW_YORK);
  });
});

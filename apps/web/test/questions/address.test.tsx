import { call, col, lit } from "@novi/core";
import { addFilter } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import {
  DRAFT_ADDRESS_BUDGET,
  draftAddress,
  draftOf,
  encodeDraft,
  readDraftAddress,
} from "../../src/features/questions/draft.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { metadata, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * An unsaved question in the address: within the budget it travels in
 * `?q=`; a larger one is kept in the tab under a short id the address
 * carries, so the address can always be opened, and reload, back, and
 * forward bring the draft back. Where it is not kept, the page says so.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Orders whose status is a text of `length` characters: a draft of a size to choose. */
const sized = (length: number) =>
  draftOf(
    addFilter(ordersQuery(), 0, call("=", [col("status"), lit("x".repeat(length))]), {
      metadata: metadata.provider,
    }).query,
  );

/** The longest status whose draft still fits the budget. */
function largestFitting(): number {
  let length = 0;
  while (encodeDraft(sized(length + 1)).length <= DRAFT_ADDRESS_BUDGET) length += 1;
  return length;
}

describe("a draft's address", () => {
  it("holds a draft up to the budget, and names one past it, kept in the tab", () => {
    sessionStorage.clear();
    const keep = new KeptWork();
    const fits = largestFitting();
    const within = draftAddress(keep, sized(fits));
    expect(within).toBe(encodeDraft(sized(fits)));
    expect(within.length).toBeLessThanOrEqual(DRAFT_ADDRESS_BUDGET);

    const past = draftAddress(keep, sized(fits + 1));
    expect(past).toMatch(/^~[0-9a-z]+$/);
    expect(readDraftAddress(keep, past)).toEqual(sized(fits + 1));
    // The same draft has the same address.
    expect(draftAddress(keep, sized(fits + 1))).toBe(past);

    // A reload finds it; a tab that never kept it does not.
    expect(readDraftAddress(new KeptWork(), past)).toEqual(sized(fits + 1));
    sessionStorage.clear();
    expect(readDraftAddress(new KeptWork(), past)).toMatchObject({ missing: true });
  });
});

describe("a question too large for its address", () => {
  useBoxes(1200, 800);

  function shop() {
    const api = new FakeQuestionApi();
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
    return api;
  }

  it("is kept in the tab as it grows past the budget, and comes back on reload, back, and forward", async () => {
    const api = shop();
    const start = sized(largestFitting());
    const app = openQuestion(api, `/question/new?q=${encodeDraft(start)}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Limit the rows" }));
    const editor = await screen.findByRole("dialog", { name: "Row limit" });
    await user.click(within(editor).getByRole("button", { name: "First 10 rows" }));

    const q = () => (app.router.state.location.search as { q?: string }).q ?? "";
    await waitFor(() => expect(q()).toMatch(/^~/));
    const kept = q();
    expect(app.router.state.location.href.length).toBeLessThan(DRAFT_ADDRESS_BUDGET);

    // Back is the draft before the limit; forward is the one with it.
    app.router.history.back();
    await waitFor(() => expect(q()).toBe(encodeDraft(start)));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Row limit/ })).toBeNull());
    app.router.history.forward();
    await waitFor(() => expect(q()).toBe(kept));
    expect(await screen.findByRole("button", { name: /^Row limit/ })).toBeDefined();

    // A reload of the page finds it in the tab.
    app.unmount();
    openQuestion(shop(), `/question/new?q=${kept}`, { reload: true });
    expect(await screen.findByRole("button", { name: /^Row limit/ })).toBeDefined();
  });

  it("says in a line that it is not here where it was not kept, and offers a new question", async () => {
    openQuestion(shop(), "/question/new?q=~abc123");
    expect(
      await screen.findByRole("heading", { level: 1, name: "This unsaved question is not here." }),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Start a new question" })).toBeDefined();
  });
});

describe("back and forward through edits", () => {
  useBoxes(1200, 800);

  it("brings back each step of a saved question's draft, and the question as saved", async () => {
    const api = new FakeQuestionApi();
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
    const id = "0193b000-0000-7000-8000-00000000b401";
    api.questions.set(id, savedQuestion(id, "Orders", ordersQuery()));
    const app = openQuestion(api, `/question/${id}`);
    const user = userEvent.setup();
    const limitTo = async (rows: string) => {
      await user.click(await screen.findByRole("button", { name: /^(Limit the rows|Row limit)/ }));
      const editor = await screen.findByRole("dialog", { name: "Row limit" });
      await user.click(within(editor).getByRole("button", { name: `First ${rows} rows` }));
    };
    const limit = () => screen.queryByRole("button", { name: /^Row limit/ })?.textContent ?? null;
    const q = () => (app.router.state.location.search as { q?: string }).q;

    await limitTo("10");
    await waitFor(() => expect(limit()).toContain("10"));
    await limitTo("100");
    await waitFor(() => expect(limit()).toContain("100"));

    app.router.history.back();
    await waitFor(() => expect(limit()).toMatch(/10(?!0)/));
    app.router.history.back();
    await waitFor(() => expect(limit()).toBeNull());
    expect(q()).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();

    app.router.history.forward();
    await waitFor(() => expect(limit()).toMatch(/10(?!0)/));
    app.router.history.forward();
    await waitFor(() => expect(limit()).toContain("100"));
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();
  });
});

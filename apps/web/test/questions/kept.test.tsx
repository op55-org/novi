import type { StructuredQuery } from "@novi/core";
import type { AnyRouter } from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { draftAddress, draftOf } from "../../src/features/questions/draft.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { me } from "../admin/harness.tsx";
import { column, resultOf } from "../dashboards/harness.tsx";
import { refusingStorage } from "../storage.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * Unsaved work this browser will not store is lost by a reload, so nothing
 * may pretend it is kept: while a question's draft, or a dashboard's draft
 * it is built for, is held in memory alone, the page asks before the tab
 * unloads and says so in one line where the save buttons are. A draft the
 * tab forgot (its store is bounded) opens as one it does not keep.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ORDERS = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
const ID = "0193b000-0000-7000-8000-00000000b401";
const UNKEPT =
  "This browser is not keeping your changes. Save before you close or reload this tab.";

function shop() {
  const api = new FakeQuestionApi();
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return api;
}

/** Whether leaving the page by a reload or by closing the tab asks first. */
const asksBeforeUnload = (router: AnyRouter) =>
  router.history
    ._getBlockers()
    .some((blocker: { enableBeforeUnload?: unknown }) => blocker.enableBeforeUnload !== false);

async function addLimit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^(Limit the rows|Row limit)/ }));
  const editor = await screen.findByRole("dialog", { name: "Row limit" });
  await user.click(within(editor).getByRole("button", { name: "First 10 rows" }));
  await screen.findByRole("button", { name: /^Row limit: .*10/ });
}

describe("a question's draft this browser will not store", () => {
  useBoxes(1200, 800);

  it("of a new question: asks before the tab unloads, and says so once where Save is", async () => {
    const storage = refusingStorage(false);
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Limit the rows" });
    expect(asksBeforeUnload(tab.router)).toBe(false);
    storage.full = true;
    await addLimit(user);

    expect(await screen.findByText(UNKEPT)).toBeDefined();
    expect(screen.getAllByText(UNKEPT)).toHaveLength(1);
    expect(asksBeforeUnload(tab.router)).toBe(true);

    // Reloaded anyway: the draft is gone, as the line said.
    const q = (tab.router.state.location.search as { q?: string }).q;
    tab.unmount();
    openQuestion(api, `/question/new?q=${q}`, { reload: true });
    expect(await screen.findByText("This unsaved question is not here.")).toBeDefined();
  });

  it("of a saved question: says so where Save changes is", async () => {
    refusingStorage();
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders", ordersQuery()));
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    expect(await screen.findByText(UNKEPT)).toBeDefined();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();
    expect(asksBeforeUnload(tab.router)).toBe(true);
  });

  it("is not said, and nothing asks, while storage keeps the draft", async () => {
    refusingStorage(false);
    const api = shop();
    const tab = openQuestion(api, ORDERS);
    const user = userEvent.setup();
    await addLimit(user);
    await waitFor(() =>
      expect((tab.router.state.location.search as { q?: string }).q).toMatch(/^~/),
    );
    expect(screen.queryByText(UNKEPT)).toBeNull();
    expect(asksBeforeUnload(tab.router)).toBe(false);
  });
});

describe("a draft the tab's store forgot", () => {
  useBoxes(1200, 800);

  it("opens as one this tab does not keep, in one line", async () => {
    refusingStorage(false);
    const api = shop();
    const drafted: StructuredQuery = { ...ordersQuery(), stages: [{ limit: 5 }] };
    // The draft is kept, then forgotten to make room, as a long day's drafts are.
    let key = "";
    openQuestion(api, (keep: KeptWork) => {
      const address = draftAddress(keep, draftOf(drafted));
      key = `question-draft.${address.slice(address.indexOf(".") + 1)}`;
      keep.remove(key);
      return `/question/new?q=${address}`;
    });
    expect(key).not.toBe("");
    expect(await screen.findByText("This unsaved question is not here.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Start a new question" })).toBeDefined();
  });

  it("forgets the oldest drafts it keeps, never the one the page shows", async () => {
    refusingStorage(false);
    const keep = new KeptWork("novi.", { entries: 3, characters: 1_000_000 });
    keep.claim(me(false).user.id);
    const first = draftAddress(keep, draftOf({ ...ordersQuery(), stages: [{ limit: 1 }] }));
    const shown = keep.show(`question-draft.${first.slice(first.indexOf(".") + 1)}`);
    const later = [2, 3, 4].map((limit) =>
      draftAddress(keep, draftOf({ ...ordersQuery(), stages: [{ limit }] })),
    );
    const keyOf = (address: string) => `question-draft.${address.slice(address.indexOf(".") + 1)}`;
    expect(keep.where(keyOf(first))).toBe("storage");
    expect(later.map((address) => keep.where(keyOf(address)))).toEqual([
      undefined,
      "storage",
      "storage",
    ]);
    shown();
  });
});

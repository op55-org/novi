import { call, col, lit } from "@novi/core";
import { addFilter } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import {
  draftAddress,
  draftOf,
  readDraftAddress,
  startAddress,
} from "../../src/features/questions/draft.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, metadata, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * An unsaved question is the person's own: it is kept in the tab, and the
 * address names it by a key and the session's scope, whatever its size, so
 * reload, back, and forward bring it back while nothing of it can be read
 * from the address. Where this session does not keep it, the page says so;
 * a draft of another session's is not opened. A new question on a table
 * holds nothing of anyone's and opens anywhere.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ANA = "01a24000-0000-7000-8000-000000000001";
const MIA = "01a24000-0000-7000-8000-0000000000a2";

/** Orders whose status is a text of `length` characters: a draft of a size to choose. */
const sized = (length: number) =>
  draftOf(
    addFilter(ordersQuery(), 0, call("=", [col("status"), lit("x".repeat(length))]), {
      metadata: metadata.provider,
    }).query,
  );

describe("a draft's address", () => {
  it("names every draft by a key in the tab's store, never by what it holds", () => {
    sessionStorage.clear();
    const keep = new KeptWork();
    keep.claim(ANA);
    for (const draft of [sized(1), sized(20_000)]) {
      const address = draftAddress(keep, draft);
      expect(address).toMatch(/^~[0-9a-z]+\.[0-9a-z-]+$/);
      expect(address.length).toBeLessThan(40);
      expect(readDraftAddress(keep, address)).toEqual({ kind: "draft", draft });
      // The same draft has the same address; a reload finds it.
      expect(draftAddress(keep, draft)).toBe(address);
      const reloaded = new KeptWork();
      reloaded.claim(ANA);
      expect(readDraftAddress(reloaded, address)).toEqual({ kind: "draft", draft });
    }
  });

  it("keeps a draft with the revision it was started from", () => {
    sessionStorage.clear();
    const keep = new KeptWork();
    keep.claim(ANA);
    const draft = { ...sized(3), revision: 2 };
    const read = readDraftAddress(keep, draftAddress(keep, draft));
    expect(read).toEqual({ kind: "draft", draft });
    expect(readDraftAddress(keep, draftAddress(keep, sized(3)))).not.toEqual(read);
  });

  it("does not open another session's draft, nor a whole draft an older release wrote", () => {
    sessionStorage.clear();
    const keep = new KeptWork();
    keep.claim(ANA);
    const address = draftAddress(keep, sized(4));
    keep.claim(MIA);
    expect(readDraftAddress(keep, address)).toEqual({ kind: "foreign" });
    // What Ana kept is gone from the store too.
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain("xxxx");
    const whole = btoa(JSON.stringify({ version: 1, ...sized(4) }));
    expect(readDraftAddress(keep, whole)).toEqual({ kind: "foreign" });
    // One of this session's that the tab does not keep is missing, not someone else's.
    expect(readDraftAddress(keep, `~${keep.scope()}.abc123`)).toEqual({ kind: "missing" });
  });

  it("opens a new question on a table anywhere", () => {
    sessionStorage.clear();
    const address = startAddress(DATASOURCE, { schema: null, name: "orders" });
    expect(readDraftAddress(new KeptWork(), address)).toEqual({
      kind: "draft",
      draft: draftOf(ordersQuery()),
    });
  });
});

describe("a draft in the tab", () => {
  useBoxes(1200, 800);

  function shop() {
    const api = new FakeQuestionApi();
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
    return api;
  }

  it("comes back on reload, back, and forward", async () => {
    const api = shop();
    const start = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
    const app = openQuestion(api, start);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Limit the rows" }));
    const editor = await screen.findByRole("dialog", { name: "Row limit" });
    await user.click(within(editor).getByRole("button", { name: "First 10 rows" }));

    const q = () => (app.router.state.location.search as { q?: string }).q ?? "";
    await waitFor(() => expect(q()).toMatch(/^~/));
    const kept = q();

    // Back is the table as it started; forward is the draft with the limit.
    app.router.history.back();
    await waitFor(() => expect(q()).toMatch(/^start\./));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Row limit/ })).toBeNull());
    app.router.history.forward();
    await waitFor(() => expect(q()).toBe(kept));
    expect(await screen.findByRole("button", { name: /^Row limit/ })).toBeDefined();

    // A reload of the page finds it in the tab.
    app.unmount();
    openQuestion(shop(), `/question/new?q=${kept}`, { reload: true });
    expect(await screen.findByRole("button", { name: /^Row limit/ })).toBeDefined();
  });

  it("says in a line that it is not here where this session does not keep it, and offers a new question", async () => {
    openQuestion(shop(), (keep) => `/question/new?q=~${keep.scope()}.abc123`);
    expect(
      await screen.findByRole("heading", { level: 1, name: "This unsaved question is not here." }),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Start a new question" })).toBeDefined();
  });

  it("opens a saved question as saved from the line that says its draft is not here", async () => {
    const api = shop();
    const id = "0193b000-0000-7000-8000-00000000b402";
    api.questions.set(id, savedQuestion(id, "Order count", ordersQuery()));
    const app = openQuestion(api, (keep) => `/question/${id}?q=~${keep.scope()}.abc123`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: "Open the question as saved" }));
    expect(await screen.findByRole("textbox", { name: "Question name" })).toBeDefined();
    expect(screen.queryByText("This unsaved question is not here.")).toBeNull();
    expect((app.router.state.location.search as { q?: string }).q).toBeUndefined();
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

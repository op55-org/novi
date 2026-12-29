import { historyRoutes, questionRoutes } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { openLimit, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

afterEach(() => vi.unstubAllGlobals());
const id = "0193b000-0000-7000-8000-00000000b001";
const restore = /\/restore-version$/;
const chosen = /\/history\/question\/[^/]+\/1$/;
function setup(viewer = false) {
  const api = new FakeQuestionApi();
  const original = savedQuestion(id, "First", ordersQuery());
  api.questions.set(id, original);
  api.saveAsSomeoneElse(id, {
    name: "Second",
    query: { ...ordersQuery(), stages: [{ limit: 5 }] },
    actions: { ...original.actions, edit: !viewer },
  });
  const app = openQuestion(api, `/question/${id}`);
  const user = userEvent.setup();
  const click = async (name: string | RegExp) =>
    user.click(await screen.findByRole("button", { name }));
  async function list() {
    await click("More");
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    return screen.findByRole("dialog", { name: "History" });
  }
  async function first() {
    await list();
    await click(/Created/);
    return screen.findByRole("dialog", { name: "First" });
  }
  return { api, app, user, list, first, click, original };
}

describe("a past version over the question", () => {
  useBoxes(1200, 800);
  it("runs the chosen draft, leaves a viewer no restore, and Escape abandons it", async () => {
    const { first, api, user } = setup(true);
    const dialog = await first();
    expect(within(dialog).queryByRole("button", { name: "Restore this version" })).toBeNull();
    await waitFor(() =>
      expect(api.runs).toContainEqual(
        expect.objectContaining({ questionId: null, query: ordersQuery() }),
      ),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.callsTo("POST", restore)).toHaveLength(0);
    expect(api.questions.get(id)?.name).toBe("Second");
  });
  it("says when its answer was kept from before, and reads the data again on Refresh", async () => {
    const { first, api, user } = setup();
    const answered = api.answer;
    api.answer = (run) => {
      const result = answered(run);
      const computedAt = new Date(Date.now() - 3 * 60_000).toISOString();
      return "code" in result ? result : { ...result, computedAt, fromCache: !run.fresh };
    };
    const dialog = await first();
    await within(dialog).findByText("From the cache, computed 3 minutes ago");
    await user.click(within(dialog).getByRole("button", { name: "Refresh" }));
    await within(dialog).findByText("Ran 3 minutes ago");
    expect(api.runs.at(-1)).toMatchObject({ questionId: null, fresh: true });
  });
  it("preserves SQL blanks, marks the differing span and shows a draft refusal on losing SQL access", async () => {
    const api = new FakeQuestionApi();
    const sql = {
      type: "native" as const,
      version: 1 as const,
      datasourceId: ordersQuery().datasourceId,
      language: "sql",
      text: "  select 17  ",
      tags: [],
    };
    api.questions.set(id, savedQuestion(id, "Count", sql));
    api.saveAsSomeoneElse(id, { query: { ...sql, text: "  select 24  " } });
    api.datasource = {
      ...api.datasource,
      access: { ...api.datasource.access, canWriteNative: false },
    };
    openQuestion(api, `/question/${id}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    await user.click(await screen.findByText("Compare queries"));
    const list = screen.getByRole("dialog", { name: "History" });
    expect([...list.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "17",
      "24",
    ]);
    await user.click(within(list).getByRole("button", { name: /Created/ }));
    const old = await screen.findByRole("dialog", { name: "Count" });
    expect(old.querySelector("pre")?.textContent).toBe(sql.text);
    expect(await within(old).findByText(/but not write SQL/)).toBeDefined();
    await user.click(within(old).getByRole("button", { name: "Restore this version" }));
    await waitFor(() => expect(api.callsTo("POST", restore)).toHaveLength(1));
    expect(api.questions.get(id)?.revision).toBe(2);
    expect(screen.getByRole("dialog", { name: "Count" })).toBeDefined();
  });
  it("runs a version's SQL as a draft of its question, whose names its chart holds", async () => {
    const api = new FakeQuestionApi();
    const sql = {
      type: "native" as const,
      version: 1 as const,
      datasourceId: ordersQuery().datasourceId,
      language: "sql",
      text: "SELECT 20 AS amount, 300 AS amount",
      tags: [],
    };
    api.questions.set(id, savedQuestion(id, "Count", sql));
    api.saveAsSomeoneElse(id, { name: "Counted" });
    openQuestion(api, `/question/${id}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: /Created/ }));
    await screen.findByRole("dialog", { name: "Count" });
    await waitFor(() =>
      expect(api.runs).toContainEqual(
        expect.objectContaining({ questionId: null, sql, draftOf: id }),
      ),
    );
  });
  it("says when the oldest revision left is later than creation", async () => {
    const api = new FakeQuestionApi();
    const current = { ...savedQuestion(id, "Last", ordersQuery()), revision: 103 };
    api.questions.set(id, current);
    api.saveAsSomeoneElse(id, { name: "Today" });
    openQuestion(api, `/question/${id}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    expect(await screen.findByText("Earlier history is not kept")).toBeDefined();
    expect(screen.queryByText("Created")).toBeNull();
  });
  it("drops an abandoned read before opening another version", async () => {
    const { list, click, api, user } = setup();
    api.saveAsSomeoneElse(id, { name: "Third" });
    const held = api.wire.hold("GET", chosen);
    await list();
    await click(/Created/);
    await waitFor(() => expect(held.count()).toBe(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(held.count()).toBe(0));
    await list();
    await click(/Renamed “First” to “Second”/);
    held.end();
    expect(await screen.findByRole("dialog", { name: "Second" })).toBeDefined();
  });
  it("withdraws the answer and every action on it if a reread loses access", async () => {
    const { first, api, app } = setup();
    await first();
    api.questions.delete(id);
    await app.queryClient.refetchQueries({
      queryKey: apiKey(historyRoutes.get, { params: { kind: "question", id, version: 1 } }),
    });
    expect(await screen.findByText("This version is out of date")).toBeDefined();
    expect(screen.queryByRole("dialog", { name: "First" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore this version" })).toBeNull();
  });
  it("keeps the confirmed revision across a reread, then reopens History on conflict", async () => {
    const { first, api, app, click } = setup();
    await first();
    api.saveAsSomeoneElse(id, { name: "Third" });
    await app.queryClient.refetchQueries({
      queryKey: apiKey(questionRoutes.get, { params: { id } }),
    });
    await click("Restore this version");
    expect(await screen.findByText(/Someone saved changes/)).toBeDefined();
    expect(await screen.findByText("Renamed “Second” to “Third”")).toBeDefined();
    expect(api.callsTo("POST", restore)[0]?.body).toEqual({ version: 1, revision: 2 });
    expect(api.questions.get(id)?.revision).toBe(3);
  });
  it("keeps the dirty draft on Escape and after a refusal, then discards it once on success", async () => {
    const { first, api, user, click, original } = setup();
    const editor = await openLimit(user);
    await user.click(within(editor).getByRole("button", { name: "10 rows" }));
    await first();
    await click("Restore this version");
    await screen.findByRole("button", { name: "Discard and restore" });
    await user.keyboard("{Escape}");
    expect(api.callsTo("POST", restore)).toHaveLength(0);
    api.wire.interrupt("POST", restore, () =>
      refuse(400, "invalid-query", "The table Orders is missing."),
    );
    await click("Restore this version");
    await click("Discard and restore");
    expect(await screen.findByText("The table Orders is missing.")).toBeDefined();
    await click("Back to now");
    expect(await screen.findByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    await first();
    await click("Restore this version");
    await click("Discard and restore");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.questions.get(id)).toMatchObject({
      name: "First",
      query: original.query,
      revision: 3,
    });
    expect(screen.queryByRole("button", { name: /^Row limit:/ })).toBeNull();
  });
  it("holds one restore until it finishes and abandons the reply on leaving", async () => {
    const { first, api, user, app } = setup();
    const held = api.wire.hold("POST", restore);
    // The page's own run is asked before the restore reaches the server, so its answer is for
    // the revision shown: one for the restored revision has the page read the question again.
    await waitFor(() =>
      expect(api.runs).toContainEqual(expect.objectContaining({ questionId: id })),
    );
    const dialog = await first();
    const action = within(dialog).getByRole("button", { name: "Restore this version" });
    await user.dblClick(action);
    await waitFor(() => expect(held.count()).toBe(1));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "First" })).toBeDefined();
    expect(api.callsTo("POST", restore)).toHaveLength(1);
    app.unmount();
    await waitFor(() => expect(held.count()).toBe(0));
    held.end();
    expect(
      app.queryClient.getQueryData(apiKey(questionRoutes.get, { params: { id } })),
    ).toMatchObject({ revision: 2 });
  });
});

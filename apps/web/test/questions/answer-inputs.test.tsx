import {
  type Question,
  questionRoutes,
  type StructuredQuery,
  type TableMetadata,
} from "@novi/core";
import { outputColumns, resolve } from "@novi/query";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey, tablesKey } from "../../src/api/index.ts";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { dashboard, questionCard } from "../dashboards/fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { customers, datasource, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, withDraft } from "./harness.tsx";

afterEach(() => vi.unstubAllGlobals());
const status = QUESTIONS.byStatus.question;
const other = QUESTIONS.customers.question;
const input = {
  ...QUESTIONS.orders.question,
  query: ordersQuery(),
  resultColumns: outputColumns(
    resolve(ordersQuery(), questionMetadata(datasource, [orders, customers], {}).provider),
  ),
};
const nested: Question = {
  ...status,
  query: {
    ...(status.query as StructuredQuery),
    source: { type: "question", questionId: input.id },
  },
};

describe.each(["draft", "saved", "dashboard"])("the inputs of an open %s", (mode) => {
  useBoxes(1200, 800);
  function show(question: Question) {
    if (mode === "dashboard") {
      const api = new FakeDashboardApi();
      api.questions.set(question.id, question);
      api.questions.set(input.id, input);
      api.board = dashboard({
        cards: [
          questionCard(shownOf(question), { x: 0, y: 0, w: 12, h: 7 }, { questionId: question.id }),
          questionCard(shownOf(other), { x: 12, y: 0, w: 12, h: 7 }, { questionId: other.id }),
        ],
      });
      const { queryClient } = openDashboard(api);
      return { api, queryClient, region: question.name };
    }
    const api = new FakeQuestionApi();
    api.questions.set(question.id, question);
    api.questions.set(input.id, input);
    api.answer = () => QUESTIONS.byStatus.answer();
    const { queryClient } = openQuestion(
      api,
      mode === "draft"
        ? withDraft("/question/new", {
            query: question.query,
            visualization: question.visualization,
          })
        : `/question/${question.id}`,
    );
    return { api, queryClient, region: "Answer" };
  }
  async function watch(question: Question) {
    const { api, queryClient, region } = show(question);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: region });
    const chart = () => card.querySelector<HTMLElement>("[role=figure]");
    await waitFor(() => expect(chart()).toBeTruthy());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const runs = () =>
      api instanceof FakeDashboardApi ? api.runs.flatMap((run) => run.cardIds) : api.runs;
    const change = async (key: readonly unknown[]) => {
      const before = runs().length;
      api.runsGate.close();
      await act(() => queryClient.refetchQueries({ queryKey: key }));
      await waitFor(() => expect(runs()).toHaveLength(before + 1));
      expect(card.querySelector("[data-stale]")).toBeTruthy();
      chart()?.focus();
      await user.keyboard("{ArrowRight}{Enter}");
      expect(screen.queryByRole("menu")).toBeNull();
      api.runsGate.release();
      await waitFor(() => expect(card.querySelector("[data-stale]")).toBeNull());
      expect(runs()).toHaveLength(before + 1);
    };
    return { api, change, queryClient, runs };
  }
  it("retires only the answer read through the changed grant, policy or visible columns", async () => {
    const { api, change, queryClient, runs } = await watch(status);
    const replace = (
      accessKey: string,
      rowsLimited: boolean,
      level: "view" | "query" = "query",
    ) => {
      api.tables = api.tables.map(
        (table): TableMetadata =>
          table.name !== "orders"
            ? table
            : {
                ...table,
                accessKey,
                access: { level, rowsLimited },
                fields: table.fields.map((field) =>
                  field.name === "total" ? { ...field, visibility: "hidden" } : field,
                ),
              },
      );
    };
    for (const key of [
      "hidden field",
      "policy one",
      "policy two",
      "policy removed",
      "left unrestricted group",
    ]) {
      replace(key, ["policy one", "policy two", "left unrestricted group"].includes(key));
      await change(tablesKey());
    }
    const count = runs().length;
    await act(() => queryClient.refetchQueries({ queryKey: tablesKey() }));
    expect(runs()).toHaveLength(count);
    replace("narrowed", false, "view");
    if (mode === "draft") {
      await act(() => queryClient.refetchQueries({ queryKey: tablesKey() }));
      await screen.findByText(/access to build questions/);
      expect(runs()).toHaveLength(count);
    } else await change(tablesKey());
  });
  it("follows the revision and table access of a saved input", async () => {
    const { api, change } = await watch(nested);
    api.questions.set(input.id, {
      ...input,
      name: "Only one order",
      revision: 2,
      query: { ...input.query, stages: [{ limit: 1 }] },
    });
    await change(apiKey(questionRoutes.get, { params: { id: input.id } }));
    api.tables = api.tables.map((table) =>
      table.name === "orders"
        ? { ...table, accessKey: "restricted", access: { ...table.access, rowsLimited: true } }
        : table,
    );
    await change(tablesKey());
  });
});

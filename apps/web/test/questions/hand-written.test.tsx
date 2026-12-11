import type { DatasourceSummary } from "@novi/core";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { customers, datasource, orders, patternLanguage } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion } from "./harness.tsx";

/**
 * A data source whose engine builds no questions, as the server says (its
 * capabilities), takes only questions written by hand: the list of data
 * does not offer its tables, and Browse says why in the languages the
 * server names.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const handWritten = (languages: DatasourceSummary["languages"]): DatasourceSummary => ({
  ...datasource,
  capabilities: datasource.capabilities && { ...datasource.capabilities, structured: false },
  languages,
});

describe("a data source whose engine builds no questions", () => {
  useBoxes(1200, 800);

  it("is not offered in the list of data", async () => {
    const api = new FakeQuestionApi();
    api.tables = [orders, customers];
    api.datasource = handWritten([patternLanguage]);
    openQuestion(api, "/question/new");
    await screen.findByRole("heading", { name: "New question" });
    expect(await screen.findByText("No data to ask about yet")).toBeDefined();
    expect(screen.queryByRole("option", { name: /Orders/ })).toBeNull();
    // Nothing asked for tables that would not be offered.
    expect(api.calls.some((call) => /\/table-list$|\/tables\/fields$/.test(call.path))).toBe(false);
  });

  it("says in Browse which languages its questions are written in", async () => {
    const api = new FakeQuestionApi();
    api.tables = [orders, customers];
    api.datasource = handWritten([
      patternLanguage,
      { ...patternLanguage, id: "other", displayName: "OtherQL" },
    ]);
    openQuestion(api, "/browse");
    expect(
      await screen.findByText(
        "Questions on this data are written by hand, in InfluxQL or OtherQL.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("link", { name: /Orders/ })).toBeNull();
    expect(api.calls.some((call) => call.path.includes("/table"))).toBe(false);
  });
});

import {
  AUTO_VISUALIZATION,
  type CardInput,
  type DashboardSnapshot,
  type NativeQuery,
  newId,
  type QuestionSnapshot,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  changedText,
  compareVersions,
  type HistoryNames,
  revisionWords,
  tagWords,
} from "../src/index.ts";

const place = newId();
const question: QuestionSnapshot = {
  name: "Sales",
  description: null,
  collectionId: place,
  dashboardId: null,
  archived: false,
  version: 1,
  query: {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: newId(),
    text: "select 1",
    tags: [],
  },
  visualization: AUTO_VISUALIZATION,
  resultColumns: [],
};
const card: Extract<CardInput, { kind: "question" }> = {
  id: newId(),
  kind: "question",
  questionId: newId(),
  tabId: null,
  x: 0,
  y: 0,
  w: 4,
  h: 3,
};
const filter = { id: "region", slug: "region", type: "text" as const, name: "Region" };
const tab = { id: newId(), name: "Daily" };
const dashboard: DashboardSnapshot = {
  version: 2,
  collectionId: place,
  name: "Sales",
  description: null,
  archived: false,
  questions: [],
  cards: [card],
  tabs: [tab],
  parameters: [filter],
};
const names: HistoryNames = {
  collection: (id) => (id === place ? "Sales" : undefined),
  question: () => "Orders",
  sentence: () => null,
};
type Snapshot = QuestionSnapshot | DashboardSnapshot;

describe("the words of a revision", () => {
  it.each<[Snapshot, Snapshot, string[]]>([
    [
      question,
      {
        ...question,
        name: "Profit",
        description: "private",
        collectionId: newId(),
        archived: true,
      },
      [
        "Renamed “Sales” to “Profit”",
        "Added a description",
        "Moved from Sales to a collection you cannot see",
        "Moved to the trash",
      ],
    ],
    [
      { ...question, description: "secret", archived: true },
      question,
      ["Removed the description", "Taken out of the trash"],
    ],
    [
      question,
      { ...question, visualization: { type: "line", settings: {} } },
      ["Changed the chart"],
    ],
    [
      question,
      { ...question, visualization: { ...AUTO_VISUALIZATION, settings: { x: 1 } } },
      ["Changed the chart settings"],
    ],
    [
      dashboard,
      { ...dashboard, cards: [], tabs: [], parameters: [] },
      ["Removed 1 card (“Orders”)", "Removed the filter “Region”", "Removed the tab “Daily”"],
    ],
    [
      { ...dashboard, cards: [], tabs: [], parameters: [] },
      dashboard,
      ["Added 1 card (“Orders”)", "Added the filter “Region”", "Added the tab “Daily”"],
    ],
    [
      dashboard,
      {
        ...dashboard,
        cards: [{ ...card, x: 1, w: 5, overrides: { title: "All orders" } }],
        tabs: [{ ...tab, name: "Weekly" }],
        parameters: [{ ...filter, default: "hidden" }],
      },
      [
        "Moved 1 card (“Orders”)",
        "Resized 1 card (“Orders”)",
        "Changed the settings on 1 card (“Orders”)",
        "Changed the filter “Region”",
        "Changed the tab “Weekly”",
      ],
    ],
    [
      { ...dashboard, cards: [{ ...card, kind: "text", text: "some" }] },
      { ...dashboard, cards: [{ ...card, kind: "text", text: "other" }] },
      ["Changed the text on 1 card"],
    ],
    [
      dashboard,
      { ...dashboard, questions: [{ id: card.questionId, revision: 2 }] },
      ["Changed the question on 1 card (“Orders”)"],
    ],
    [
      dashboard,
      { ...dashboard, cards: Array.from({ length: 4 }, () => ({ ...card, id: newId() })) },
      ["Removed 1 card (“Orders”)", "Added 4 cards"],
    ],
    [
      { ...question, description: "First" },
      { ...question, description: "Last" },
      ["Changed the description"],
    ],
    [
      { ...dashboard, tabs: [tab, { id: "two", name: "Two" }] },
      { ...dashboard, tabs: [{ id: "two", name: "Two" }, tab] },
      ["Reordered the tabs"],
    ],
    [
      { ...dashboard, cards: [{ ...card, kind: "link", url: "https://example.org/" }] },
      { ...dashboard, cards: [{ ...card, kind: "link", url: "https://example.org/orders" }] },
      ["Changed the link from https://example.org/ to https://example.org/orders"],
    ],
    [
      { ...dashboard, cards: [{ ...card, kind: "heading", text: "January" }] },
      { ...dashboard, cards: [{ ...card, kind: "heading", text: "February" }] },
      ["Changed the text on 1 card (“February”)"],
    ],
    [question, { ...question, version: 1 }, []],
  ])("describes pair %#", (before, after, expected) =>
    expect(compareVersions(before, after, names).changes).toEqual(expected),
  );

  it("names a card by its title, and by its place where the title could be another's", () => {
    const moved = { ...dashboard, cards: [{ ...card, x: card.x + 1 }] };
    const changes = (title: string | undefined, at?: number) =>
      compareVersions(dashboard, moved, { ...names, question: () => title, place: () => at })
        .changes;
    expect(changes("Stock")).toEqual(["Moved 1 card (“Stock”)"]);
    expect(changes("Stock", 2)).toEqual(["Moved 1 card (“Stock” card 2)"]);
    expect(changes("", 2)).toEqual(["Moved 1 card (card 2)"]);
    // A card whose title cannot be read says nothing of where it is either.
    expect(changes(undefined, 2)).toEqual(["Moved 1 card"]);
  });

  it("describes tag values exactly and never names an unavailable field", () => {
    const query: NativeQuery = {
      type: "native",
      version: 1,
      datasourceId: newId(),
      language: "sql",
      text: "select * where {{shop}}",
      tags: [
        {
          name: "shop",
          kind: "field-filter",
          type: "text",
          field: { schema: "private", table: "customers", column: "secret", alias: "alias" },
          multiple: true,
          default: [" A ", "B"],
        },
        { name: "flag", kind: "value", type: "boolean", required: true, default: false },
        {
          name: "when",
          kind: "value",
          type: "date-range",
          default: { type: "absolute", from: "2026-04-01", to: "2026-04-12" },
        },
        {
          name: "period",
          kind: "value",
          type: "date-range",
          default: {
            type: "relative",
            amount: 3,
            direction: "last",
            unit: "day",
            includeCurrent: true,
          },
        },
      ],
    };
    const words = tagWords(query, () => undefined);
    expect(words).not.toMatch(/private|customers|secret|alias/);
    expect(words).toContain(
      'a field you can’t see · text · equals · multiple values · optional · default " A ", "B"',
    );
    expect(words).toContain("value · boolean · required · default false");
    expect(words).toContain("2026-04-01 to 2026-04-12");
    expect(words).toContain("last 3 days including this one");
    expect(tagWords(query, () => "Customers · Contact")).toContain(
      "Customers · Contact (private.customers.secret) as alias",
    );
  });

  it("marks the differing run without splitting characters or dropping blanks", () => {
    if (question.query.type !== "native") throw new Error();
    const result = compareVersions(
      question,
      { ...question, query: { ...question.query, text: "select 2" } },
      names,
    );
    expect(result).toEqual({
      changes: ["Changed the query"],
      query: { before: "select 1", after: "select 2", native: true },
    });
    expect(changedText("  🦕 a", "  🦖 a")).toEqual([
      { start: "  ", changed: "🦕", end: " a" },
      { start: "  ", changed: "🦖", end: " a" },
    ]);
  });

  it("says nothing of a hidden title or the contents of an unreadable version", () => {
    const change = compareVersions(
      { ...dashboard, cards: [] },
      { ...dashboard, cards: [{ ...card, overrides: { title: "secret" } }] },
      { ...names, question: () => undefined },
    );
    expect(change.changes).toEqual(["Added 1 card"]);
    const hidden = compareVersions(
      dashboard,
      { ...dashboard, cards: [{ ...card, overrides: { title: "secret" } }] },
      { ...names, question: () => undefined },
    );
    expect(hidden.changes).toEqual([]);
    const entry = {
      ...change,
      revision: 2,
      by: null,
      at: "",
      restoredFrom: null,
      available: false,
    };
    expect(revisionWords(entry)).toEqual(["This version cannot be shown"]);
    expect(revisionWords({ ...entry, available: true, changes: [] })).toEqual(["Saved"]);
  });
});

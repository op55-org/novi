import {
  call,
  col,
  idSchema,
  lit,
  type NativeQuery,
  newId,
  type Publication,
  publicationSchema,
  type Stage,
  type StructuredQuery,
  type TemplateTag,
} from "@novi/core";
import { tagWords } from "@novi/query";
import { describe, expect, it } from "vitest";
import { digestOf } from "../src/pipeline/readings.ts";
import { cardNames, publicationChoices, reviewQueries } from "../src/sharing/publication.ts";

const source = newId();
const field = {
  schema: "public",
  table: "orders",
  column: "status",
  alias: "o",
} satisfies Required<NonNullable<TemplateTag["field"]>>;
const tag = {
  name: "choice",
  displayName: "Selection",
  kind: "field-filter",
  type: "text",
  field,
  required: true,
  multiple: true,
  operator: "equals",
  default: ["Web", "Shop"],
} satisfies Required<TemplateTag>;
const sql = {
  type: "native",
  version: 1,
  datasourceId: source,
  language: "sql",
  text: "select * from public.orders o where {{choice}}",
  tags: [tag],
} satisfies Required<NativeQuery>;
const stage = {
  joins: [
    {
      alias: "c",
      strategy: "left",
      source: { type: "table", schema: "public", table: "customers" },
      on: call("=", [col("customer_id"), col("id", { join: "c" })]),
    },
  ],
  filters: [call(">", [col("total"), lit(10)])],
  custom: [{ name: "amount", expr: col("total") }],
  fields: [col("region")],
  orderBy: [{ by: col("region"), direction: "asc" }],
  limit: 20,
  breakouts: [],
  aggregations: [],
} satisfies Required<Stage>;
const builder = {
  type: "structured",
  version: 1,
  datasourceId: source,
  source: { type: "table", schema: "public", table: "orders" },
  stages: [
    stage,
    {
      breakouts: [{ name: "region", expr: col("region") }],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
  ],
  options: { timeZone: "UTC", weekStart: 1 },
} satisfies Required<StructuredQuery>;
const tabs = ["Sales", "Details"].map((name) => ({ id: newId(), name }));
const chart = { type: "bar", version: 1, settings: { x: "region", y: "n" } };
const questions = [sql, builder]
  .map((query, index) => ({
    id: newId(),
    revision: 1,
    sentence: index ? "Orders by region" : null,
    snapshot: {
      version: 1 as const,
      name: "Orders",
      description: "Last week",
      query,
      visualization: chart,
      archived: false,
      collectionId: null,
      dashboardId: null,
      resultColumns: [],
    },
  }))
  .sort((a, b) => a.id.localeCompare(b.id));
const box = { tabId: tabs[0]?.id ?? null, x: 0, y: 0, w: 8, h: 5 };
const fixture: Publication = {
  version: 2,
  remembered: {},
  inputs: {},
  outputs: Object.fromEntries(questions.map((q) => [q.id, ["region", "n"]])),
  revision: 1,
  contentHash: "0".repeat(64),
  target: { kind: "dashboard", id: newId() },
  questionParameters: [],
  dashboard: {
    version: 2,
    name: "Shop",
    description: "Weekly",
    collectionId: newId(),
    archived: false,
    questions: [],
    tabs,
    parameters: [
      {
        id: "region",
        name: "Region",
        slug: "region",
        type: "text",
        default: "East",
        required: true,
        operator: "equals",
        multiple: false,
        values: { source: "targets" },
      },
    ],
    cards: [
      {
        ...box,
        kind: "question",
        id: newId(),
        questionId: questions[0]?.id ?? "",
        overrides: { title: "Sales", visualization: chart },
        wiring: [{ parameterId: "region", target: { type: "tag", name: "choice" } }],
      },
      { ...box, x: 8, id: newId(), kind: "link", url: "https://example.org/", title: "Orders" },
      { ...box, x: 16, id: newId(), kind: "heading", text: "Summary" },
    ],
  },
  questions,
  omitted: ["Costs"],
  tables: [{ id: newId(), datasourceId: source }],
  nativeSources: [source],
};

// Walk what the server actually hashes. Never count the seal, ids or a revision as visible evidence.
function* leaves(value: unknown, path: string[] = []): Generator<string[]> {
  if (value && typeof value === "object") {
    for (const [key, part] of Object.entries(value)) yield* leaves(part, [...path, key]);
  } else yield path;
}

function read(copy: Publication) {
  for (const q of copy.questions) {
    if (q.snapshot.query.type === "native")
      q.sentence = tagWords(q.snapshot.query, () => "Orders · Status");
  }
  copy.contentHash = digestOf(publicationChoices(copy));
  return copy;
}

describe("what the publication comparison covers", () => {
  // Storage gives each question and override its own settings, even for identical charts.
  const before = read(publicationSchema.parse(JSON.parse(JSON.stringify(fixture))));
  it("names each changed decision even when a builder sentence reads the same", () => {
    for (const path of leaves(publicationChoices(before))) {
      // The address is scoped to one target. The server refuses a seal on a different one.
      if (path[0] === "target") continue;
      const after = structuredClone(before);
      const keys = [...path];
      if (keys[0] === "questions" && keys[2] !== "id") keys.splice(2, 0, "snapshot");
      const key = keys.pop();
      const owner = keys.reduce<Record<string, unknown>>(
        (obj, part) => obj[part] as Record<string, unknown>,
        after as unknown as Record<string, unknown>,
      );
      if (!key) throw new Error("Missing path");
      const value = owner[key];
      // Document and expression discriminants are fixed. Switch variants as a whole.
      if (key === "version" && !keys.includes("visualization")) continue;
      if (key === "kind" && !keys.includes("tags")) continue;
      if (
        key === "type" &&
        !keys.includes("tags") &&
        !keys.includes("visualization") &&
        !keys.includes("parameters")
      )
        continue;
      const alternate: Record<string, string> = {
        direction: "desc",
        strategy: "inner",
        timeZone: "Europe/London",
        operator: "not-equals",
        kind: "value",
        type: keys.includes("visualization") ? "line" : "number",
      };
      owner[key] =
        alternate[key] ??
        (idSchema.safeParse(value).success
          ? newId()
          : typeof value === "number"
            ? value + 1
            : typeof value === "boolean"
              ? !value
              : `${value}2`);
      if (key === "source" && value === "targets")
        Object.assign(owner, { source: "list", options: [] });
      const label = path.join(".");
      const { changes, queries } = reviewQueries(before, read(after));
      publicationSchema.parse(after);
      expect(after.contentHash, label).not.toBe(before.contentHash);
      expect(
        changes.some((word) => typeof word !== "string" || !word.endsWith("Changed the query")) ||
          queries.some((q) => (q.before !== null || key === "id") && q.before !== q.after),
        label,
      ).toBe(true);
      if (path.includes("tags")) {
        expect(queries[0]?.before, label).toBeTruthy();
        expect(queries[0]?.before, label).not.toBe(queries[0]?.after);
      }
    }
  });

  it.each(["required", "multiple"] as const)(
    "binds the dashboard filter's %s setting on its own",
    (setting) => {
      const changed = structuredClone(before);
      const control = changed.dashboard?.parameters[0];
      if (!control) throw Error("Missing control");
      control[setting] = !control[setting];
      expect(digestOf(publicationChoices(changed))).not.toBe(digestOf(publicationChoices(before)));
    },
  );

  it("hashes every decision: taking one out of the comparison changes this list", () => {
    // The walk above holds what is added to the hash. This holds what is there.
    const choices = publicationChoices(before);
    const keys = (value: object | null | undefined) => Object.keys(value ?? {}).sort();
    expect(keys(choices)).toEqual([
      "dashboard",
      "nativeSources",
      "omitted",
      "outputs",
      "questions",
      "tables",
      "target",
    ]);
    expect(keys(choices.dashboard)).toEqual(["cards", "description", "name", "parameters", "tabs"]);
    for (const question of choices.questions)
      expect(keys(question)).toEqual(["description", "id", "name", "query", "visualization"]);
  });

  it("includes every destination, question and output in an unchanged takeover", () => {
    const review = reviewQueries(before, before);
    expect(review.changes).toEqual([]);
    expect(review.contents.cards.map((card) => card.text)).toEqual([
      "Sales",
      "Orders · https://example.org/",
      "Summary",
    ]);
    expect(review.contents.questions).toHaveLength(2);
    expect(review.contents.questions.find((q) => q.native)).toMatchObject({
      text: expect.stringContaining(sql.text),
      outputs: ["region", "n"],
    });
  });

  it("gives each column that is added, removed or repeated as an entry of its own", () => {
    const [question] = before.questions;
    if (!question) throw new Error("Missing question");
    const changed = (outputs: string[]) => {
      const after = structuredClone(before);
      if (after.version === 2) after.outputs[question.id] = outputs;
      return reviewQueries(before, read(after)).changes;
    };
    // One column's name can read as the two that go.
    expect(changed(["region, n"])).toEqual([
      { text: "Shows a column added to Orders", names: ["region, n"] },
      { text: "Stops showing columns of Orders", names: ["region", "n"] },
    ]);
    expect(changed(["n", "region", "region, n", "region, n"])).toEqual([
      { text: "“Orders” cannot answer because its SQL repeats", names: ["region, n"] },
      { text: "Shows a column added to Orders", names: ["region, n"] },
    ]);
    expect(reviewQueries(undefined, before).changes).toContainEqual({
      text: "Shows Orders",
      names: ["region", "n"],
    });
  });

  it("shows the order of tabs and the destination of a link card as separate decisions", () => {
    const after = structuredClone(before);
    expect(reviewQueries(undefined, before).changes.join(" ")).toContain("https://example.org/");
    after.dashboard?.tabs.reverse();
    const link = after.dashboard?.cards.find((c) => c.kind === "link");
    if (!link) throw new Error("Missing link");
    link.url = "https://example.org/returns";
    expect(reviewQueries(before, read(after)).changes).toEqual([
      "Changed the link from https://example.org/ to https://example.org/returns",
      "Reordered the tabs",
    ]);
  });

  it("names the place of a changed card that shares its title, before and after", () => {
    const board = structuredClone(before);
    const card = board.dashboard?.cards[0];
    if (card?.kind !== "question" || !board.dashboard) throw new Error("Missing card");
    const twin = { ...structuredClone(card), id: newId(), y: 5 };
    board.dashboard.cards.push(twin);
    read(board);
    const changed = structuredClone(board);
    const other = changed.dashboard?.cards.at(-1);
    if (other?.kind !== "question") throw new Error("Missing card");
    other.overrides = { ...other.overrides, visualization: { ...chart, type: "line" } };
    expect(reviewQueries(board, read(changed)).changes).toEqual([
      "Changed the settings on 1 card (“Sales” card 4)",
    ]);
    const removed = structuredClone(board);
    removed.dashboard?.cards.pop();
    expect(reviewQueries(board, read(removed)).changes).toEqual([
      "Removed 1 card (“Sales” card 4)",
    ]);
    // Alone under its title again, the card is named by it.
    card.overrides = { title: "Returns" };
    const renamed = structuredClone(board);
    const last = renamed.dashboard?.cards.at(-1);
    if (last?.kind !== "question") throw new Error("Missing card");
    last.wiring = [];
    expect(reviewQueries(read(board), read(renamed)).changes).toEqual([
      "Changed the settings on 1 card (“Sales”)",
    ]);
  });
});

describe("what tells a card of a review apart", () => {
  type Card = { title: string; lands?: string[] };
  const named = (cards: Card[]) => {
    const names = cardNames(cards.map((card, i) => ({ ...card, id: String(i), place: i + 1 })));
    return cards.map((_, i) => names.get(String(i)));
  };
  /** Everything a review prints for a card: the words, and its place as a mark after them. */
  const printed = (cards: Card[]) =>
    named(cards).map((name, i) =>
      ["", ...(cards[i]?.lands ?? [])].map((land) =>
        JSON.stringify([seen([name?.text, land].filter(Boolean).join(" · ")), name?.place]),
      ),
    );
  /** Words as a reader sees them: a joiner is not there, and a non-breaking blank is a blank. */
  const seen = (words: string) =>
    words
      .replace(/\u200c|\u200d|\ufe0f|\u00ad/g, "")
      .replace(/\u00a0/g, " ")
      .trim();

  // Each title spells what the review would print, or once printed, for another card.
  it.each([
    "Stock",
    "Stock (card 1)",
    "Stock (card 2)",
    "Stock card 1",
    "Stock · Card 1",
    "Stock · origin",
    "Stock · origin (card 1)",
    "Stock · Step 1",
    "Stock ·",
    "Card 1",
    "1",
    "Stock\u00a0(card 1)",
    "Stock\u200d",
    "\u200cStock",
    "Stock\ufe0f",
    "Sto\u00adck",
    "Stock\u200d · origin",
    "Stock\u00a0· origin",
  ])("never lets the title %j print as another card", (title) => {
    const lands = ["origin", "Step 1 · origin", "· origin", "Card 1"];
    for (const cards of [
      [
        { title: "Stock", lands },
        { title: "Stock", lands },
        { title, lands },
      ],
      [
        { title: "Stock", lands },
        { title, lands },
      ],
      [{ title, lands }, { title: "Stock" }, { title: "Stock", lands }],
    ]) {
      const all = printed(cards);
      for (const [i, one] of all.entries())
        for (const other of all.slice(i + 1))
          expect(one.filter((words) => other.includes(words))).toEqual([]);
    }
  });

  it("gives a place only where another card's words could be the same", () => {
    expect(
      named([
        { title: "Stock", lands: ["origin"] },
        { title: "Stocks", lands: ["origin"] },
        { title: "Stock (card 1)", lands: ["origin"] },
        { title: "Sales" },
      ]),
    ).toEqual([
      { text: "Stock" },
      { text: "Stocks" },
      { text: "Stock (card 1)" },
      { text: "Sales" },
    ]);
    expect(named([{ title: "Stock" }, { title: "Stock" }, { title: "Sales" }])).toEqual([
      { text: "Stock", place: 1 },
      { text: "Stock", place: 2 },
      { text: "Sales" },
    ]);
    // Two titles that look the same are the same to whoever approves them.
    expect(named([{ title: "Stock A" }, { title: "Stock\u00a0A" }])).toEqual([
      { text: "Stock A", place: 1 },
      { text: "Stock\u00a0A", place: 2 },
    ]);
    expect(named([{ title: "Stock" }, { title: "Stock\u200d" }, { title: "Sales" }])).toEqual([
      { text: "Stock", place: 1 },
      { text: "Stock\u200d", place: 2 },
      { text: "Sales" },
    ]);
    // A card without a title has nothing else to be known by.
    expect(named([{ title: "" }, { title: "Sales" }])).toEqual([
      { text: "", place: 1 },
      { text: "Sales" },
    ]);
  });
});

import type {
  BaseType,
  DatasourceSummary,
  Field,
  FilterValues,
  SourceLanguage,
  StructuredQuery,
  TableMetadata,
} from "@novi/core";
import { newQuery } from "@novi/query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { useReducer } from "react";
import { vi } from "vitest";
import { draftOf } from "../../src/features/questions/draft.ts";
import { editorReducer, initialEditor } from "../../src/features/questions/history.ts";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { QuestionSentence } from "../../src/features/questions/sentence/QuestionSentence.tsx";
import { TooltipProvider } from "../../src/ui/index.ts";

/** A small shop like the sample data: orders, each of a customer. */

export const DATASOURCE = "0193a000-0000-7000-8000-000000000001";
const DAY = 24 * 60 * 60 * 1000;
let fieldNumber = 0;

function field(name: string, baseType: BaseType, extra: Partial<Field> = {}): Field {
  fieldNumber += 1;
  return {
    id: `0193a000-0000-7000-8000-${String(fieldNumber).padStart(12, "0")}`,
    name,
    displayName: name
      .replace(/_/g, " ")
      .replace(/^./, (c) => c.toUpperCase())
      .replace(/\bid$/i, "ID"),
    description: null,
    databaseType: baseType,
    baseType,
    semanticType: null,
    temporalStorage: baseType === "datetime" ? "instant" : null,
    position: fieldNumber,
    nullable: true,
    primaryKey: false,
    declaredPrimaryKey: false,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
    active: true,
    ...extra,
  };
}

const profile = (distinctCount: number, min: number | null = null, max: number | null = null) => ({
  distinctCount,
  nullShare: 0,
  min,
  max,
  sampledAt: "2026-12-01T00:00:00Z",
});

function table(name: string, displayName: string, fields: Field[]): TableMetadata {
  return {
    id: `0193a000-0000-7000-9000-${String(fields.length).padStart(4, "0")}${name.length.toString().padStart(8, "0")}`,
    datasourceId: DATASOURCE,
    schema: null,
    name,
    displayName,
    description: null,
    kind: "table",
    visible: true,
    active: true,
    rowEstimate: 1000,
    partitionKey: [],
    sortKey: [],
    mainTime: null,
    fields,
    large: false,
    accessKey: "all",
    access: { level: "query", rowsLimited: false },
  };
}

export const statusField = field("status", "string", {
  semanticType: "category",
  fingerprint: profile(5),
});
export const nameField = field("name", "string", { fingerprint: profile(5000) });

export const orders = table("orders", "Orders", [
  field("id", "integer", { semanticType: "key", primaryKey: true }),
  field("customer_id", "integer", {
    semanticType: "foreign-key",
    foreignKey: { schema: null, table: "customers", column: "id", declaredBy: "database" },
  }),
  statusField,
  field("created_at", "datetime", {
    semanticType: "created-at",
    fingerprint: profile(1000, Date.UTC(2023, 11, 1), Date.UTC(2023, 11, 1) + 3 * 365 * DAY),
  }),
  field("total", "decimal", { semanticType: "currency", fingerprint: profile(800, 1, 900) }),
  field("gift", "boolean"),
]);

export const customers = table("customers", "Customers", [
  field("id", "integer", { semanticType: "key", primaryKey: true }),
  nameField,
  field("country", "string", { fingerprint: profile(14) }),
]);

export const datasource: DatasourceSummary = {
  id: DATASOURCE,
  name: "Sample data",
  description: null,
  engine: "sqlite",
  engineName: "SQLite",
  engineAvailable: true,
  timeZone: null,
  access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
  sync: { status: "ok", startedAt: null, lastSyncedAt: null, lastError: null, progress: null },
  capabilities: {
    structured: true,
    native: true,
    schemas: false,
    foreignKeys: true,
    cancellation: "abandon",
    readOnly: "connection",
    binds: true,
    limits: { time: false, rows: false, bytes: false, read: false },
    billsByRead: false,
    resumesListing: true,
  },
  // Its SQL, with SQLite's lexical rules as its dialect declares them.
  languages: [
    {
      id: "sql",
      displayName: "SQL",
      syntax: {
        optionalClauses: true,
        tagKinds: ["value", "field-filter"],
        strings: [{ quote: "'", backslash: false }],
        escapeStrings: false,
        dollarQuotes: false,
        identifiers: ['"', "`", "["],
        identifierCase: "insensitive",
        dashCommentNeedsSpace: false,
        hashComments: false,
        nestedBlockComments: false,
        executableComments: false,
        placeholders: { question: true, dollarNumber: false, named: [":", "@", "$"] },
      },
      sql: true,
    },
  ],
};

/**
 * A language of its own beside SQL, as an engine may declare one: its
 * text holds regular expressions, and its questions take values only.
 */
export const patternLanguage: SourceLanguage = {
  id: "influxql",
  displayName: "InfluxQL",
  syntax: {
    optionalClauses: true,
    tagKinds: ["value"],
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ['"'],
    identifierBackslash: true,
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    executableComments: false,
    regexes: {
      afterWords: ["SELECT", "FROM", "WHERE", "BY", "AND", "OR"],
      afterSigns: [
        "(",
        ",",
        ".",
        "=",
        "<",
        ">",
        "=~",
        "!~",
        "+",
        "-",
        "*",
        "/",
        "%",
        "&",
        "|",
        "^",
      ],
    },
    placeholders: { question: false, dollarNumber: true, named: ["$"] },
  },
  sql: false,
};

export const metadata = questionMetadata(datasource, [orders, customers], {});

/** Orders' rows: a new question on the table. */
export const ordersQuery = (): StructuredQuery =>
  newQuery(DATASOURCE, { type: "table", schema: null, table: "orders" });

/**
 * Answers the field values route as the server would, from these lists by
 * field id; every request is recorded.
 */
export function stubFieldValues(lists: Record<string, FilterValues>): string[] {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input), "http://novi.test");
      asked.push(url.pathname + url.search);
      const match = /^\/api\/v1\/fields\/([^/]+)\/values$/.exec(url.pathname);
      const list = match ? lists[match[1] ?? ""] : undefined;
      if (!list) {
        return new Response(
          JSON.stringify({ error: { code: "not-found", message: "No such route." } }),
          {
            status: 404,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      const search = url.searchParams.get("search")?.toLowerCase() ?? "";
      const values = list.values.filter((entry) =>
        String(entry.value).toLowerCase().includes(search),
      );
      return new Response(JSON.stringify({ ...list, values }), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return asked;
}

/**
 * The sentence of a question being edited, as the page holds it: edits go
 * through the page's reducer. `query()` is the question now.
 */
export function renderSentence(start: StructuredQuery = ordersQuery(), timeZone = "UTC") {
  let current = start;
  function Harness() {
    const [state, dispatch] = useReducer(editorReducer, draftOf(start), initialEditor);
    const query = state.present.query;
    if (query.type !== "structured") throw new Error("The sentence edits built questions.");
    current = query;
    return (
      <QuestionSentence
        query={query}
        metadata={metadata}
        asOpened={state.present.asOpened}
        timeZone={timeZone}
        onEdit={(edit) => dispatch({ type: "edit", edit })}
      />
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Harness />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { ...view, query: () => current };
}

/**
 * Opens the row limit's editor as a person does: the limit's phrase when the
 * question has one, otherwise "Row limit" in Add, where the sentence offers
 * it. Returns the popover the editor is in.
 */
export async function openLimit(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const add = await screen.findByRole("button", { name: "Add to the question" });
  const phrase = screen.queryByRole("button", { name: /^Row limit:/ });
  if (phrase) {
    await user.click(phrase);
    return screen.findByRole("dialog", { name: "Row limit" });
  }
  await user.click(add);
  const popover = await screen.findByRole("dialog", { name: "Add" });
  await user.click(within(popover).getByRole("option", { name: "Row limit" }));
  return popover;
}

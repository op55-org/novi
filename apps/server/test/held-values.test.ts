import { DatabaseSync } from "node:sqlite";
import {
  col,
  newId,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
  type StructuredQuery,
  type TableView,
  type ViewWindow,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { queueSync } from "../src/datasources/sync.ts";
import { dataSources } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { runHeld } from "../src/pipeline/run.ts";
import { scopeFor } from "../src/pipeline/scope.ts";
import { reportMessage } from "../src/subscriptions/message.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import "./support/drawing.ts";
import {
  buildSampleWorld,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * Whatever reads an answer's values is given the values, though the server
 * holds a long column of text as pieces of JSON (`HeldData`): each kind of
 * reader, on a table whose texts JSON writes otherwise than they are.
 */

type Row = { id: number; kind: string | null; note: string | null };

const ODD = ['a "quoted" one', "back\\slash", "two\nlines", "[1,2]", "null", "", "имя 😀"];
/** Enough rows for a column's texts and a dictionary's codes to be packed, and one long text. */
const ROWS: Row[] = Array.from({ length: 600 }, (_, index) => ({
  id: index + 1,
  kind: index % 9 === 0 ? null : `kind ${ODD[index % 5]}`,
  note: index % 13 === 0 ? null : index === 1 ? "long ".repeat(1200) : `${index} ${ODD[index % 7]}`,
}));

let world: SampleWorld;
let notes: StructuredQuery;
let questionId: string;

beforeAll(async () => {
  world = await buildSampleWorld();
  const writer = new DatabaseSync(world.samplePath);
  try {
    writer.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, kind TEXT, note TEXT)");
    const insert = writer.prepare("INSERT INTO notes VALUES (?, ?, ?)");
    for (const { id, kind, note } of ROWS) insert.run(id, kind, note);
  } finally {
    writer.close();
  }
  await queueSync(world.server.services, world.server.services.db, world.ids.source);
  await world.server.services.jobs.runDue();
  notes = {
    ...world.table("notes"),
    stages: [
      {
        fields: [col("id"), col("kind"), col("note")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  } as StructuredQuery;
  const made = await world.clients.admin.ok(questionRoutes.create, {
    body: { name: "Notes", collectionId: world.ids.shared, query: notes },
  });
  questionId = made.id;
});
afterAll(() => world?.stop());

const window = async (view: TableView, asked: ViewWindow, reading: string | null = null) => {
  const events = await runEvents(world.clients.admin, runRoutes.queryWindow, {
    body: { query: notes, view, window: asked, reading },
  });
  const result = events.find((event) => event.type === "result");
  const end = events.find((event) => event.type === "window");
  if (result?.type !== "result" || end?.type !== "window") throw new Error(JSON.stringify(events));
  return { rows: resultRows(result.result), end };
};

describe("an answer's texts", () => {
  it("reach the browser, of a question built and one in SQL", async () => {
    const sql: Query = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: world.ids.source,
      text: "SELECT id, kind, note FROM notes ORDER BY id",
      tags: [],
    };
    for (const query of [notes, sql]) {
      const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
      expect(resultRows(result)).toEqual(ROWS);
    }
  });

  it("reach a table read in windows, whose places go on from them", async () => {
    const view: TableView = { version: 1, sort: [{ column: "note", direction: "asc" }] };
    const rows = (after: string | null): ViewWindow => ({
      part: "rows",
      parent: [],
      after,
      skip: 0,
      limit: 300,
    });
    const first = await window(view, rows(null));
    const second = await window(view, rows(first.end.next), first.end.reading.token);
    const sorted = world.sample.prepare("SELECT * FROM notes ORDER BY note NULLS LAST, id").all();
    expect([...first.rows, ...second.rows]).toEqual(sorted.map((row) => ({ ...row })));
  });

  it("are in memory once, however many read one window of them", async () => {
    const { services, clock } = world.server;
    await services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 300 })
      .where(eq(dataSources.id, world.ids.source));
    const person = (await world.clients.admin.me()).user.id;
    const subject = await loadUserSubject(services.db, person, null);
    if (subject === null) throw new Error("There is no such person.");
    const read = () =>
      runHeld(
        {
          services,
          subject,
          scope: scopeFor(services, accessFor(services, subject)),
          signal: new AbortController().signal,
          now: clock.now().getTime(),
        },
        {
          kind: "ad-hoc",
          origin: "composed",
          source: { type: "query", query: notes },
          window: {
            view: { version: 1, sort: [{ column: "note", direction: "asc" }] },
            // Rows follow it, so its place is read from the column too.
            window: { part: "rows", parent: [], after: null, skip: 0, limit: 300 },
            token: null,
            columns: null,
            binding: { reader: person, target: "notes" },
          },
        },
      );
    const [first, second] = [await read(), await read()];
    try {
      expect(second.result.fromCache).toBe(true);
      expect(first.window?.next).not.toBeNull();
      expect(first.result.data[2]).toHaveProperty("parts");
      for (const [index, data] of first.result.data.entries()) {
        expect(second.result.data[index]).toBe(data);
      }
    } finally {
      first.release();
      second.release();
    }
  });

  it("reach a table's groups", async () => {
    const view: TableView = {
      version: 1,
      sort: [],
      groups: { by: [{ kind: "value", column: "note" }], aggregates: [], sort: [] },
      totals: [],
    };
    const groups: ViewWindow = { part: "groups", parent: [], after: null, skip: 0, limit: 300 };
    const { rows, end } = await window(view, groups);
    const sorted = world.sample
      .prepare("SELECT note, count(*) AS n FROM notes GROUP BY note ORDER BY note NULLS LAST")
      .all()
      .slice(0, 300);
    expect(rows.map((row) => row.note)).toEqual(sorted.map((row) => row.note));
    expect(end.groups?.rows).toEqual(sorted.map((row) => row.n));
  });

  it("reach a filter's list", async () => {
    const tables = await tablesWithFields(world.clients.admin, world.ids.source);
    const table = tables.find(({ name }) => name === "notes");
    const id = table?.fields.find(({ name }) => name === "note")?.id ?? "";
    const listed = await world.clients.admin.ok(runRoutes.fieldValues, {
      params: { id },
      query: { limit: 1000 },
    });
    const each = new Set(ROWS.flatMap(({ note }) => (note === null ? [] : [note])));
    expect(new Set(listed.values.map(({ value }) => value))).toEqual(each);
  });

  it("reach an agent's tool", async () => {
    await turnOnAgents(world.clients.admin, { results: "rows", rowsPerCall: 1000 });
    const { secret } = await makeToken(world.clients.admin, ["data:read"]);
    const agent = await connect(world.server, secret);
    const answer = structured(
      await agent.callTool({ name: "run_query", arguments: { query: notes, limit: 1000 } }),
    );
    expect(answer).toMatchObject({
      data: { rows: ROWS.map(({ id, kind, note }) => [id, kind, note]) },
    });
    await agent.close();
  });

  it("reach a report's table", async () => {
    const { services, clock } = world.server;
    const person = (await world.clients.admin.me()).user.id;
    const user = await loadUserSubject(services.db, person, null);
    if (user === null) throw new Error("There is no such person.");
    const { signal } = new AbortController();
    const pictures = new Pictures(signal);
    try {
      const read = await reportMessage(
        services,
        user,
        {
          version: 1,
          channel: "test",
          item: { kind: "question", id: questionId },
          people: [user.userId],
          groups: [],
          tabId: null,
          schedule: { frequency: "hourly", minute: 5 },
          parameters: {},
          csv: false,
        },
        "Owner",
        newId(),
        clock.now().getTime(),
        signal,
        pictures,
      );
      if (read.kind !== "read") throw new Error(read.kind);
      const table = read.report.parts.find((part) => part.kind === "table");
      if (table?.kind !== "table") throw new Error("The report has no table.");
      const shown = table.lines.slice(1);
      expect(shown.length).toBeGreaterThan(5);
      expect(shown[3]).toEqual(["4", ROWS[3]?.kind, ROWS[3]?.note]);
    } finally {
      await pictures.close();
    }
  });
});

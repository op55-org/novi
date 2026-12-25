import {
  type ClickedValue,
  call,
  col,
  errorCodeSchema,
  lit,
  type MetadataProvider,
  metadataFrom,
  NoviError,
  type ResultColumn,
  resultRows,
  runRoutes,
  type StructuredQuery,
  toRelationInfo,
  type ViewWindowAnswer,
} from "@novi/core";
import { drills } from "@novi/query";
import {
  builtinVisualizations,
  clickedValues,
  createVisualizationRegistry,
  type Drawing,
  drawVisualization,
  type RowClick,
  remoteCellClick,
  remoteGridModelOptions,
  tableSource,
  type WindowReader,
} from "@novi/viz";
import { createRemoteGridModel, type RemoteGridModel } from "herceg/grid/remote";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSampleWorld,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * Clicks on a table that reads on, followed to the rows they select. The
 * table is read as the page reads it: Herceg's remote grid over the
 * table's source, whose windows come from the server's window route. A
 * cell is clicked as the page reads a click (`remoteCellClick`, then
 * `clickedValues`), the click is given to the query library's drills, and
 * the drill is run through the server on the sample's SQLite: the rows it
 * selects must be those the row clicked stands for, worked out here from
 * the sample's file. A table grouped by its "Group rows by" is read the
 * same way: its groups, their counts, and their totals come from the
 * database, and must be the sample's.
 */

let world: SampleWorld;
let metadata: MetadataProvider;

beforeAll(async () => {
  // Runs keep every row a drill selects, so the rows are compared whole.
  world = await buildSampleWorld({ runLimits: { defaultRows: 50_000, maxRows: 50_000 } });
  const tables = await tablesWithFields(world.clients.admin, world.ids.source);
  metadata = metadataFrom(tables.map(toRelationInfo));
}, 120_000);
afterAll(() => world?.stop());

type Row = Record<string, string | number | null>;

/** The sample's rows for an SQL text. */
const sample = (text: string, ...values: (string | number | null)[]): Row[] =>
  world.sample.prepare(text).all(...values) as Row[];

/** The server's window route for a composed query, as the page's reader. */
function reader(query: StructuredQuery): WindowReader {
  return async (ask) => {
    const events = await runEvents(world.clients.admin, runRoutes.queryWindow, {
      body: {
        query,
        view: ask.view,
        window: ask.window,
        reading: ask.reading,
        ...(ask.fresh ? { fresh: true } : {}),
      },
    });
    const error = events.find((event) => event.type === "error");
    if (error?.type === "error")
      throw new NoviError(errorCodeSchema.parse(error.error.code), error.error.message);
    const result = events.find((event) => event.type === "result");
    const end = events.find((event) => event.type === "window");
    if (result?.type !== "result" || end?.type !== "window") {
      throw new Error(`A window without its answer: ${JSON.stringify(events)}`);
    }
    const { type: _type, ...rest } = end;
    return { ...rest, result: result.result } satisfies ViewWindowAnswer;
  };
}

/** Waits for the grid to come to `done`, as the server answers. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 2_000 && !done(); turn++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(done()).toBe(true);
}

/** A table that reads on over a question's answer, sorted by `sort`, in view. */
async function tableOf(
  query: StructuredQuery,
  sort: { field: string; order: "ascending" | "descending" }[],
): Promise<{ model: RemoteGridModel; columns: ResultColumn[] }> {
  const { columns } = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
  const source = tableSource({ columns, read: reader(query) });
  const model = createRemoteGridModel({
    source,
    columns: columns.map((column) => ({ field: column.name })),
    query: { sort },
    blockSize: 64,
    settleDelay: 0,
  });
  model.setViewport(1200, 600);
  return { model, columns };
}

/** Brings row `rowIndex` into view, as the keyboard moving down does, and waits for it to be read. */
async function reach(model: RemoteGridModel, rowIndex: number): Promise<void> {
  const column = model.columnLayout[0]?.id ?? "";
  for (let turn = 0; turn < 100; turn++) {
    const at = Math.min(rowIndex, model.rowCount - 1);
    model.focusCell(at, column);
    await until(() => model.row(at).kind !== "placeholder");
    if (at === rowIndex) return;
  }
  throw new Error(`Row ${rowIndex} was not reached.`);
}

/** What a click names, as the page reads it against the answer's columns. */
function named(click: RowClick | undefined, columns: ResultColumn[]): ClickedValue[] {
  if (click === undefined) throw new Error("The cell takes no click.");
  return clickedValues(click, {
    result: { columns, data: [], rowCount: 0, timeZone: "UTC" },
    drawing: { kind: "grid" } as Drawing,
  });
}

/** The ids of the orders a drill selects, run through the server. */
async function selected(query: StructuredQuery): Promise<number[]> {
  const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
  expect(result.truncated).toBe(false);
  return resultRows(result)
    .map((row) => Number(row.id))
    .sort((a, b) => a - b);
}

/** The rows a click selects: those of the drill that shows them, or of its first filter. */
async function follow(query: StructuredQuery, values: ClickedValue[]): Promise<number[]> {
  const offered = drills(query, values, metadata, { timeZone: "UTC" });
  const these =
    offered.find((drill) => drill.kind === "underlying") ??
    offered.find((drill) => drill.kind === "filter");
  if (these?.query === undefined) throw new Error(`No drill shows rows: ${JSON.stringify(values)}`);
  return selected(these.query);
}

const ids = (rows: Row[]) => rows.map((row) => Number(row.id)).sort((a, b) => a - b);

describe("a click on a table that reads on, followed to the rows it selects", () => {
  it("a cell of a row read far on: the orders holding its value, as the sample stores it", async () => {
    const query = world.table("orders");
    const { model, columns } = await tableOf(query, [{ field: "total", order: "descending" }]);
    // Rows the first windows did not hold: read on, past the first blocks.
    const rowIndex = 700;
    await reach(model, rowIndex);
    expect(model.row(rowIndex).kind).toBe("row");
    const id = Number(model.rowValues(rowIndex)("id"));
    const [stored] = sample("SELECT * FROM orders WHERE id = ?", id);
    if (stored === undefined) throw new Error(`No order ${id}.`);
    // The row's place in the order the table reads: the 701st by total, then by key.
    const order = sample(
      "SELECT id FROM orders ORDER BY total DESC, id LIMIT 1 OFFSET ?",
      rowIndex,
    );
    expect(order[0]?.id).toBe(id);
    const wrong: string[] = [];
    for (const name of ["id", "status", "total", "created_at", "discount", "customer_id"]) {
      const values = named(remoteCellClick(model, { rowIndex, column: name }, columns), columns);
      const got = await follow(query, values);
      const want = ids(sample(`SELECT id FROM orders WHERE ${name} IS ?`, stored[name] ?? null));
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        wrong.push(`${name} (${JSON.stringify(values)}): ${got.length} rows, want ${want.length}`);
      }
      expect(got).toContain(id);
    }
    expect(wrong).toEqual([]);
    model.dispose();
  });

  it("a cell of a summary read on: the orders of its row's groupings", async () => {
    const query: StructuredQuery = {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [
            { name: "status", expr: col("status") },
            {
              name: "month",
              expr: call("time-bucket", [col("created_at")], { unit: "month" }),
            },
          ],
          aggregations: [{ name: "revenue", expr: call("sum", [col("total")]) }],
        },
      ],
    };
    const { model, columns } = await tableOf(query, [{ field: "revenue", order: "ascending" }]);
    const rowIndex = 70;
    await reach(model, rowIndex);
    const values = named(remoteCellClick(model, { rowIndex, column: "revenue" }, columns), columns);
    const status = values.find((value) => value.column === "status");
    const month = values.find((value) => value.column === "month");
    if (status === undefined || !("value" in status) || month === undefined || !("from" in month))
      throw new Error(`Not a row's groupings: ${JSON.stringify(values)}`);
    const want = ids(
      sample(
        "SELECT id FROM orders WHERE status = ? AND strftime('%Y-%m', created_at) = ?",
        String(status.value),
        new Date(Number(month.from)).toISOString().slice(0, 7),
      ),
    );
    expect(want.length).toBeGreaterThan(0);
    expect(await follow(query, values)).toEqual(want);
    model.dispose();
  });

  it("a group's row: the orders of its value, as many as the group says it holds", async () => {
    const query = world.table("orders");
    const { model, columns } = await tableOf(query, [{ field: "id", order: "ascending" }]);
    model.setQuery({
      sort: [{ field: "id", order: "ascending" }],
      group: { by: ["status"], aggregate: [{ op: "count", as: "rows" }] },
    });
    await until(() => model.rowCount > 1 && model.row(1).kind === "group");
    const group = model.row(1);
    if (group.kind !== "group") throw new Error("Not a group.");
    const values = named(
      remoteCellClick(model, { rowIndex: 1, column: "status" }, columns),
      columns,
    );
    expect(values).toEqual([{ column: "status", value: group.key[0] }]);
    const got = await follow(query, values);
    expect(got).toEqual(
      ids(sample("SELECT id FROM orders WHERE status = ?", String(group.key[0]))),
    );
    expect(got).toHaveLength(group.rows);
    model.dispose();
  });
});

describe("a total of a grouped table or a pivot that reads on, followed to the rows it counts", () => {
  /** What the paid orders of each status and month came to, by a condition of the number's own. */
  const large = call(">", [col("total"), lit(100)]);
  const summary = (limit?: number): StructuredQuery => ({
    ...world.table("orders"),
    stages: [
      {
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
        ],
        aggregations: [{ name: "large", expr: call("sum-if", [col("total"), large]) }],
        ...(limit === undefined ? {} : { limit }),
      },
    ],
  });

  it("opens the orders the number counts, and none where a limit left some of its groups out", async () => {
    const query = summary();
    const { model, columns } = await tableOf(query, [{ field: "large", order: "ascending" }]);
    model.setQuery({
      sort: [{ field: "large", order: "ascending" }],
      group: { by: ["status"], aggregate: [{ op: "sum", field: "large", as: "large" }] },
    });
    await until(() => model.rowCount > 1 && model.row(1).kind === "group");
    const group = model.row(1);
    if (group.kind !== "group") throw new Error("Not a group.");
    const status = String(group.key[0]);
    const click = (column: string) =>
      named(remoteCellClick(model, { rowIndex: 1, column }, columns), columns);
    const orders = (more: string) =>
      ids(sample(`SELECT id FROM orders WHERE status = ? ${more}`, status));
    expect(orders("AND total > 100").length).toBeLessThan(orders("").length);
    expect(await follow(query, click("large"))).toEqual(orders("AND total > 100"));
    // On its name, the group is clicked: all of its orders.
    expect(await follow(query, click("status"))).toEqual(orders(""));
    const shows = (values: ClickedValue[]) =>
      drills(summary(3), values, metadata, { timeZone: "UTC" }).map((drill) => drill.kind);
    expect(shows(click("large"))).not.toContain("underlying");
    expect(shows(click("status"))).toContain("underlying");
    model.dispose();
  });

  it("opens a total's orders under a limit where its groups name one group in full", async () => {
    const status = { name: "status", expr: col("status") };
    const query: StructuredQuery = {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [status],
          aggregations: [{ name: "large", expr: call("sum-if", [col("total"), large]) }],
          orderBy: [{ by: { type: "output", name: "large" }, direction: "desc" }],
          limit: 2,
        },
      ],
    };
    const { model, columns } = await tableOf(query, [{ field: "large", order: "descending" }]);
    model.setQuery({
      sort: [{ field: "large", order: "descending" }],
      group: { by: ["status"], aggregate: [{ op: "sum", field: "large", as: "large" }] },
    });
    await until(() => model.rowCount === 2 && model.row(1).kind === "group");
    for (const rowIndex of [0, 1]) {
      const group = model.row(rowIndex);
      if (group.kind !== "group") throw new Error("Not a group.");
      const values = named(remoteCellClick(model, { rowIndex, column: "large" }, columns), columns);
      expect(drills(query, values, metadata).map((drill) => drill.kind)).toContain("underlying");
      const want = ids(
        sample("SELECT id FROM orders WHERE status = ? AND total > 100", String(group.key[0])),
      );
      expect(want.length).toBeGreaterThan(0);
      expect(await follow(query, values)).toEqual(want);
    }
    model.dispose();
  });
});

describe("a table grouped by its setting, read through the window route", () => {
  it("says each group's value, how many orders it holds, and their total, as the sample has them", async () => {
    const query = world.table("orders");
    const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
    const registry = createVisualizationRegistry(builtinVisualizations());
    const { drawing } = await drawVisualization(
      registry,
      result,
      { type: "table", settings: { totals: true, groupBy: ["status"] } },
      {
        timeZone: "UTC",
        locale: "en-US",
        width: 1200,
        height: 600,
        mode: "interactive",
        theme: "light",
      },
    );
    if (drawing.kind !== "grid") throw new Error(`Drew a ${drawing.kind}, not a table.`);
    expect(drawing.totals).toMatchObject({ total: "sum" });
    const source = tableSource({ columns: result.columns, read: reader(query) });
    const model = createRemoteGridModel({
      ...remoteGridModelOptions(drawing, source, { blockSize: 64 }),
      settleDelay: 0,
    });
    model.setViewport(1200, 600);
    const want = sample(
      "SELECT status, COUNT(*) AS n, SUM(total) AS total FROM orders GROUP BY status",
    );
    await until(
      () =>
        model.rowCount === want.length &&
        [...Array(model.rowCount).keys()].every((index) => model.row(index).kind === "group"),
    );
    const total = model.columnLayout.findIndex((column) => column.field === "total");
    const got = [...Array(model.rowCount).keys()].map((index) => {
      const row = model.row(index);
      if (row.kind !== "group") throw new Error("Not a group.");
      return { status: row.key[0], n: row.rows, total: model.textAt(index, total) };
    });
    const written = (value: unknown) =>
      Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
    expect(got.sort((a, b) => String(a.status).localeCompare(String(b.status)))).toEqual(
      want
        .map((row) => ({ status: row.status, n: row.n, total: written(row.total) }))
        .sort((a, b) => String(a.status).localeCompare(String(b.status))),
    );
    // Opened, a group's rows are its own: as many as it says, read on past the first block.
    const [first] = got;
    if (first === undefined) throw new Error("No groups.");
    const at = [...Array(model.rowCount).keys()].find((index) => {
      const row = model.row(index);
      return row.kind === "group" && row.key[0] === first.status;
    });
    const header = at === undefined ? undefined : model.row(at);
    if (at === undefined || header?.kind !== "group") throw new Error("No group.");
    model.setExpanded(header.key, true);
    const statuses = new Set<unknown>();
    for (const index of [at + 1, at + Math.floor(first.n / 2), at + first.n]) {
      await reach(model, index);
      statuses.add(model.rowValues(index)("status"));
    }
    expect([...statuses]).toEqual([first.status]);
    model.dispose();
  });
});

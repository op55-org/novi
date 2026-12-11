import type { ParamKind, SqlParam } from "../src/index.ts";
import type { Engine } from "./engines.ts";

/**
 * The shape of a statement's plan, read from each engine's own plan: what
 * the cost test holds, since unlike a time it is the same on every run.
 *
 * - `scans`: the tables read, each read once.
 * - `states`: the aggregate states kept for each group.
 * - `perRow`: the checks for values ordinary tables do not hold (an
 *   infinity, a double past the range) found where the engine computes for
 *   each row: below the aggregate, or inside an aggregate's argument. They
 *   belong after aggregation, once for each group.
 * - `narrowed`: the columns whose ranges choose what the engine reads, by
 *   name: PostgreSQL's and SQLite's index conditions, MariaDB's and
 *   MySQL's range reads of an index, the filters DuckDB's scan skips row
 *   groups by, and ClickHouse's indexes where they skip granules.
 *
 * MariaDB's and MySQL's plans name the tables read and nothing of where an
 * expression is computed, so `states` and `perRow` are undefined there.
 * InfluxDB's is not read: the test engine types a statement's columns by
 * `DESCRIBE`, which DataFusion refuses around an `EXPLAIN` ("Explain must
 * be root of the plan"), and InfluxDB reads a table as a union of batches
 * in memory and files, as much of each as it has written.
 */
export interface PlanShape {
  scans: number;
  states?: number | undefined;
  perRow?: string[] | undefined;
  narrowed?: string[] | undefined;
}

interface Request {
  text: string;
  params: readonly SqlParam[];
  kinds?: readonly ParamKind[];
}

/** The shape of `request`'s plan on `engine`; undefined where it is not read. */
export async function planShape(engine: Engine, request: Request): Promise<PlanShape | undefined> {
  const explain = (prefix: string) =>
    engine.raw(`${prefix} ${request.text}`, request.params, request.kinds);
  switch (engine.id) {
    case "duckdb":
      return duckdbShape(await explain("EXPLAIN (FORMAT JSON)"));
    case "postgres":
    case "redshift":
      return postgresShape(await explain("EXPLAIN (VERBOSE, FORMAT JSON)"));
    case "clickhouse":
      return clickhouseShape(
        await explain("EXPLAIN actions = 1"),
        await explain("EXPLAIN indexes = 1"),
      );
    case "sqlite":
      return sqliteShape(await explain("EXPLAIN"), await explain("EXPLAIN QUERY PLAN"));
    case "mariadb":
    case "mysql":
      return mysqlShape(await explain("EXPLAIN FORMAT=JSON"));
    case "influxdb":
      return undefined;
  }
}

/** The outermost calls in `text` named by `names`, each with its arguments: `sum(x + 1)`. */
function callsIn(text: string, names: RegExp): string[] {
  const calls: string[] = [];
  const start = new RegExp(`\\b(?:${names.source})\\s*\\(`, "gi");
  for (let match = start.exec(text); match !== null; match = start.exec(text)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    calls.push(text.slice(match.index, end + 1));
    start.lastIndex = end + 1;
  }
  return calls;
}

const AGGREGATE_NAMES =
  /sum|count|avg|min|max|var_samp|stddev_samp|sumOrNull|countOrNull|avgOrNull|minOrNull|maxOrNull|varSampStable|stddevSampStable|count_star|sum_no_overflow/;

/** The columns compared in `text`, by name: `facts.at >= $1` names `at`. */
const compared = (text: string): string[] =>
  [...text.matchAll(/(\w+)"?\s*(?:>=|<=|<>|!=|=|<|>)/g)].map((match) => match[1] as string);

/** The text of `value` as a list of strings, wherever it holds strings. */
const texts = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(texts)
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(texts)
        : [];

/** DuckDB's plan: a tree of operators, the aggregate's input below it. */
function duckdbShape(rows: unknown[][]): PlanShape {
  interface Node {
    name: string;
    children?: Node[];
    extra_info?: Record<string, unknown>;
  }
  const guard = /isfinite|isinf|isnan/i;
  const shape = { scans: 0, states: 0, perRow: [] as string[], narrowed: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    const name = node.name.trim();
    const info = node.extra_info ?? {};
    if (/SCAN/.test(name)) {
      shape.scans++;
      // A scan's filters are checked against each row group's least and greatest values first.
      shape.narrowed.push(...texts(info.Filters).flatMap(compared));
    }
    const aggregate = /AGGREGATE|GROUP_BY/.test(name);
    if (aggregate) shape.states += texts(info.Aggregates).length;
    // An aggregate's own list reads each row: `sum(#0)` names a column of the input.
    if (below || aggregate) shape.perRow.push(...texts(info).filter((text) => guard.test(text)));
    for (const child of node.children ?? []) walk(child, below || aggregate);
  };
  for (const row of rows) {
    for (const node of JSON.parse(String(row[1])) as Node[]) walk(node, false);
  }
  return shape;
}

/** PostgreSQL's plan (and PGlite's): nodes with their outputs, the aggregate's input below it. */
function postgresShape(rows: unknown[][]): PlanShape {
  interface Node {
    "Node Type": string;
    "Relation Name"?: string;
    Output?: string[];
    Plans?: Node[];
    [key: string]: unknown;
  }
  const guard = /'-?Infinity'::double precision/;
  const shape = { scans: 0, states: 0, perRow: [] as string[], narrowed: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    if (node["Relation Name"] !== undefined) shape.scans++;
    shape.narrowed.push(...texts(node["Index Cond"]).flatMap(compared));
    const aggregate = node["Node Type"] === "Aggregate";
    const children = node.Plans;
    // An index's conditions choose the rows it reads: no check made of each row.
    const own = Object.entries(node)
      .filter(([key]) => key !== "Plans" && key !== "Index Cond" && key !== "Recheck Cond")
      .map(([, value]) => value);
    if (below) shape.perRow.push(...texts(own).filter((text) => guard.test(text)));
    if (aggregate) {
      const calls = new Set(texts(node.Output).flatMap((text) => callsIn(text, AGGREGATE_NAMES)));
      // A parallel plan keeps each state in each worker (`Partial`) and
      // combines them once (`Finalize`): the states are the final step's.
      if (node["Partial Mode"] !== "Partial") shape.states += calls.size;
      shape.perRow.push(...[...calls].filter((call) => guard.test(call)));
    }
    for (const child of children ?? []) walk(child, below || aggregate);
  };
  const plan = rows[0]?.[0];
  const documents = (typeof plan === "string" ? JSON.parse(plan) : plan) as { Plan: Node }[];
  for (const document of documents) walk(document.Plan, false);
  return shape;
}

/**
 * ClickHouse's plan: steps printed from the last, each step's input after
 * it; and its indexes, each with the condition it reads (`(at in [1, 2])`)
 * and the granules it keeps of those it had (`Granules: 1/122`).
 */
function clickhouseShape(rows: unknown[][], indexes: unknown[][]): PlanShape {
  const lines = rows.map((row) => String(row[0]));
  const guard = /ifNotFinite|isFinite|isInfinite|isNaN/;
  // `LazilyReadFromMergeTree` reads the other columns of the rows a limit kept: no table read again.
  const scans = lines.filter((line) => /\bReadFrom(MergeTree|Storage|Memory)/.test(line)).length;
  const narrowed: string[] = [];
  let read: string[] = [];
  for (const line of indexes.map((row) => String(row[0]))) {
    const condition = /Condition: (.*)$/.exec(line);
    if (condition !== null) {
      read = [...(condition[1] as string).matchAll(/\((\w+) in [[(]/g)].map((m) => m[1] as string);
    }
    const granules = /Granules: (\d+)\/(\d+)/.exec(line);
    if (granules !== null && Number(granules[1]) < Number(granules[2])) narrowed.push(...read);
  }
  const at = lines.findIndex((line) => /\bAggregating\b/.test(line));
  if (at < 0) return { scans, states: 0, perRow: [], narrowed };
  const below = lines.slice(at + 1);
  const listed = below.find((line) => /Aggregates:/.test(line)) ?? "";
  const states = callsIn(listed, AGGREGATE_NAMES).length;
  const perRow = below.filter((line) => guard.test(line)).map((line) => line.trim());
  return { scans, states, perRow, narrowed };
}

/**
 * SQLite's bytecode: the rows are read in the loop from its first `Rewind`
 * (or `SorterSort`, for groups) to the last `AggStep`; what follows it runs
 * once for each group. A check is `NULLIF` of a value and an infinity, or a
 * comparison with one.
 */
function sqliteShape(program: unknown[][], plan: unknown[][]): PlanShape {
  const ops = program.map((row) => ({
    address: Number(row[0]),
    opcode: String(row[1]),
    p1: Number(row[2]),
    p2: Number(row[3]),
    p3: Number(row[4]),
    p4: row[5] === null ? "" : String(row[5]),
  }));
  const infinities = new Set(
    ops.filter((op) => op.opcode === "Real" && /^-?inf$/i.test(op.p4)).map((op) => op.p2),
  );
  const isCheck = (op: (typeof ops)[number]) =>
    (op.opcode === "Function" && /^nullif\(/i.test(op.p4) && infinities.has(op.p2 + 1)) ||
    (/^(Eq|Ne|Lt|Le|Gt|Ge)$/.test(op.opcode) && (infinities.has(op.p1) || infinities.has(op.p3)));
  const steps = ops.filter((op) => op.opcode === "AggStep");
  const first = ops.find((op) => op.opcode === "Rewind" || op.opcode === "SorterSort");
  const last = steps.at(-1)?.address ?? -1;
  const perRow = ops
    .filter((op) => first !== undefined && op.address > first.address && op.address < last)
    .filter(isCheck)
    .map((op) => `${op.opcode} ${op.p4}`.trim());
  const states = new Set(steps.map((op) => op.p3)).size;
  // A subquery's rows read again (`SCAN b3` of `CO-ROUTINE b3`) are no table's.
  const subqueries = new Set(
    plan.map((row) => /^(?:CO-ROUTINE|MATERIALIZE) (\S+)/.exec(String(row[3]))?.[1]),
  );
  const scans = plan.filter((row) => {
    const read = /^(?:SCAN|SEARCH) (\S+)/.exec(String(row[3]));
    return read !== null && !subqueries.has(read[1]);
  }).length;
  // `SEARCH facts USING INDEX facts_at (at>? AND at<?)`: what the index is read by.
  const narrowed = plan
    .map((row) => /^SEARCH .* INDEX \w+ \((.*)\)$/.exec(String(row[3]))?.[1] ?? "")
    .flatMap(compared);
  return { scans, states, perRow, narrowed };
}

/** MariaDB's and MySQL's plan: the tables read, the parts of an index read by a range, and nothing of expressions. */
function mysqlShape(rows: unknown[][]): PlanShape {
  let scans = 0;
  const narrowed: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const table = value as {
        table_name?: unknown;
        access_type?: unknown;
        used_key_parts?: unknown;
      };
      if (typeof table.table_name === "string" && !table.table_name.startsWith("<")) scans++;
      if (table.access_type === "range") narrowed.push(...texts(table.used_key_parts));
      Object.values(value).forEach(walk);
    }
  };
  walk(JSON.parse(String(rows[0]?.[0])));
  return { scans, narrowed };
}

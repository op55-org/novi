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
      return clickhouseShape(await explain("EXPLAIN actions = 1"));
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
  const shape = { scans: 0, states: 0, perRow: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    const name = node.name.trim();
    const info = node.extra_info ?? {};
    if (/SCAN/.test(name)) shape.scans++;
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
  const shape = { scans: 0, states: 0, perRow: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    if (node["Relation Name"] !== undefined) shape.scans++;
    const aggregate = node["Node Type"] === "Aggregate";
    const { Plans: children, ...own } = node;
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

/** ClickHouse's plan: steps printed from the last, each step's input after it. */
function clickhouseShape(rows: unknown[][]): PlanShape {
  const lines = rows.map((row) => String(row[0]));
  const guard = /ifNotFinite|isFinite|isInfinite|isNaN/;
  const scans = lines.filter((line) => /ReadFrom(MergeTree|Storage|Memory)/.test(line)).length;
  const at = lines.findIndex((line) => /\bAggregating\b/.test(line));
  if (at < 0) return { scans, states: 0, perRow: [] };
  const below = lines.slice(at + 1);
  const listed = below.find((line) => /Aggregates:/.test(line)) ?? "";
  const states = callsIn(listed, AGGREGATE_NAMES).length;
  const perRow = below.filter((line) => guard.test(line)).map((line) => line.trim());
  return { scans, states, perRow };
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
  const scans = plan.filter((row) => /^(SCAN|SEARCH) /.test(String(row[3]))).length;
  return { scans, states, perRow };
}

/** MariaDB's and MySQL's plan: the tables read, and nothing of expressions. */
function mysqlShape(rows: unknown[][]): PlanShape {
  let scans = 0;
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const name = (value as { table_name?: unknown }).table_name;
      if (typeof name === "string" && !name.startsWith("<")) scans++;
      Object.values(value).forEach(walk);
    }
  };
  walk(JSON.parse(String(rows[0]?.[0])));
  return { scans };
}

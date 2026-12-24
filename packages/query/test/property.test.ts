import type {
  ClickedValue,
  ColumnExpr,
  CustomExpr,
  Expr,
  Join,
  Json,
  MetadataProvider,
  NamedExpr,
  OrderBy,
  Parameter,
  ParameterValue,
  Source,
  Stage,
  StructuredQuery,
} from "@novi/core";
import {
  JOIN_STRATEGIES,
  metadataFrom,
  PARAMETER_OPERATORS,
  PARAMETER_TYPES,
  querySchema,
  TIME_PARTS,
  TIME_UNITS,
} from "@novi/core";
import { expect, describe as group, it } from "vitest";
import {
  addAggregation,
  addBreakout,
  addCustomColumn,
  addField,
  addFilter,
  addJoin,
  addOrderBy,
  addStage,
  applyParameters,
  arity,
  automaticUnit,
  builtinFunctions,
  type Clause,
  describe,
  drills,
  type EditContext,
  type EditResult,
  type FormulaTarget,
  filterTargets,
  formulaCompletions,
  formulaOf,
  hasErrors,
  joinCondition,
  joinPairs,
  joinSides,
  type PartRef,
  type ResolvedQuery,
  readFilter,
  readFormula,
  removeField,
  removePart,
  removeStage,
  replacePart,
  requiredMetadata,
  resolve,
  resolveRelativeTimes,
  resultSort,
  type ScopePoint,
  scope,
  sentence,
  setDisplayName,
  setFields,
  setLimit,
  setSource,
  sortByColumns,
  useDefaultFields,
  withUnitsTaken,
} from "../src/index.ts";
import {
  DATASOURCE,
  MISSING_QUESTION,
  metadata,
  orders,
  QUESTION,
  sampleQuestions,
} from "./fixtures.ts";

/**
 * Every exported function on queries the schema accepts, many of them
 * broken: wrong arity, unknown functions, unknown or removed columns, wrong
 * types, references to missing stages, joins, and questions, empty stages.
 * None may throw, and every edit's result must still parse.
 *
 * Each case has its own seed. A failure names it; run that case alone with
 * `NOVI_PROPERTY_SEED=<seed> pnpm --filter @novi/query test property`, or
 * more cases with `NOVI_PROPERTY_CASES=<count>`.
 */

const CASES = Number(process.env.NOVI_PROPERTY_CASES ?? 400);
const BASE_SEED = 20261205;

/** A seeded source of randomness (mulberry32), so a case can be replayed. */
class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)] as T;
  }
  times<T>(min: number, max: number, make: (index: number) => T): T[] {
    return Array.from({ length: this.int(min, max) }, (_, index) => make(index));
  }
}

const COLUMN_NAMES = [
  ...orders.columns.map((column) => column.name),
  "title",
  "category",
  "price",
  "vendor_id",
  "name",
  "email",
  "signed_up",
  "active",
  "sum_total",
  "gone",
  "Weird Name",
];
const NAMES = ["a", "b", "count", "sum_total", "status", "total", "month", "people", "x_1", "_"];
const ALIASES = ["people", "products", "orders", "q", "j"];
const VIA_PATHS = [
  ["product_id"],
  ["user_id"],
  ["product_id", "vendor_id"],
  ["total"],
  ["gone"],
  ["product_id", "gone"],
  ["user_id", "id", "id", "id"],
];
const DATES = [
  "2026-01-15",
  "2026-02-30",
  "2028-02-29",
  "275760-09-13",
  "-271821-04-20",
  "0000-01-01",
  "9999-12-31",
  "soon",
  "",
];
const DATETIMES = [
  "2026-01-15T10:00:00Z",
  "2026-01-15T10:00",
  "2026-01-15 25:00",
  "275760-09-13T00:00:00Z",
  "2026-03-08T02:30",
  "x",
];
const FUNCTION_NAMES = [
  ...builtinFunctions()
    .list()
    .map((def) => def.name),
  "frobnicate",
  "SUM",
];
const OPERATORS = builtinFunctions()
  .list()
  .filter((def) => def.operator)
  .map((def) => def.name);
const AGGREGATES = builtinFunctions()
  .list()
  .filter((def) => def.kind === "aggregate")
  .map((def) => def.name);

/** Formulas a person may be half way through typing. */
const FORMULAS = [
  "",
  "[Total] * 2",
  "sum([Total]) / count()",
  "[Gone] + ",
  '[Total] + "x"',
  "round([Total], [Quantity])",
  "timeBucket([Created at], unit:",
  "not (",
  "[",
  '"open',
  "frobnicate(1, 2",
  "1 < 2 < 3",
];

const SOURCES: Source[] = [
  { type: "table", schema: "public", table: "orders" },
  { type: "table", schema: "public", table: "orders" },
  { type: "table", schema: "public", table: "orders" },
  { type: "table", schema: "public", table: "products" },
  { type: "table", schema: "public", table: "people" },
  { type: "table", schema: "public", table: "nope" },
  { type: "table", schema: null, table: "orders" },
  { type: "question", questionId: QUESTION },
  { type: "question", questionId: MISSING_QUESTION },
];

/** What a stage being generated can refer to. */
interface Context {
  columns: string[];
  aliases: string[];
  custom: string[];
  outputs: string[];
}

function literal(r: Random): Expr {
  switch (r.int(0, 9)) {
    case 0:
      return { type: "literal", value: r.pick([0, 1, -3, 2.5, 1e300, -1e-300]) };
    case 1:
      return { type: "literal", value: r.pick(["paid", "", "x".repeat(300), "2026-01-15"]) };
    case 2:
      return { type: "literal", value: r.chance(0.5) };
    case 3:
      return { type: "literal", value: null };
    case 4:
    case 5:
      return { type: "literal", value: r.pick(DATES), as: "date" };
    case 6:
      return { type: "literal", value: r.pick(DATETIMES), as: "datetime" };
    case 7:
      return { type: "literal", value: r.pick([3, true, null]), as: r.pick(["date", "datetime"]) };
    default:
      return { type: "literal", value: r.int(1, 100) };
  }
}

function column(r: Random, ctx: Context): ColumnExpr {
  const name = r.pick([...COLUMN_NAMES, ...ctx.columns, ...ctx.outputs]);
  switch (r.int(0, 5)) {
    case 3:
      return { type: "column", name, join: r.pick([...ctx.aliases, "nojoin"]) };
    case 4:
      return { type: "column", name, via: r.pick(VIA_PATHS) };
    default:
      return { type: "column", name };
  }
}

const customRef = (r: Random, ctx: Context): CustomExpr => ({
  type: "custom",
  name: r.pick([...ctx.custom, ...NAMES]),
});

function options(r: Random): Record<string, Json> {
  switch (r.int(0, 9)) {
    case 0:
      return { unit: r.pick([...TIME_UNITS, "auto", "auto", "fortnight"]) };
    case 1:
      return { part: r.pick([...TIME_PARTS, "nope"]) };
    case 2:
      return {
        direction: r.pick(["last", "next", "current", "sideways"]),
        amount: r.pick([1, 7, 0, -3, 10_001, 1.5]),
        unit: r.pick([...TIME_UNITS, "fortnight"]),
        includeCurrent: r.chance(0.5),
      };
    case 3:
      return { width: r.pick([10, 0, -1, 0.5]) };
    case 4:
      return { count: r.pick([10, 0, 2000]) };
    case 5:
      return { p: r.pick([0.5, 2]) };
    case 6:
      return { caseSensitive: r.chance(0.5) };
    case 7:
      return {};
    default:
      return { garbage: [1, { a: null }] };
  }
}

function call(r: Random, ctx: Context, depth: number, fn = r.pick(FUNCTION_NAMES)): Expr {
  const def = builtinFunctions().get(fn);
  let count = r.int(0, 4);
  if (def && r.chance(0.6)) {
    const { min, max } = arity(def);
    count = Math.min(min + r.int(0, 1), Number.isFinite(max) ? max : min + 3);
  }
  const args = Array.from({ length: count }, () => expr(r, ctx, depth));
  const made: Expr = { type: "call", fn, args };
  if (r.chance(0.5)) made.options = options(r);
  return made;
}

function expr(r: Random, ctx: Context, depth: number): Expr {
  const kinds =
    depth <= 0
      ? ["column", "column", "literal", "custom"]
      : ["column", "literal", "custom", "call", "call", "call", "attribute"];
  switch (r.pick(kinds)) {
    case "column":
      return column(r, ctx);
    case "custom":
      return customRef(r, ctx);
    case "attribute":
      return { type: "attribute", name: r.pick(["region", "tenant"]) };
    case "call":
      return call(r, ctx, depth - 1);
    default:
      return literal(r);
  }
}

/** A filter as the builder makes it most of the time, anything else otherwise. */
function filter(r: Random, ctx: Context): Expr {
  if (r.chance(0.5)) {
    const fn = r.pick(OPERATORS);
    const values = r.times(0, 3, () => literal(r));
    const made: Expr = { type: "call", fn, args: [column(r, ctx), ...values] };
    if (r.chance(0.3)) made.options = options(r);
    return made;
  }
  return expr(r, ctx, 2);
}

function named(r: Random, make: () => Expr): NamedExpr {
  const part: NamedExpr = { name: r.pick(NAMES), expr: make() };
  if (r.chance(0.2)) part.displayName = r.pick(["", "Revenue", "x".repeat(255)]);
  return part;
}

function stage(r: Random, ctx: Context): Stage {
  const made: Stage = {};
  ctx.aliases = [];
  ctx.custom = [];
  if (r.chance(0.3)) {
    made.joins = r.times(1, 2, () => {
      const alias = r.pick(ALIASES);
      ctx.aliases.push(alias);
      const join: Join = {
        alias,
        source: r.pick(SOURCES),
        strategy: r.pick(JOIN_STRATEGIES),
        on: r.chance(0.6)
          ? { type: "call", fn: "=", args: [column(r, ctx), column(r, ctx)] }
          : expr(r, ctx, 2),
      };
      return join;
    });
  }
  if (r.chance(0.3)) {
    made.custom = r.times(1, 3, () => {
      const part = named(r, () => expr(r, ctx, 2));
      ctx.custom.push(part.name);
      return part;
    });
  }
  if (r.chance(0.5)) made.filters = r.times(1, 3, () => filter(r, ctx));
  if (r.chance(0.4)) {
    made.breakouts = r.times(1, 2, () =>
      named(r, () =>
        r.chance(0.5)
          ? column(r, ctx)
          : call(r, ctx, 1, r.pick(["time-bucket", "bin", "time-part"])),
      ),
    );
  }
  if (r.chance(0.5)) {
    made.aggregations = r.times(1, 2, () =>
      named(r, () => (r.chance(0.7) ? call(r, ctx, 1, r.pick(AGGREGATES)) : expr(r, ctx, 2))),
    );
  }
  if (r.chance(0.2))
    made.fields = r.times(1, 3, () => (r.chance(0.8) ? column(r, ctx) : customRef(r, ctx)));
  if (r.chance(0.3)) {
    made.orderBy = r.times(1, 2, () => {
      const order: OrderBy = {
        by: r.chance(0.5) ? { type: "output", name: r.pick(NAMES) } : expr(r, ctx, 1),
        direction: r.pick(["asc", "desc"] as const),
      };
      return order;
    });
  }
  if (r.chance(0.2)) made.limit = r.pick([1, 10, 1_000_000]);
  ctx.outputs = [
    ...(made.breakouts ?? []).map((part) => part.name),
    ...(made.aggregations ?? []).map((part) => part.name),
    ...ctx.custom,
  ];
  return made;
}

function query(r: Random): StructuredQuery {
  const ctx: Context = { columns: [], aliases: [], custom: [], outputs: [] };
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: r.pick(SOURCES),
    stages: r.times(1, 3, () => stage(r, ctx)),
  };
}

/**
 * A sample question as people build it, unchanged half the time, otherwise
 * broken in one place: a part replaced by a generated one, a call missing an
 * argument, a source that is gone, or an empty stage added.
 */
function sample(r: Random): StructuredQuery {
  const base = r.pick(sampleQuestions).query;
  if (r.chance(0.5)) return base;
  const ctx: Context = {
    columns: [],
    aliases: ["people"],
    custom: ["with_tax"],
    outputs: ["count"],
  };
  const s = r.int(0, base.stages.length - 1);
  const stage = base.stages[s] ?? {};
  const stages = base.stages.slice();
  switch (r.int(0, 3)) {
    case 0:
      return { ...base, source: r.pick(SOURCES) };
    case 1:
      return { ...base, stages: [...base.stages, {}] };
    case 2: {
      const filters = (stage.filters ?? []).map((f) =>
        f.type === "call" ? { ...f, args: f.args.slice(0, r.int(0, f.args.length - 1)) } : f,
      );
      stages[s] = { ...stage, filters: filters.length > 0 ? filters : [filter(r, ctx)] };
      return { ...base, stages };
    }
    default: {
      const parts = stage.aggregations ?? stage.breakouts;
      if (parts && parts.length > 0) {
        const replaced = parts.map((part, i) =>
          i === 0 ? { ...part, expr: expr(r, ctx, 2) } : part,
        );
        stages[s] = stage.aggregations
          ? { ...stage, aggregations: replaced }
          : { ...stage, breakouts: replaced };
      } else {
        stages[s] = { ...stage, filters: [...(stage.filters ?? []), expr(r, ctx, 2)] };
      }
      return { ...base, stages };
    }
  }
}

function parameterValue(r: Random): ParameterValue {
  switch (r.int(0, 7)) {
    case 0:
      return r.pick([...DATES, ...DATETIMES]);
    case 1:
      return r.pick([0, 5, -1.5]);
    case 2:
      return r.chance(0.5);
    case 3:
      return null;
    case 4:
      return r.times(0, 3, () => r.pick<string | number>(["a", 1, "2026-01-15", ""]));
    case 5:
      return {
        type: "relative",
        direction: r.pick(["last", "next", "current"] as const),
        amount: r.pick([1, 7, 10_000]),
        unit: r.pick(TIME_UNITS),
        includeCurrent: r.chance(0.5),
      };
    case 6:
      return {
        type: "absolute",
        from: r.chance(0.3) ? null : r.pick([...DATES, ...DATETIMES]),
        to: r.chance(0.3) ? null : r.pick([...DATES, ...DATETIMES]),
      };
    default:
      return "paid";
  }
}

function clicked(r: Random, columns: readonly string[]): ClickedValue {
  const name = r.pick([...columns, "nope"]);
  if (r.chance(0.7)) {
    return { column: name, value: r.pick([0, 1e20, -8.64e15, "paid", "2026-01-15", true, null]) };
  }
  return {
    column: name,
    from: r.pick([0, 50, 1e20, "2026-01-01"]),
    to: r.pick([100, 8.64e15, "2026-02-01"]),
  };
}

const METADATA: { name: string; metadata: MetadataProvider }[] = [
  { name: "full", metadata },
  { name: "full", metadata },
  { name: "full", metadata },
  { name: "orders only", metadata: metadataFrom([orders]) },
  { name: "empty", metadata: metadataFrom([]) },
];

const CLAUSES: Clause[] = [
  "joins",
  "custom",
  "filters",
  "breakouts",
  "aggregations",
  "fields",
  "orderBy",
];

/** A value for a clause: usually the kind it holds, sometimes another kind. */
function partValue(r: Random, clause: Clause): Expr | NamedExpr | Join | OrderBy {
  const ctx: Context = { columns: [], aliases: ["people"], custom: ["a"], outputs: ["count"] };
  const kind = r.chance(0.8) ? clause : r.pick(CLAUSES);
  switch (kind) {
    case "joins":
      return { alias: "j", source: r.pick(SOURCES), strategy: "left", on: filter(r, ctx) };
    case "custom":
    case "breakouts":
    case "aggregations":
      return named(r, () => expr(r, ctx, 2));
    case "fields":
      return column(r, ctx);
    case "orderBy":
      return { by: expr(r, ctx, 1), direction: "desc" };
    default:
      return filter(r, ctx);
  }
}

/** `value` and everything in it frozen, so a function that changes its input throws. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

/** Calls `run`, naming the case and the function if it throws. */
function attempt<T>(seed: number, what: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new Error(`Seed ${seed}: ${what} threw: ${(error as Error).stack ?? String(error)}`);
  }
}

/** Whether a case's query resolved without errors, so both kinds are known to be generated. */
function checkCase(seed: number): boolean {
  const r = new Random(seed);
  // Frozen: functions are pure, and one that changed the query would throw here.
  const q = deepFreeze(structuredClone(r.chance(0.4) ? sample(r) : query(r)));
  const parsed = querySchema.safeParse(q);
  if (!parsed.success) {
    throw new Error(
      `Seed ${seed}: the generator made a query the schema refuses: ${parsed.error.message}`,
    );
  }
  const { metadata: md, name } = r.pick(METADATA);
  const label = (what: string) => `${what} (${name} metadata)`;
  const context: EditContext = { metadata: md };

  const resolved = attempt(seed, label("resolve"), () => resolve(q, md));
  const columns = attempt(seed, label("describe"), () => describe(q, md)).map((c) => c.name);
  attempt(seed, label("sentence"), () => sentence(q, md));
  // With the units its automatic groupings take written in, a question is the same question.
  const taken = attempt(seed, label("withUnitsTaken"), () => withUnitsTaken(resolved));
  const written = resolve(taken, md);
  // Where its unit is a guess (a table or a question gone), its columns say none.
  const certain = resolved.stages.every((each) =>
    each.breakouts.every(({ expr }) => expr.kind !== "call" || expr.automatic?.certain !== false),
  );
  const shape = (of: ResolvedQuery) => ({
    problems: of.diagnostics.map(({ path, code }) => [path, code]),
    columns: of.stages.map((each) =>
      each.outputs.map(({ name, column }) => [
        name,
        column.baseType,
        ...(certain ? [column.displayName, column.unit] : []),
      ]),
    ),
  });
  expect(shape(written), `seed ${seed}: withUnitsTaken`).toEqual(shape(resolved));
  expect(
    written.stages.flatMap((each) => each.breakouts.map(({ expr }) => automaticUnit(expr))),
    `seed ${seed}: withUnitsTaken`,
  ).not.toContainEqual(expect.any(String));
  attempt(seed, "requiredMetadata", () => requiredMetadata(q));
  attempt(seed, label("requiredMetadata"), () => requiredMetadata(q, md));
  attempt(seed, label("resultSort"), () => resultSort(q, md));
  attempt(seed, "resolveRelativeTimes", () =>
    resolveRelativeTimes(
      q,
      Date.parse("2026-03-10T15:00:00Z"),
      r.pick(["UTC", "America/New_York"]),
      1,
    ),
  );
  for (const type of [undefined, ...PARAMETER_TYPES]) {
    attempt(seed, label(`filterTargets ${type}`), () => filterTargets(q, md, type));
  }
  const points: ScopePoint[] = [
    "filters",
    "breakouts",
    "aggregations",
    "fields",
    "orderBy",
    { clause: "custom", index: r.int(-1, 3) },
    { clause: "joins", index: r.int(-1, 2) },
  ];
  for (let stage = -1; stage <= q.stages.length; stage++) {
    for (const point of points) attempt(seed, label("scope"), () => scope(q, stage, point, md));
    attempt(seed, label("joinCondition"), () => joinCondition(q, stage, r.pick(SOURCES), context));
    attempt(seed, label("joinSides"), () =>
      joinSides(q, stage, r.chance(0.5) ? { source: r.pick(SOURCES) } : { index: r.int(-1, 2) }, {
        ...context,
        buildableOnly: r.chance(0.5),
      }),
    );
    for (const clause of ["custom", "aggregations"] as const) {
      const target: FormulaTarget = {
        stage,
        clause,
        index: r.chance(0.5) ? undefined : r.int(-1, 2),
      };
      const text = r.pick(FORMULAS);
      attempt(seed, label("readFormula"), () => readFormula(q, target, text, context));
      attempt(seed, label("formulaCompletions"), () =>
        formulaCompletions(q, target, text, r.int(0, text.length), context),
      );
      const part = q.stages[stage]?.[clause]?.[0];
      if (part) attempt(seed, label("formulaOf"), () => formulaOf(q, target, part.expr, context));
    }
  }
  for (const join of q.stages.flatMap((stage) => stage.joins ?? [])) {
    attempt(seed, "joinPairs", () => joinPairs(join.on, join.alias));
  }
  q.stages.forEach((stage, s) => {
    (stage.filters ?? []).forEach((_, index) => {
      attempt(seed, label("readFilter"), () =>
        readFilter(q, { stage: s, clause: "filters", index }, md),
      );
    });
  });
  attempt(seed, label("drills"), () =>
    drills(
      q,
      r.times(1, 3, () => clicked(r, columns)),
      md,
    ),
  );

  const parameters = r.times(1, 3, (index) => {
    const parameter: Parameter = {
      id: `p${index}`,
      name: "Filter",
      slug: "filter",
      type: r.pick(PARAMETER_TYPES),
    };
    if (r.chance(0.5)) parameter.operator = r.pick(PARAMETER_OPERATORS);
    if (r.chance(0.5)) parameter.multiple = r.chance(0.5);
    return parameter;
  });
  const applied = attempt(seed, "applyParameters", () =>
    applyParameters(
      q,
      parameters.map((parameter) => ({
        parameter,
        target: {
          type: "column" as const,
          stage: r.int(0, 3),
          column: r.chance(0.8)
            ? column(r, { columns: [], aliases: [], custom: [], outputs: [] })
            : { type: "custom" as const, name: "a" },
        },
      })),
      Object.fromEntries(parameters.map((parameter) => [parameter.id, parameterValue(r)])),
    ),
  );
  expect(querySchema.safeParse(applied.query).success, `seed ${seed}: applyParameters`).toBe(true);

  // Every edit, at parts that exist and parts that do not.
  const ctx: Context = { columns: [], aliases: ["people"], custom: ["a"], outputs: ["count"] };
  const stageIndex = () => r.int(-1, q.stages.length);
  const ref = (): PartRef => {
    const clause = r.pick(CLAUSES);
    const s = stageIndex();
    const length = (q.stages[s]?.[clause] as unknown[] | undefined)?.length ?? 0;
    return { stage: s, clause, index: r.int(-1, length) };
  };
  const edits: [string, () => EditResult][] = [
    ["addFilter", () => addFilter(q, stageIndex(), filter(r, ctx), context)],
    [
      "addBreakout",
      () => addBreakout(q, stageIndex(), expr(r, ctx, 2), context, r.pick([undefined, "By"])),
    ],
    [
      "addAggregation",
      () => addAggregation(q, stageIndex(), call(r, ctx, 1, r.pick(AGGREGATES)), context),
    ],
    [
      "addCustomColumn",
      () =>
        addCustomColumn(
          q,
          stageIndex(),
          expr(r, ctx, 2),
          r.pick(["", "Profit", "x".repeat(300)]),
          context,
        ),
    ],
    [
      "addJoin",
      () =>
        addJoin(
          q,
          stageIndex(),
          {
            source: r.pick(SOURCES),
            strategy: r.pick(JOIN_STRATEGIES),
            on: r.chance(0.5)
              ? undefined
              : (alias) => ({
                  type: "call",
                  fn: "=",
                  args: [column(r, ctx), { type: "column", name: "id", join: alias }],
                }),
          },
          context,
        ),
    ],
    [
      "addOrderBy",
      () =>
        addOrderBy(
          q,
          stageIndex(),
          r.chance(0.5) ? { type: "output", name: r.pick(NAMES) } : expr(r, ctx, 1),
          "asc",
          context,
        ),
    ],
    ["addField", () => addField(q, stageIndex(), column(r, ctx), context)],
    ["removeField", () => removeField(q, stageIndex(), column(r, ctx), context)],
    [
      "setFields",
      () =>
        setFields(
          q,
          stageIndex(),
          r.times(0, 2, () => column(r, ctx)),
          context,
        ),
    ],
    ["useDefaultFields", () => useDefaultFields(q, stageIndex(), context)],
    ["setLimit", () => setLimit(q, stageIndex(), r.pick([undefined, 0, 5.5, 2e6, Number.NaN]))],
    ["setSource", () => setSource(q, r.pick(SOURCES), context)],
    [
      "sortByColumns",
      () =>
        sortByColumns(
          q,
          r.times(0, 2, () => ({
            column: r.pick([...columns, "nope"]),
            direction: r.pick(["asc", "desc"] as const),
          })),
          context,
        ),
    ],
    ["addStage", () => addStage(q)],
    ["removeStage", () => removeStage(q, stageIndex(), context)],
    [
      "replacePart",
      () => {
        const at = ref();
        return replacePart(q, at, partValue(r, at.clause), context);
      },
    ],
    ["removePart", () => removePart(q, ref(), context)],
    [
      "setDisplayName",
      () => setDisplayName(q, ref(), r.pick([undefined, "", " Name ", "x".repeat(300)])),
    ],
  ];
  for (const [what, edit] of edits) {
    const result = attempt(seed, label(what), edit);
    const valid = querySchema.safeParse(result.query);
    if (!valid.success) {
      throw new Error(
        `Seed ${seed}: ${what} made a query the schema refuses: ${valid.error.message}`,
      );
    }
    if (result.refused !== undefined) expect(result.query, `seed ${seed}: ${what}`).toBe(q);
    // What an edit makes resolves without throwing too.
    attempt(seed, label(`resolve after ${what}`), () => sentence(result.query, md));
  }
  expect(resolved.query).toBe(q);
  return !hasErrors(resolved.diagnostics);
}

group("every function on generated queries", () => {
  const only = process.env.NOVI_PROPERTY_SEED;
  const seeds = only
    ? [Number(only)]
    : Array.from({ length: CASES }, (_, index) => BASE_SEED + index);

  it(`returns a value for ${seeds.length} queries the schema accepts, and edits keep them valid`, () => {
    let clean = 0;
    for (const seed of seeds) if (checkCase(seed)) clean++;
    // The generator makes working questions as well as broken ones.
    if (seeds.length >= 100) {
      expect(clean).toBeGreaterThan(seeds.length * 0.15);
      expect(seeds.length - clean).toBeGreaterThan(seeds.length * 0.5);
    }
    // Hundreds of cases, each running every function: a busy machine takes several seconds.
  }, 120_000);
});

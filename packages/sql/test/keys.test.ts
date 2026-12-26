import {
  type BaseType,
  call,
  col,
  lit,
  metadataFrom,
  type Stage,
  TABLE_VIEW_VERSION,
  type ViewWindow,
} from "@novi/core";
import {
  isViewRefusal,
  keyMatch,
  outputColumns,
  type ResolvedQuery,
  resolve,
  scope,
  VIEW_SOURCE,
  windowQuery,
  windowResolveOptions,
} from "@novi/query";
import { it as dialectTest, expect } from "vitest";
import {
  compile,
  type NestedQuestion,
  type SqlParam,
  tryCompile,
  viewEngine,
} from "../src/index.ts";
import { LOUD_UUID } from "./engines/common.ts";
import { type ColumnTypes, isLacking } from "./engines/descriptor.ts";
import { type Engine, type EngineDescriptor, forEachDialect, forEachEngine } from "./engines.ts";
import { DATASOURCE, tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

/** Each type the engine's fixtures introduce needs an explicit decision. */
const kinds = {
  integer: "integer",
  bigint: "integer",
  double: "float",
  text: "string",
  shortText: "string",
  tag: "string",
  boolean: "boolean",
  date: "date",
  wideDate: "date",
  local: "datetime",
  instant: "datetime",
  wideInstant: "datetime",
  commonInstant: "datetime",
} satisfies Record<keyof ColumnTypes, BaseType>;

interface KeyCase {
  type: string;
  base: BaseType;
  group: string | null;
  values: readonly SqlParam[];
  name?: string;
}

const words = ["a", "A", "a ", "á"];
const day = "2020-01-01";
const midnight = `${day} 00:00:00`;

function cases(d: EngineDescriptor) {
  const rows: KeyCase[] = [];
  const add = (type: string, base: BaseType, group: string | null, values: readonly SqlParam[]) => {
    const found = rows.find((r) => r.type === type && r.base === base);
    if (!found) rows.push({ type, base, group, values });
    else if (values.length > found.values.length) found.values = values;
  };
  const numbers = d.keys.numbers;
  for (const n of d.numberTypes) {
    if (n.kind === "float")
      add(n.sql, "float", d.keys.doubles && n.sql === d.types.double ? "double" : null, [
        "9007199254740992",
        "1",
      ]);
    else if (n.kind === "decimal")
      add(n.sql, "decimal", numbers === "exact" ? "integer" : n.sql, [
        "1",
        "1.1",
        n.max,
        ...(n.max.indexOf(".") >= 16 ? ["9007199254740993"] : []),
      ]);
    else {
      const group = d.keys.separate?.includes(n.sql)
        ? n.sql
        : numbers === "signed" && n.min === "0"
          ? "unsigned"
          : "integer";
      add(n.sql, "integer", group, [
        n.min === "0" ? "0" : "-1",
        "1",
        BigInt(n.max) > 2n ** 53n ? "9007199254740993" : "2",
        n.max,
      ]);
    }
  }
  for (const [name, base] of Object.entries(kinds)) {
    const type = d.types[name as keyof ColumnTypes];
    switch (base) {
      case "string":
        add(type, base, "text", words);
        break;
      case "boolean":
        add(type, base, "flag", [1, 0]);
        break;
      case "date":
        add(type, base, "date", [day]);
        break;
      case "datetime":
        add(type, base, type === d.types.text ? null : type, [midnight]);
        break;
      default:
        expect(
          rows.some((row) => row.type === type),
          type,
        ).toBe(true);
    }
  }
  if (!isLacking(d.flagTypes))
    for (const flag of d.flagTypes)
      add(flag.sql, "boolean", flag.sql === d.types.boolean ? "flag" : flag.sql, flag.values);
  if (!isLacking(d.textTypes))
    for (const t of d.textTypes) {
      add(
        t.type,
        "string",
        t.name === "uid" ? "uuid" : d.keys.strings?.includes(t.name) ? "text" : null,
        t.values,
      );
    }
  for (const fine of [d.fineInstant, d.fineLocal]) {
    if (isLacking(fine)) continue;
    if (d.keys.requiredTime) {
      const values = Array.from({ length: 5 }, (_, i) =>
        fine.value(`2020-01-01T00:00:00.00000${i}Z`),
      );
      rows.push({
        type: fine.type,
        base: "datetime",
        group: fine.type,
        values,
        name: d.keys.requiredTime,
      });
    } else {
      const value = fine.value("2020-01-01T00:00:00.000001Z");
      add(fine.type, "datetime", fine.type, [midnight, value]);
    }
  }
  const values = {
    date: day,
    time: "12:00:00",
    datetime: midnight,
    binary: "a",
    unknown: "1 day",
    json: "{}",
  };
  for (const base of Object.keys(values) as (keyof typeof values)[]) {
    const type = d.keys.other?.[base];
    if (type)
      add(
        type,
        base,
        base === "datetime"
          ? type
          : base === "time" || base === "binary" || base === "date"
            ? base
            : null,
        [values[base]],
      );
  }
  for (const row of rows)
    if (d.keys.none || d.keys.refused?.includes(row.base) || d.keys.refused?.includes(row.type))
      row.group = null;
  return rows;
}

// These examples come from the fixtures and the drivers, never from the
// patterns under test. A widened pattern must still refuse every exclusion.
function reported(d: EngineDescriptor, rows: KeyCase[]) {
  const names = rows.flatMap(({ base, group, type }) =>
    [type, d.nullable(type)].map((type) => ({ base, group, type })),
  );
  for (const [base, group, ...types] of d.keys.spellings ?? [])
    for (const type of types) names.push({ base, group: d.keys.none ? null : group, type });
  return names;
}

// The live type proof follows the stored equality; key-values exercises
// it across a change of physical type.
function comparison(sql: string) {
  const on = sql.split(" ON ").pop() ?? "";
  const guard = on.search(/ AND (?:CASE WHEN pg_catalog.pg_typeof|\(typeof\()/);
  return guard < 0 ? on : on.slice(1, guard);
}

forEachDialect((d) => {
  dialectTest(
    "covers every key declaration and rechecks a resolved join against the compiling dialect",
    () => {
      const casesOf = cases(d);
      const { dialect } = d;
      for (const rule of dialect.keyTypes) {
        const covered = casesOf.some((row) => {
          const column = { baseType: row.base, databaseType: row.type };
          return !!keyMatch(column, column, [rule]);
        });
        expect(covered, `Add a stored column for ${rule.pattern}`).toBe(true);
      }

      const spellings = reported(d, casesOf);
      for (const a of spellings)
        for (const b of spellings) {
          const matches = keyMatch(
            { baseType: a.base, databaseType: a.type },
            { baseType: b.base, databaseType: b.type },
            dialect.keyTypes,
          );
          expect(!!matches, `${a.type} → ${b.type}`).toBe(a.group !== null && a.group === b.group);
        }
      const column = info("ref", "string", d.types.text);
      const other = info("code", "string", d.types.text);
      const tables = [
        { schema: d.schema, name: "payments", displayName: "Payments", columns: [column] },
        { schema: d.schema, name: "accounts", displayName: "Accounts", columns: [other] },
      ];
      column.foreignKey = { schema: d.schema, table: "accounts", column: "code" };
      const query = tableQuery(d.id, "payments", { fields: [col("code", { via: ["ref"] })] });
      const options = { reportTimeZone: "UTC", weekStart: 1 } as const;
      const resolved = resolve(query, metadataFrom(tables));
      expect(resolved.diagnostics).toEqual([]);
      expect(() => compile(resolved, { ...dialect, keyTypes: [] }, options)).toThrow(/exactly/);
      if (keyMatch(column, other, dialect.keyTypes)) {
        const statement = compile(resolved, dialect, options).request.text;
        expect(comparison(statement)).toBe(
          d.keys.text?.(
            `t0.${dialect.quoteIdentifier("ref")}`,
            `t1.${dialect.quoteIdentifier("code")}`,
            d.types.text,
            d.types.text,
          ),
        );
      } else expect(() => compile(resolved, dialect, options)).toThrow(/exactly/);
      // Even a plan resolved under a different engine's rules cannot write an unsafe comparison.
      other.baseType = "float";
      other.databaseType = d.types.double;
      column.baseType = "integer";
      column.databaseType = d.types.bigint;
      const foreign = resolve(query, metadataFrom(tables), {
        keyTypes: [
          { baseType: "integer", pattern: ".+", group: "number" },
          { baseType: "float", pattern: ".+", group: "number" },
        ],
      });
      expect(foreign.diagnostics).toEqual([]);
      expect(() => compile(foreign, dialect, options)).toThrow(/exactly/);
    },
  );
});

// A pivot recompiles its source for each part. Even the list of keys
// and the totals must preserve the lookup or refuse an unproven match.
async function checkPivot(
  engine: Engine,
  resolved: ResolvedQuery,
  nested: Record<string, NestedQuestion>,
  labels: (number | null)[] | null,
) {
  const columns = outputColumns(resolved);
  const [down, across] = columns;
  if (!down || !across) throw Error("The lookup needs two outputs.");
  const keys = [...new Set(labels ?? [1])];
  const page = { after: null, skip: 0, limit: 10 };
  const windows: ViewWindow[] = [
    { part: "across", keys: [], ...page },
    { part: "pivot", keys, ...page },
    { part: "totals", keys },
  ];
  for (const window of windows) {
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: {
        version: TABLE_VIEW_VERSION,
        sort: [],
        pivot: {
          by: [{ kind: "value", column: down.name }],
          across: { kind: "value", column: across.name },
          maxKeys: 5,
          acrossOrder: "asc",
          sort: [],
          aggregates: [{ name: "amount", of: { kind: "rows" } }],
          totals: { row: true, columns: true },
        },
      },
      order: { keys: [], unique: true },
      window,
      place: null,
      engine: viewEngine(engine.dialect),
    });
    if (!built || isViewRefusal(built)) throw Error("Missing pivot part.");
    const part = resolve(
      built.query,
      metadataFrom([], { [VIEW_SOURCE]: { name: "Looked up", columns } }),
      windowResolveOptions(),
    );
    expect(part.diagnostics).toEqual([]);
    const options = {
      reportTimeZone: "UTC",
      weekStart: 1,
      questions: { ...nested, [VIEW_SOURCE]: { type: "structured", resolved } },
    } as const;
    if (!labels) {
      const refused = tryCompile(part, engine.dialect, options);
      if (refused.ok) throw Error("An unproven join reached the pivot.");
      expect(
        refused.diagnostics.some((d) => d.message.includes("exactly")),
        window.part,
      ).toBe(true);
      continue;
    }
    expect(() => compile(part, { ...engine.dialect, keyTypes: [] }, options), window.part).toThrow(
      /exactly/,
    );
    const { request, columns: output } = compile(part, engine.dialect, options);
    expect(request.text).toContain("LEFT JOIN");
    const rows = await engine.raw(request.text, request.params, request.kinds);
    const shown = rows.map((row) =>
      row.flatMap((value, index) =>
        built.hidden.includes(output[index]?.name ?? "")
          ? []
          : [value === null ? null : Number(value)],
      ),
    );
    if (window.part === "across") expect(shown).toEqual(keys.map((value) => [value]));
    // Each source row has its own down key, even for an unmatched lookup.
    if (window.part === "pivot")
      expect(shown).toEqual(
        labels.map((label, i) => [
          i + 1,
          1,
          labels.length,
          labels.length,
          ...keys.flatMap((key) => (key === label ? [1, 1] : [0, 0])),
          1,
        ]),
      );
    if (window.part === "totals")
      expect(shown).toEqual([
        [
          labels.length,
          keys.length,
          labels.length,
          // The records under each heading, then the measure, which counts them.
          ...keys.flatMap((key) => {
            const members = labels.filter((label) => label === key).length;
            return [members, members];
          }),
          labels.length,
        ],
      ]);
  }
}

forEachEngine(({ engines, descriptor: d, it }) => {
  it("looks up exactly equal stored values through a key and an explicit join", async () => {
    const engine = engines[0];
    if (!engine) return;
    const casesOf = cases(d);
    if (!isLacking(d.textTypes))
      for (const t of d.textTypes) if (t.before) await engine.raw(t.before, []);
    const columns = casesOf.map((r, i): [string, string] => [
      r.name ?? `k${i}`,
      r.group === "text" && r.type === d.types.text ? (d.keys.folded ?? r.type) : r.type,
    ]);
    const tables = ["payments", "accounts"].map((name) => ({
      name,
      displayName: name,
      schema: d.schema,
      columns: [
        info("label", "integer", d.types.integer),
        ...casesOf.map((r, i) => {
          const field = info(r.name ?? `k${i}`, r.base, r.type);
          if (r.base === "date" && r.type === d.keys.other?.date)
            field.temporalStorage = "iso-text";
          return field;
        }),
      ],
    }));
    const [left, right] = tables;
    if (!left || !right) throw Error();
    for (const table of tables) {
      await engine.create(
        table.name,
        [["label", d.types.integer], ...columns],
        Array.from({ length: 5 }, (_, index) => [
          index + 1,
          ...casesOf.map((r) => {
            if (table === right && index === 0 && r.group === "uuid") return LOUD_UUID;
            const v = r.values[index] ?? null;
            return table === right && v === "1.1" ? "1.10" : v;
          }),
        ]),
      );
    }
    const catalog = new Map(
      (await d.keys.catalog(engine, left.name)).map(([name, type]) => [String(name), String(type)]),
    );
    const spellings = reported(d, casesOf);
    for (const [i, row] of casesOf.entries()) {
      const type = catalog.get(row.name ?? `k${i}`);
      const named = spellings.find((s) => s.type === type && s.base === row.base);
      expect
        .soft(named?.group, `Decide ${row.type} reported as ${type} (${row.base})`)
        .toEqual(row.group);
    }
    const options = { reportTimeZone: "UTC", weekStart: 1 } as const;
    const q = (stage: Stage) => tableQuery(engine.id, left.name, stage);
    const metadata = { ...metadataFrom(tables), keyTypes: engine.dialect.keyTypes };
    const target = { schema: d.schema, table: right.name };
    const quote = engine.dialect.quoteIdentifier;
    const mismatches: string[] = [];
    for (const [i, a] of casesOf.entries())
      for (const [j, b] of casesOf.entries()) {
        const field = left.columns[i + 1];
        const key = right.columns[j + 1];
        if (!field || !key) throw Error();
        field.foreignKey = { ...target, column: key.name };
        const match = a.group !== null && a.group === b.group;
        expect(!!keyMatch(field, key, engine.dialect.keyTypes), `${a.type} → ${b.type}`).toBe(
          match,
        );
        const name = `${a.type} → ${b.type}`;
        const via = { via: [field.name] };
        const explicit = { join: "matched" };
        for (const link of [via, explicit]) {
          const query = q({
            fields: [col("label"), col("label", link)],
            ...(link === via
              ? {}
              : {
                  joins: [
                    {
                      source: { type: "table", ...target },
                      strategy: "left",
                      alias: explicit.join,
                      on: call("=", [col(field.name), col(key.name, explicit)]),
                    },
                  ],
                }),
          });
          const resolved = resolve(query, metadata);
          if (!match) {
            expect(resolved.diagnostics[0]?.message, name).toMatch(/exactly/);
            expect(() => compile(resolved, engine.dialect, options), name).toThrow();
            if (link === explicit && a.type === d.types.bigint && b.type === d.types.double)
              await checkPivot(engine, resolved, {}, null);
            continue;
          }
          if (resolved.diagnostics.length) {
            mismatches.push(`${name} ${resolved.diagnostics[0]?.message}`);
            continue;
          }
          const result = tryCompile(resolved, engine.dialect, options);
          if (!result.ok) {
            mismatches.push(`${name} ${result.diagnostics[0]?.message}`);
            continue;
          }
          const { request } = result;
          const l = `t0.${quote(field.name)}`,
            r = `t1.${quote(key.name)}`;
          const sql =
            a.base === "decimal" && b.base === "integer" && d.keys.decimalToInteger
              ? d.keys.decimalToInteger(l, r)
              : a.group === "text" || d.keys.binaryStorage
                ? d.keys.text?.(l, r, a.type, b.type)
                : `${l} = ${r}`;
          const rows = await engine
            .raw(request.text, request.params, request.kinds)
            .catch((error: unknown) => String(error));

          const on = comparison(request.text);
          if (a.base === "float") expect.soft(on, name).toContain(`) AND (${r} >`);
          if (d.keys.binaryStorage && a.group !== "text") expect.soft(on, name).toContain(sql);
          else if (on?.startsWith("((") && a.group !== "text" && !d.keys.binaryStorage) {
            expect.soft(on.replace(/^\(+/, "((").startsWith(`((${sql}) AND `), name).toBe(true);
          } else expect.soft(on, name).toBe(sql);
          const expected = Array.from({ length: 5 }, (_, at) => {
            const v = a.values[at];
            const index = v == null ? -1 : b.values.indexOf(v);
            return [at + 1, index < 0 ? null : index + 1];
          });
          expect
            .soft(
              typeof rows === "string"
                ? rows
                : rows.map((row) => row.map((v) => (v === null ? null : Number(v)))).sort(),
              name,
            )
            .toEqual(expected);
        }
        const offered = scope(q({}), 0, "fields", metadata).some((g) => g.via?.[0] === field.name);
        if (offered !== match) mismatches.push(`offered ${name}`);
        if (i === j && a.group === "uuid") {
          const fields = [col(field.name), col("label")];
          for (const stage of [
            { fields },
            { breakouts: fields.map((expr) => ({ expr, name: expr.name })) },
            {
              breakouts: fields.map((expr) => ({ expr, name: expr.name })),
              aggregations: [
                { name: "adjusted", expr: call("+", [call("sum", [lit(1.5)]), lit(1)]) },
              ],
            },
          ]) {
            const inner = resolve(q(stage), metadata);
            const saved = metadataFrom(tables, {
              codes: { name: "Codes", columns: outputColumns(inner) },
            });
            const outer = resolve(
              {
                ...q({ fields: [col("label"), col("label", { via: [field.name] })] }),
                source: { type: "question", questionId: "codes" },
              },
              saved,
              { keyTypes: engine.dialect.keyTypes },
            );
            const { request } = compile(outer, engine.dialect, {
              ...options,
              questions: { codes: { type: "structured", resolved: inner } },
            });
            expect(comparison(request.text).replace(/ = t\d+\./, " = target.")).toBe(
              `t0.k0 = target.${quote(key.name)}`,
            );
            const rows = await engine.raw(request.text, request.params, request.kinds);
            expect(rows.find((r) => Number(r[0]) === 1)?.map(Number)).toEqual([1, 1]);
          }
        }
        if (i === j && match) {
          const alias = { type: "custom", name: "alias" } as const;
          const identity = resolve(
            q({
              custom: [
                { name: "pass", expr: col(field.name) },
                { name: alias.name, expr: { type: "custom", name: "pass" } },
              ],
              fields: [alias, col("label")],
            }),
            metadata,
          );
          const grouped = {
            breakouts: ["alias", "label"].map((key) => ({ name: key, expr: col(key) })),
          };
          const saved = (name: string, inner: typeof identity) => ({
            ...metadataFrom(tables, { [name]: { name, columns: outputColumns(inner) } }),
            keyTypes: engine.dialect.keyTypes,
          });
          const source = (questionId: string) => ({ type: "question" as const, questionId });
          const once = resolve(
            { ...q(grouped), source: source("identity") },
            saved("identity", identity),
          );
          const twice = resolve({ ...q(grouped), source: source("once") }, saved("once", once));
          const questions = {
            identity: { type: "structured", resolved: identity },
            once: { type: "structured", resolved: once },
            twice: { type: "structured", resolved: twice },
          } as const;
          for (const id of ["identity", "twice"] as const) {
            const over = saved(id, questions[id].resolved);
            const query = {
              ...q({ fields: [col("label"), col("label", { via: ["alias"] })] }),
              source: source(id),
            };
            const outer = resolve(query, over);
            const changed =
              id === "twice" &&
              !!d.keys.changedGroups?.some((type) =>
                typeof type === "string"
                  ? type === a.type
                  : type[0] === a.base && type[1] === a.type,
              );
            expect(
              scope(query, 0, "fields", over).some((g) => g.via?.[0] === "alias"),
              name,
            ).toBe(!changed);
            if (changed) {
              expect(outer.diagnostics[0]?.message).toMatch(/exactly/);
              continue;
            }
            const { request, columns } = compile(outer, engine.dialect, { ...options, questions });
            expect(columns).toHaveLength(2);
            expect(request.text).toContain("LEFT JOIN");
            if (a.group === "uuid") expect.soft(request.text, name).toContain("t0.k0 = ");
            const rows = await engine
              .raw(request.text, request.params, request.kinds)
              .catch((error: unknown) => String(error));
            const labels = Array.from({ length: 5 }, (_, at) =>
              a.values[at] == null ? null : at + 1,
            );
            const expected = labels.map((label, i) => [i + 1, label]);
            if (id === "twice") await checkPivot(engine, outer, questions, labels);
            expect
              .soft(
                typeof rows === "string"
                  ? rows
                  : rows.map((row) => row.map((v) => (v === null ? null : Number(v)))).sort(),
                name,
              )
              .toEqual(expected);
          }
        }
        field.foreignKey = null;
      }
    expect(mismatches).toEqual([]);
  }, 120000);
});

import { BASE_TYPES, call, col, lit, metadataFrom } from "@novi/core";
import { expect, it } from "vitest";
import {
  joinCondition,
  joinSides,
  outputColumns,
  resolve,
  scope,
  tablesToRead,
} from "../src/index.ts";
import { column, orders, ordersQuery, products, QUESTION } from "./fixtures.ts";

it("offers, follows and proposes only exact keys, in either direction", () => {
  const source = { type: "table", schema: "public", table: "products" } as const;
  for (const a of BASE_TYPES)
    for (const b of BASE_TYPES) {
      const metadata = metadataFrom([
        {
          ...orders,
          columns: [
            column("ref", a, {
              foreignKey: { schema: "public", table: "products", column: "code" },
            }),
          ],
        },
        { ...products, columns: [column("code", b), column("title", "string")] },
      ]);
      const fits = a === b && ["integer", "date", "boolean", "string"].includes(a);
      const key = `${a} → ${b}`;
      expect(
        scope(ordersQuery({}), 0, "fields", metadata).some((g) => g.kind === "via"),
        key,
      ).toBe(fits);
      expect(!!joinCondition(ordersQuery({}), 0, source, { metadata }), key).toBe(fits);
      expect(
        !!joinCondition({ ...ordersQuery({}), source }, 0, ordersQuery({}).source, { metadata }),
        key,
      ).toBe(fits);
      const question = ordersQuery({ fields: [col("title", { via: ["ref"] })] });
      const answer = resolve(question, metadata);
      expect(answer.stages[0]?.via.length, key).toBe(Number(fits));
      if (!fits)
        expect(answer.diagnostics[0]?.message, key).toMatch(/Ref.*Products.*Code.*data model/i);
    }
});

it("names both columns in an unsafe join, including inside a compound condition, and leaves filters alone", () => {
  const metadata = metadataFrom([
    orders,
    { ...products, columns: [column("id", "float"), column("title", "string")] },
  ]);
  const on = call("=", [col("product_id"), col("id", { join: "p" })]);
  const join = {
    alias: "p",
    source: { type: "table", schema: "public", table: "products" },
    strategy: "left",
    on,
  } as const;
  for (const condition of [on, call("and", [on, call("not-null", [col("product_id")])])]) {
    const errors = resolve(
      ordersQuery({ joins: [{ ...join, on: condition }] }),
      metadata,
    ).diagnostics;
    expect(errors.map((e) => e.message).join(" ")).toMatch(
      /Product ID.*Products.*ID.*exactly.*custom column/i,
    );
  }
  expect(
    resolve(ordersQuery({ filters: [call("=", [col("total"), col("product_id")])] }), metadata)
      .diagnostics,
  ).toEqual([]);
});

it("loads a joined question's stored types before offering matches", () => {
  const source = { type: "question", questionId: QUESTION } as const;
  const query = ordersQuery({
    joins: [
      {
        alias: "saved",
        source,
        strategy: "left",
        on: call("=", [col("product_id"), col("code", { join: "saved" })]),
      },
    ],
  });
  const questions = {
    [QUESTION]: {
      name: "Codes",
      columns: [
        {
          name: "code",
          displayName: "Code",
          kind: "raw" as const,
          role: "dimension" as const,
          baseType: "float" as const,
          field: { schema: "public", table: "codes", column: "code" },
        },
      ],
    },
  };
  expect(
    tablesToRead(query, metadataFrom([orders], questions), (table) => table.table !== "codes"),
  ).toEqual([{ schema: "public", table: "codes" }]);
  const metadata = metadataFrom(
    [orders, { ...products, name: "codes", columns: [column("code", "float")] }],
    questions,
  );
  const sides = joinSides(query, 0, { index: 0 }, { metadata });
  const left = sides?.left[0]?.columns.find((c) => c.name === "product_id");
  const right = sides?.right[0];
  if (!left || !right) throw Error();
  expect(sides?.fits(left, right)).toBe(false);
  expect(resolve(query, metadata).diagnostics[0]?.message).toMatch(/exactly/);
});

it("checks SQL output types and transferred saved columns in scope and resolution", () => {
  const known = [
    { baseType: "integer" as const, pattern: "bigint|int8", group: "whole" },
    { baseType: "float" as const, pattern: "float8", group: "double" },
  ];
  const id = column("ref", "integer", { databaseType: "bigint" });
  const join = {
    alias: "q",
    source: { type: "question", questionId: QUESTION },
    strategy: "left",
    on: call("=", [col("ref"), col("code", { join: "q" })]),
  } as const;
  const query = ordersQuery({ joins: [join] });
  for (const other of [false, true]) {
    for (const type of ["float8", "int8", undefined]) {
      const code = {
        name: "code",
        displayName: "Code",
        kind: "raw" as const,
        role: "dimension" as const,
        baseType: type === "float8" ? ("float" as const) : ("integer" as const),
        databaseType: type,
        ...(other ? { field: { schema: "public", table: "codes", column: "code" } } : {}),
      };
      const metadata = {
        ...metadataFrom([{ ...orders, columns: [id] }], {
          [QUESTION]: {
            name: "Codes",
            columns: [code],
            ...(other ? { datasourceId: "elsewhere" } : {}),
          },
        }),
        source: () => ({ name: "Elsewhere", table: () => undefined }),
        keyTypes: known,
      };
      const sides = joinSides(query, 0, { index: 0 }, { metadata });
      const left = sides?.left[0]?.columns[0],
        right = sides?.right[0];
      if (!left || !right) throw Error("missing side");
      const fits = type === "int8" || (other && type === undefined);
      expect.soft(sides?.fits(left, right), JSON.stringify({ type, other })).toBe(fits);
      const resolved = resolve(query, metadata);
      if (!fits)
        expect
          .soft(resolved.diagnostics[0]?.message ?? "")
          .toMatch(/cannot be matched exactly.*custom column/);
      else expect(resolved.diagnostics).toEqual([]);
    }
  }
});

it("distinguishes a calculated column from an alias of an unclassified number", () => {
  const table = {
    ...orders,
    columns: [column("id", "integer", { databaseType: "bigint" }), column("amount", "float")],
  };
  const keyTypes = [{ baseType: "integer" as const, pattern: "bigint", group: "whole" }];
  for (const calculated of [true, false]) {
    const source = resolve(
      ordersQuery({
        custom: [
          { name: "code", expr: calculated ? call("+", [col("amount"), lit(1)]) : col("amount") },
        ],
        fields: [{ type: "custom", name: "code" }],
      }),
      metadataFrom([table]),
      { keyTypes },
    );
    expect(source.diagnostics).toEqual([]);
    const metadata = {
      ...metadataFrom([table], {
        [QUESTION]: { name: "Amounts", columns: outputColumns(source) },
      }),
      keyTypes,
    };
    const query = ordersQuery({
      joins: [
        {
          alias: "q",
          source: { type: "question", questionId: QUESTION },
          strategy: "left",
          on: call("=", [col("id"), col("code", { join: "q" })]),
        },
      ],
    });
    const sides = joinSides(query, 0, { index: 0 }, { metadata });
    const id = sides?.left[0]?.columns[0],
      code = sides?.right[0];
    if (!id || !code) throw Error("missing side");
    expect(sides?.fits(id, code)).toBe(calculated);
    const result = resolve(query, metadata);
    if (calculated) expect(result.diagnostics).toEqual([]);
    else expect(result.diagnostics[0]?.message).toMatch(/exactly/);
  }
});

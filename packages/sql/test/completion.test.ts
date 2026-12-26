import { sqlCompletion, sqlName } from "@novi/query";
import { describe, expect, it } from "vitest";
import { postgres } from "../src/index.ts";
import { REGISTERED } from "./engines/index.ts";

describe.each(REGISTERED)("catalog completion in $id", ({ dialect }) => {
  const syntax = dialect.syntax;
  const at = (sql: string) => sqlCompletion(sql, sql.length, syntax);
  const quoted = (word: string) => sqlName(word, syntax);
  it("reads qualified table positions, aliases and consecutive joins independently", () => {
    expect(at("select * from orders.")).toMatchObject({ relation: true, schema: "orders" });
    expect(at("select * from d001.orders join d111.orders o on o.")?.table).toEqual({
      schema: "d111",
      name: "orders",
    });
    expect(at("select * from d001.orders join d111.orders on orders.")).toBeUndefined();
    expect(at("select * from d001.orders join d111.")).toMatchObject({
      relation: true,
      schema: "d111",
    });
  });
  it("keeps quoted parts and skips comments, literals and other statements", () => {
    const a = quoted("a.b");
    const b = quoted("b.c");
    const alias = quoted("an alias");
    const table = quoted('two"quotes`here');
    expect(at(`select * from ${a}.c x join a.${b} y on y.`)?.reads).toEqual([
      { schema: "a.b", name: "c" },
      { schema: "a", name: "b.c" },
    ]);
    expect(
      at(
        `select * from a ${alias}; select '; from other x' from ${a}.${table} as ${alias} /* join f g */ where ${alias}.`,
      )?.table,
    ).toEqual({ schema: "a.b", name: 'two"quotes`here' });
  });
  it("keeps quoted spelling and follows the dialect's rules for bare names", () => {
    const name = syntax.identifierCase === "lower" ? "orders" : "ORDERS";
    expect(at("select * from d.ORDERS x where x.")?.table).toEqual({ schema: "d", name });
    expect(at(`select * from d.${quoted("CaseName")} x where x.`)?.table?.name).toBe("CaseName");
    expect(at("select * from d.orders A where a.")?.table?.schema).toBe(
      syntax.identifierCase === "exact" ? null : "d",
    );
  });
});

it("reads a schema by its catalog and its own name where schemas are kept in catalogs", () => {
  const syntax = { ...postgres.syntax, catalogs: true };
  const at = (sql: string) => sqlCompletion(sql, sql.length, syntax);
  expect(at("select * from main.sales.")).toMatchObject({ relation: true, schema: "main.sales" });
  expect(at("select * from main.sales.orders o join main.hr.people on o.")?.table).toEqual({
    schema: "main.sales",
    name: "orders",
  });
  expect(at("select main.sales.orders.")?.table).toEqual({ schema: "main.sales", name: "orders" });
  expect(at("select * from a.b.c.")).toBeUndefined();
  expect(at("select * from sales.orders, main.sales.orders o where o.")?.reads).toEqual([
    { schema: "sales", name: "orders" },
  ]);
});

import { sqlCompletion, sqlName } from "@novi/query";
import { describe, expect, it } from "vitest";
import { postgres } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";

describe.each(DESCRIPTORS)("catalog completion in $id", ({ dialect }) => {
  const syntax = dialect.syntax;
  const folds = syntax.identifierCase;
  /** The catalog's name a bare word of ASCII letters names. */
  const bare = (word: string) =>
    folds === "lower" ? word.toLowerCase() : folds === "upper" ? word.toUpperCase() : word;
  const at = (sql: string) => sqlCompletion(sql, sql.length, syntax);
  const quoted = (word: string) => sqlName(word, syntax);
  it("reads qualified table positions, aliases and consecutive joins independently", () => {
    expect(at("select * from orders.")).toMatchObject({
      relation: true,
      schema: bare("orders"),
    });
    expect(at("select * from d001.orders join d111.orders o on o.")?.table).toEqual({
      schema: bare("d111"),
      name: bare("orders"),
    });
    expect(at("select * from d001.orders join d111.orders on orders.")).toBeUndefined();
    expect(at("select * from d001.orders join d111.")).toMatchObject({
      relation: true,
      schema: bare("d111"),
    });
  });
  it("keeps quoted parts and skips comments, literals and other statements", () => {
    const a = quoted("a.b");
    const b = quoted("b.c");
    const alias = quoted("an alias");
    const table = quoted('two"quotes`here');
    expect(at(`select * from ${a}.c x join a.${b} y on y.`)?.reads).toEqual(
      syntax.identifierPaths
        ? // No name holds a dot, so both are the table c, in b of a.
          [{ schema: "a.b", name: bare("c") }]
        : [
            { schema: "a.b", name: bare("c") },
            { schema: bare("a"), name: "b.c" },
          ],
    );
    expect(
      at(
        `select * from a ${alias}; select '; from other x' from ${a}.${table} as ${alias} /* join f g */ where ${alias}.`,
      )?.table,
    ).toEqual({ schema: "a.b", name: 'two"quotes`here' });
  });
  it("quotes a name as the compiler does, where it does not leave it bare", (context) => {
    if (!dialect.quoteIdentifier("a").startsWith(syntax.identifiers[0] ?? "")) {
      context.skip("The engine takes either quote, and the two write another first");
      return;
    }
    for (const name of ["Total", "two words", "Device.Category", "Other-Project.Sales", "a`b\\c"]) {
      expect(sqlName(name, syntax)).toBe(dialect.quoteIdentifier(name));
    }
  });
  it("reads a path of any length where names are paths, however it is quoted", () => {
    if (!syntax.identifierPaths) return;
    const table = { schema: "other.sales", name: "orders" };
    for (const path of ["other.sales.orders", "`other`.`sales`.`orders`", "`other.sales.orders`"]) {
      expect(at(`select * from ${path} o where o.`)?.table).toEqual(table);
      expect(at(`select * from ${path} where orders.`)?.table).toEqual(table);
    }
    expect(at("select * from other.sales.")).toMatchObject({
      relation: true,
      schema: "other.sales",
    });
    // Fields within a record's field are not fields of the table.
    expect(at("select * from sales.orders o where o.device.")).toBeUndefined();
  });
  it("keeps quoted spelling and follows the dialect's rules for bare names", () => {
    expect(at("select * from d.ORDERS x where x.")?.table).toEqual({
      schema: bare("d"),
      name: bare("ORDERS"),
    });
    expect(at(`select * from d.${quoted("CaseName")} x where x.`)?.table?.name).toBe("CaseName");
    expect(at("select * from d.orders A where a.")?.table?.schema).toBe(
      folds === "exact" ? null : bare("d"),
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

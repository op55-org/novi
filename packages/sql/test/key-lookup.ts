import { type BaseType, call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { compile } from "../src/index.ts";
import type { Engine } from "./engines.ts";
import { tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

/** Reads the target's label, keeping unmatched references, by either kind of join. */
export function lookup(
  engine: Engine,
  base: BaseType,
  type: string,
  explicit = false,
  target: { base: BaseType; type: string } = { base, type },
) {
  const { schema, types } = engine.descriptor;
  const ref = info("ref", base, type);
  ref.foreignKey = { schema, table: "targets", column: "code" };
  const metadata = metadataFrom([
    {
      schema,
      name: "refs",
      displayName: "Refs",
      columns: [ref, info("id", "integer", types.integer)],
    },
    {
      schema,
      name: "targets",
      displayName: "Targets",
      columns: [info("code", target.base, target.type), info("label", "integer", types.integer)],
    },
  ]);
  const query = tableQuery(engine.id, "refs", {
    fields: [col("id"), col("label", explicit ? { join: "t" } : { via: ["ref"] })],
    joins: explicit
      ? [
          {
            alias: "t",
            strategy: "left",
            source: { type: "table", schema, table: "targets" },
            on: call("=", [col("ref"), col("code", { join: "t" })]),
          },
        ]
      : [],
  });
  return compile(resolve(query, metadata, { keyTypes: engine.dialect.keyTypes }), engine.dialect, {
    weekStart: 1,
    reportTimeZone: "UTC",
  }).request;
}

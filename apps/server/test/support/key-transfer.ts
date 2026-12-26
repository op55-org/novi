import {
  call,
  col,
  type Join,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { expect } from "vitest";
import { runEvents, runResult } from "./sample-world.ts";
import type { TestClient } from "./server.ts";

interface Endpoint {
  datasourceId: string;
  schema: string | null;
  table: string;
  sql?: string;
}

/**
 * Checks stored keys in each orientation across two sources: each of
 * `fields` to the other's table and to a saved question of it, and the
 * first also through saved questions on both sides and after another join.
 * A check goes with its key's column whatever the column holds, so the
 * longer ways are asked once. `only: "direct"` asks for the other's table
 * alone, where what is asked is how one engine stores a key. The fixtures
 * give every table a unique id and a label, and both sources both tables.
 */
export async function checkTransfer(
  admin: TestClient,
  first: Endpoint,
  second: Endpoint,
  fields: readonly string[],
  labels: readonly string[] | null,
  refusal = /cannot be matched exactly.*stored values.*(left|right).*source/i,
  { only }: { only?: "direct" } = {},
) {
  const save = async (name: string, query: Query) => {
    const { id } = await admin.ok(questionRoutes.create, {
      body: { name, query, collectionId: ROOT_COLLECTION_ID },
    });
    if (query.type === "native")
      await runResult(admin, runRoutes.question, { params: { id }, body: {} });
    return { type: "question" as const, questionId: id };
  };
  const source = async ({ datasourceId, schema, table, sql }: Endpoint) =>
    sql
      ? save(table, {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId,
          text: sql,
          tags: [],
        })
      : { type: "table" as const, schema, table };
  for (const [a, b] of [
    [first, second],
    [second, first],
  ] as const) {
    const left = await source(a),
      right = await source(b);
    const table = (datasourceId: string, source: StructuredQuery["source"]): StructuredQuery => ({
      type: "structured",
      version: 1,
      datasourceId,
      source,
      stages: [{}],
    });
    const foreign = right.type === "question" ? right : { ...right, datasourceId: b.datasourceId };
    const join = (field: string, source: Join["source"], alias = "m"): Join => ({
      strategy: "left",
      source,
      alias,
      on: call("=", [col(field), col(field, { join: alias })]),
    });
    const read = (
      source: StructuredQuery["source"],
      joins: Join[],
      fields: string[],
    ): StructuredQuery => ({
      ...table(a.datasourceId, source),
      stages: [
        {
          joins,
          fields: [col("id"), ...fields.map((k) => col(k)), col("label", { join: "m" })],
          orderBy: [{ by: col("id"), direction: "asc" }],
        },
      ],
    });
    const inspect = (
      field: string,
      route: string,
      events: Awaited<ReturnType<typeof runEvents>>,
    ) => {
      const error = events.find((e) => e.type === "error")?.error.message;
      const result = events.find((e) => e.type === "result")?.result;
      const tag = [a.table, field, route, error ?? ""].join(" ");
      if (labels) expect.soft(result?.data.at(-1), tag).toEqual(labels);
      else {
        expect.soft(result?.data.at(-1), tag).toBeUndefined();
        expect.soft(error ?? "", tag).toMatch(refusal);
      }
    };
    const ask = async (field: string, route: string, query: StructuredQuery) =>
      inspect(field, route, await runEvents(admin, runRoutes.adHoc, { body: { query } }));
    const directly = (field: string) => read(left, [join(field, foreign)], [field]);
    for (const field of fields) await ask(field, "direct", directly(field));
    if (only === "direct") continue;

    const saved = await save("Destinations", table(b.datasourceId, right));
    const local = await source({ ...b, datasourceId: a.datasourceId, schema: a.schema });
    const projected = await save(
      "Joined by id",
      read(left, [join("id", foreign)], Array.from(fields)),
    );
    for (const [index, field] of fields.entries()) {
      await ask(field, "saved", read(left, [join(field, saved)], [field]));
      if (index > 0) continue;
      await ask(field, "wrapped", read(projected, [join(field, local)], [field]));
      await ask(field, "back", read(left, [join("id", foreign, "i"), join(field, local)], [field]));
      const both = await save(`Joined by ${field}`, directly(field));
      inspect(
        field,
        "saved both",
        await runEvents(admin, runRoutes.question, {
          params: { id: both.questionId },
          body: { fresh: true },
        }),
      );
    }
  }
}

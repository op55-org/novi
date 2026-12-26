import type { NativeQuery, Parameter, ParameterValues } from "@novi/core";
import { type SqlVariableOutcome, sqlVariableCases } from "@novi/core/fixtures";
import { describe, expect, it } from "vitest";
import { DATASOURCE } from "./questions/fixtures.tsx";
import { boundVariables } from "./sql-variables.ts";

/**
 * What the API in memory answers a card's SQL by is what the server gives
 * its variable, or refuses it for: the server runs the same cases in
 * `apps/server/test/pipeline-wiring.test.ts`.
 */

const filter: Parameter = { id: "order", name: "Order", slug: "order", type: "number" };

describe("the variable of a card's SQL", () => {
  it.each(sqlVariableCases())("$name", ({ text, tag, unset, zero, cleared }) => {
    const query: NativeQuery = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text,
      tags: [tag],
    };
    const wiring = [{ parameterId: filter.id, target: { type: "tag" as const, name: "x" } }];
    const states: { values: ParameterValues; expected: SqlVariableOutcome }[] = [
      { values: {}, expected: unset },
      { values: { order: 0 }, expected: zero },
      { values: { order: null }, expected: cleared },
    ];
    for (const { values, expected } of states) {
      const variables = boundVariables(query, wiring, [filter], values);
      expect(
        "refused" in variables ? variables : { x: variables.bound.get("x") },
        JSON.stringify(values),
      ).toEqual("refused" in expected ? expected : { x: expected.x });
    }
  });
});

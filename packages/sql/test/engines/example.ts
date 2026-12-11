import { example } from "../example/dialect.ts";
import { type EngineDescriptor, isLacking, type QuestionCost } from "./descriptor.ts";
import { POSTGRES } from "./postgres.ts";

/** PostgreSQL's first engine, PGlite, which the example runs on. */
const PGLITE = POSTGRES.instances[0];

/** PostgreSQL's costs, each aimed for an instance given PGlite's aim, under the example's name. */
function costsOnPglite(): Record<string, QuestionCost> {
  const costs: Record<string, QuestionCost> = {};
  for (const [name, cost] of Object.entries(POSTGRES.differences.costs ?? {})) {
    const aim =
      typeof cost.aim === "object" && PGLITE !== undefined
        ? { example: cost.aim[PGLITE.name] ?? Number.NaN }
        : cost.aim;
    costs[name] = { ...cost, aim };
  }
  return costs;
}

/**
 * The example engine (`test/example/`) as the shared tests run it: on
 * PGlite, as PostgreSQL's first engine, with PostgreSQL's types, answers,
 * and costs there, since its SQL is PostgreSQL's.
 */
export const EXAMPLE: EngineDescriptor = {
  ...POSTGRES,
  id: "example",
  dialect: example,
  languages: [example],
  instances: [
    {
      name: "example",
      async open() {
        if (PGLITE === undefined) return { lacking: "PostgreSQL's descriptor names no engine." };
        const opened = await PGLITE.open();
        return isLacking(opened)
          ? opened
          : { ...opened, id: "example", name: "example", dialect: example, descriptor: EXAMPLE };
      },
    },
  ],
  differences: { ...POSTGRES.differences, costs: costsOnPglite() },
};

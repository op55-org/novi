import type { ParamKind, SqlParam } from "../src/index.ts";
import type { Engine } from "./engines/descriptor.ts";
import { isLacking } from "./engines/descriptor.ts";

/**
 * The shape of a statement's plan, read from each engine's own plan by its
 * descriptor (`EngineDescriptor.plan`): what the cost test holds, since
 * unlike a time it is the same on every run.
 *
 * - `scans`: the tables read, each read once.
 * - `states`: the aggregate states kept for each group; undefined where
 *   the plan says nothing of where an expression is computed.
 * - `perRow`: the checks for values ordinary tables do not hold (an
 *   infinity, a double past the range) found where the engine computes for
 *   each row: below the aggregate, or inside an aggregate's argument. They
 *   belong after aggregation, once for each group. Undefined as `states`.
 * - `narrowed`: the columns whose ranges choose what the engine reads, by
 *   name: an index's conditions or range reads, the filters a scan skips
 *   blocks of rows by.
 */
export interface PlanShape {
  scans: number;
  states?: number | undefined;
  perRow?: string[] | undefined;
  narrowed?: string[] | undefined;
}

/** A statement whose plan is read. */
export interface PlanRequest {
  text: string;
  params: readonly SqlParam[];
  kinds?: readonly ParamKind[];
}

/** The shape of `request`'s plan on `engine`; undefined where its plan is not read. */
export async function planShape(
  engine: Engine,
  request: PlanRequest,
): Promise<PlanShape | undefined> {
  const { plan } = engine.descriptor;
  return isLacking(plan) ? undefined : plan(engine, request);
}

/** The plan of `request` on `engine`: its text with `prefix` (`EXPLAIN`) before it. */
export const explain = (
  engine: Engine,
  request: PlanRequest,
  prefix: string,
): Promise<unknown[][]> => engine.raw(`${prefix} ${request.text}`, request.params, request.kinds);

/** The aggregates every engine's plan may name. */
export const AGGREGATES = ["sum", "count", "avg", "min", "max", "var_samp", "stddev_samp"];

/** The outermost calls in `text` of the functions `names`, each with its arguments: `sum(x + 1)`. */
export function callsIn(text: string, names: readonly string[]): string[] {
  const calls: string[] = [];
  const start = new RegExp(`\\b(?:${names.join("|")})\\s*\\(`, "gi");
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

/** The columns compared in `text`, by name: `facts.at >= $1` names `at`. */
export const compared = (text: string): string[] =>
  [...text.matchAll(/(\w+)"?\s*(?:>=|<=|<>|!=|=|<|>)/g)].map((match) => match[1] as string);

/** The text of `value` as a list of strings, wherever it holds strings. */
export const texts = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(texts)
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(texts)
        : [];

import { type Engine, engineSchema } from "@novi/core";
import served from "./engines.json" with { type: "json" };

/**
 * The engines a Novi server with the built-in drivers offers, as
 * `GET /api/v1/engines` lists them. `engines.json` is written from the
 * server's engine list by `pnpm fixtures`, and `pnpm fixtures:check` fails
 * when it is out of date, so these tests render the forms that exist,
 * including those of engines added later.
 */
export const ENGINES: Engine[] = engineSchema.array().parse(served);

/** One engine of the fixture by id. */
export function engine(id: string): Engine {
  const found = ENGINES.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`No engine ${id} in the fixture.`);
  return found;
}

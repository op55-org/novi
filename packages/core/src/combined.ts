import { z } from "zod";

/**
 * The cap on a question over several data sources: how many values (rows
 * times columns) all of one run's inputs may hand, together, to the step
 * that combines them. Past it the run is refused (`query-too-large`), never
 * cut: a join over part of an input would be a wrong answer shown as a
 * right one. `docs/architecture.md`, "Questions over several data sources",
 * says how it is counted.
 */

/** The cap where the server's operator sets none (`NOVI_COMBINE_MAX_VALUES`). */
export const COMBINED_VALUES_DEFAULT = 100_000;

/**
 * The most the operator may set the cap to: a server given more does not
 * start. Measured at it, two inputs of PostgreSQL or ClickHouse take 1.6 to
 * 2.3 s and 170 to 260 MB a run, about half a gigabyte for two at once.
 */
export const COMBINED_VALUES_CEILING = 5_000_000;

/** One input of a refused run: what it is called and how many of its values were counted. */
export const combinedInputSizeSchema = z.strictObject({
  /** As the question's sentence names it: its table's or saved question's display name. */
  name: z.string(),
  /** Its data source's name, where that is not the question's own; null otherwise. */
  source: z.string().nullable(),
  /** The values counted: all of them where it ended, at least this many where it was stopped. */
  values: z.number().int().min(0),
  /** Whether its statement ended, so `values` is its size, rather than being stopped. */
  ended: z.boolean(),
});
export type CombinedInputSize = z.infer<typeof combinedInputSizeSchema>;

/** The `details` of a `query-too-large` refusal: the cap, and every input of the run, in the question's order. */
export const combinedTooLargeSchema = z.strictObject({
  limit: z.number().int().min(1),
  inputs: z.array(combinedInputSizeSchema).min(1),
});
export type CombinedTooLarge = z.infer<typeof combinedTooLargeSchema>;

/**
 * The sentence a person reads for a `query-too-large` refusal: the input
 * that passes the cap alone (the largest, where several do), or else every
 * input with its size, since only together do they pass it; and what to
 * do. The server, the web app, and agents' tools say it in these words.
 */
export function combinedTooLargeMessage(details: CombinedTooLarge): string {
  const limit = count(details.limit);
  const largest = details.inputs.reduce((a, b) => (b.values > a.values ? b : a));
  if (largest.values > details.limit || details.inputs.length === 1) {
    return `${named(largest)} has more than ${limit} values to combine. Filter it, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.`;
  }
  const sizes = details.inputs.map(
    (input) => `${input.ended ? "" : "at least "}${count(input.values)}`,
  );
  return `${list(details.inputs.map(named))} have more than ${limit} values to combine together: ${list(sizes)}. Filter one of them, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.`;
}

const named = (input: CombinedInputSize) =>
  input.source === null ? input.name : `${input.name} from ${input.source}`;

const count = (value: number) => value.toLocaleString("en-US");

/** Words joined as a sentence lists them: "A and B", "A, B, and C". */
function list(words: readonly string[]): string {
  if (words.length <= 2) return words.join(" and ");
  return `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}

/**
 * Where an engine may judge text otherwise than the rules every engine
 * shares (R6 in `docs/architecture.md`: text ordered by code point, equal
 * character for character, its case mapped and folded by Unicode's simple
 * mappings). Each dialect declares its own. A filter of a question over
 * several data sources moves into an input only where neither the input's
 * engine nor the combining engine departs on what the filter reads, so the
 * answer never depends on where the filter ran.
 *
 * | Departure | The engine may |
 * | --- | --- |
 * | `text-order` | Order text by a collation of its own |
 * | `text-equality` | Find text equal that is not character for character (trailing spaces, case) |
 * | `case` | Map or fold case by tables of its own |
 */
export const TEXT_DEPARTURES = ["text-order", "text-equality", "case"] as const;
export type TextDeparture = (typeof TEXT_DEPARTURES)[number];

import { z } from "zod";

/**
 * Text Novi's own database can hold: one rule for all text that comes from
 * outside, applied where it is read (the router for every route's params,
 * query, and body; the registry of agents' tools for every tool's input),
 * so a contract says nothing of it and a new one has it.
 *
 * PostgreSQL's `text` and `jsonb` hold every character but one, and only
 * whole characters:
 *
 * | Text | In `text` | In `jsonb` |
 * | --- | --- | --- |
 * | The character U+0000 (NUL) | Refused | Refused |
 * | Half of a surrogate pair | Saved as U+FFFD, which is other text | Refused |
 * | Anything else: line breaks, control characters, blanks, unassigned characters | Kept as it is | Kept as it is |
 *
 * Text is saved as it was sent or refused, never made to fit. The rule is
 * for what comes in: nothing stored is held to it on its way out.
 */

/** Half of a surrogate pair standing alone: with `u`, a whole pair is one character of another class. */
const HALF = /\p{Cs}/u;

/** Whether the application database keeps `text` exactly as it is. */
export function isStorable(text: string): boolean {
  return !text.includes("\0") && !HALF.test(text);
}

/**
 * Others' words as a message of Novi's quotes them (an engine's error, a
 * service's), with U+FFFD for each character the database cannot hold: a
 * failure is told, and kept, whatever its words hold. For messages alone:
 * a value is saved as it is or refused.
 */
export function quotable(text: string): string {
  return text.replaceAll("\0", "\uFFFD").replace(/\p{Cs}/gu, "\uFFFD");
}

const refusal = (character: string) =>
  `This holds a character that cannot be saved: ${character}. Remove it, or type the text again.`;

/** Why text is refused, never repeating it; null when it is not. `nul` lets U+0000 through. */
function refusalOf(text: string, nul = false): string | null {
  if (!nul && text.includes("\0")) return refusal("the hidden character U+0000");
  return HALF.test(text) ? refusal("half of an emoji or of another character") : null;
}

/**
 * What becomes of text a schema reads, where that is not "Novi saves it":
 *
 * - `unsaved`: a request, or a part of one, nothing of which is saved (a
 *   run's). The names in it are still looked up in Novi's database.
 * - `source`: text a data source reads: a value it compares its own with
 *   (a filter's, a search's, a pivot's key), or a query in its language.
 *   Many engines hold U+0000 in text, so in an `unsaved` request it may
 *   hold one, and the engine or its driver answers for it. Saved, in a
 *   question or as a filter's default, it is held to the rule like any
 *   text. Half a character is refused everywhere: UTF-8 has no way to
 *   write one, so a driver sends another in its place or fails.
 * - `password`: a password Novi checks against its hash. It is never
 *   saved, and one that is wrong is told so, whatever it holds.
 */
export type TextUse = "unsaved" | "source" | "password";

const textUses = z.registry<{ use: TextUse }>();

/**
 * Marks a schema with what becomes of the text it reads; returns it. A
 * wrapper or a check added after (`.optional()`, `.max()`, `.describe()`)
 * keeps the mark; `.extend()` and `.omit()` make a schema without it.
 */
export function textUse<S extends z.ZodType>(use: TextUse, schema: S): S {
  textUses.add(schema, { use });
  return schema;
}

/** What of a schema leads to the schemas inside it. */
interface Inside {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  options?: readonly z.ZodType[];
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
}

/** A schema that may read a part of a request, and whether nothing of what holds it is saved. */
interface Reader {
  schema: z.ZodType | undefined;
  unsaved: boolean;
}

/** The schemas that read what is at `key` of what a schema of this definition reads, if it reads any. */
function under(def: Inside, key: string | number): z.ZodType | undefined {
  if (def.type === "array") return typeof key === "number" ? def.element : undefined;
  if (typeof key === "number") return undefined;
  if (def.type === "record") return def.valueType;
  return def.shape !== undefined && Object.hasOwn(def.shape, key) ? def.shape[key] : undefined;
}

/**
 * What `schema` says becomes of the text at `path`: a `password`, or a
 * `source`'s that is not saved; null for text held to the whole rule. It
 * goes down the path a key at a time, with every schema that may read what
 * is there (a union's options), each looked at once.
 */
function useAt(schema: z.ZodType | undefined, path: readonly (string | number)[]): TextUse | null {
  let readers: Reader[] = [{ schema, unsaved: false }];
  for (let depth = 0; readers.length > 0; depth++) {
    const key = path[depth];
    const next: Reader[] = [];
    const seen = new Set<z.ZodType>();
    for (let reader = readers.pop(); reader !== undefined; reader = readers.pop()) {
      const { schema: at } = reader;
      if (at === undefined || seen.has(at)) continue;
      seen.add(at);
      const use = textUses.get(at)?.use;
      if (use === "password" || (use === "source" && reader.unsaved)) return use;
      const unsaved = reader.unsaved || use === "unsaved";
      const def = at._zod.def as Inside;
      if (def.type === "object" || def.type === "record" || def.type === "array") {
        if (key !== undefined) next.push({ schema: under(def, key), unsaved });
        continue;
      }
      // A lazy schema makes its inner one once, here; a wrapper (optional, default) has it in its definition.
      const inside =
        def.type === "union"
          ? (def.options ?? [])
          : def.type === "pipe"
            ? [def.in, def.out]
            : [def.type === "lazy" ? (at as z.ZodLazy<z.ZodType>)._zod.innerType : def.innerType];
      for (const inner of inside) readers.push({ schema: inner, unsaved });
    }
    readers = next;
  }
  return null;
}

/** Text that is refused: where it is in what was sent, and why. The text itself is not repeated. */
export interface TextProblem {
  /** The place of the text; of the object, for one of its keys; of what holds it, past `DEEPEST`. */
  path: (string | number)[];
  message: string;
}

/** The most problems listed: they are shown beside fields, and one is enough to refuse. */
const LISTED = 20;

/**
 * The most keys in a path. No contract takes text so deep, so what is
 * deeper is held to the whole rule, and named by what holds it: a request
 * can nest as many times as it has characters, and a path is not to grow
 * with it.
 */
const DEEPEST = 512;

/** A part of a value, and the way back to the whole. */
interface Part {
  value: unknown;
  key: string | number;
  parent: Part | null;
  /** How many keys lead to it. */
  depth: number;
}

/** Whether a value can be, or hold, text that is refused: most of a request cannot, and is passed over. */
const matters = (value: unknown): boolean =>
  typeof value === "string" ? !isStorable(value) : typeof value === "object" && value !== null;

function pathOf(part: Part): (string | number)[] {
  const path: (string | number)[] = [];
  for (let at = part; at.parent !== null; at = at.parent) {
    if (at.depth <= DEEPEST) path.push(at.key);
  }
  return path.reverse();
}

/**
 * The text of a request the application database cannot hold (`isStorable`),
 * in the order it comes, keys of objects included; empty when all of it can
 * be saved. `value` is what was sent, before `schema` reads it, so nothing
 * a schema says of it can repeat it; `schema` tells which texts are not
 * saved (`TextUse`). It walks without recursion, so a value of any depth
 * can be judged.
 */
export function textProblems(value: unknown, schema?: z.ZodType): TextProblem[] {
  const problems: TextProblem[] = [];
  const parts: Part[] = [{ value, key: "", parent: null, depth: 0 }];
  while (problems.length < LISTED) {
    const part = parts.pop();
    if (part === undefined) break;
    const inside = { parent: part, depth: part.depth + 1 };
    if (typeof part.value === "string") {
      if (isStorable(part.value)) continue;
      const path = pathOf(part);
      const use = part.depth > DEEPEST ? null : useAt(schema, path);
      const message = use === "password" ? null : refusalOf(part.value, use === "source");
      if (message !== null) problems.push({ path, message });
      continue;
    }
    if (typeof part.value !== "object" || part.value === null) continue;
    const { value: held } = part;
    // Last first, so that the first is the next looked at.
    if (Array.isArray(held)) {
      for (let index = held.length - 1; index >= 0; index--) {
        if (matters(held[index])) parts.push({ value: held[index], key: index, ...inside });
      }
      continue;
    }
    const record = held as Record<string, unknown>;
    let refused: string | null = null;
    for (const key of Object.keys(record).reverse()) {
      const message = refusalOf(key);
      // What is under such a key is not looked into: its path would repeat the key.
      if (message !== null) refused = message;
      else if (matters(record[key])) parts.push({ value: record[key], key, ...inside });
    }
    if (refused !== null) problems.push({ path: pathOf(part), message: refused });
  }
  return problems;
}

/** What a request is told whose address does not hold text. */
const ADDRESS_NOT_TEXT = "The address holds text that is not UTF-8. Send it as UTF-8.";

/** Percent-encoded bytes, together: UTF-8 writes no part of a character as anything else. */
const ENCODED = /(?:%[0-9a-f]{2})+/gi;

/**
 * A part of an address with its percent-encoded bytes read as text; null
 * when they are not UTF-8. Every reader of an address asks this first:
 * decoders differ in what they make of such bytes (U+FFFD, the escapes as
 * written, an error), and none of it is what was sent. A percent sign that
 * begins no escape is itself, as browsers and the router read it.
 */
export function decodeAddress(part: string): string | null {
  let isText = true;
  const text = part.replace(ENCODED, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      isText = false;
      return "";
    }
  });
  return isText ? text : null;
}

/**
 * The first place of a request's address that does not hold text
 * (`decodeAddress`), or null. `pathname` and `search` are the address's as
 * sent, `route` the path of its contract, which names the path's
 * parameters.
 */
export function addressProblem(
  pathname: string,
  search: string,
  route: string,
): TextProblem | null {
  const named = route.split("/");
  for (const [index, segment] of pathname.split("/").entries()) {
    if (decodeAddress(segment) !== null) continue;
    const name = named[index];
    const path = name?.startsWith(":") ? ["params", name.slice(1)] : ["path"];
    return { path, message: ADDRESS_NOT_TEXT };
  }
  for (const pair of search.replace(/^\?/, "").split("&")) {
    if (decodeAddress(pair) !== null) continue;
    // A name that cannot be told is not: the query is.
    const name = decodeAddress(pair.split("=", 1)[0] ?? "") ?? "";
    const path = name === "" || !isStorable(name) ? ["query"] : ["query", name];
    return { path, message: ADDRESS_NOT_TEXT };
  }
  return null;
}

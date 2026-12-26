import type { RouteContract } from "@novi/core";
import * as core from "@novi/core";
import type { z } from "zod";

/**
 * Every place a contract takes text at, found by walking its schemas, so a
 * test that sends text to each of them covers a route or a field added
 * later without being told of it.
 */

/** Every route contract `core` exports, by name (`questionRoutes.create`). */
export function contracts(): [string, RouteContract][] {
  return Object.entries(core).flatMap(([group, routes]) =>
    group.endsWith("Routes") && typeof routes === "object" && routes !== null
      ? Object.entries(routes as Record<string, RouteContract>).map(
          ([name, route]): [string, RouteContract] => [`${group}.${name}`, route],
        )
      : [],
  );
}

/** A place in a request: keys of objects and positions in lists. A record's key is `any`. */
export type Place = readonly (string | number)[];

interface Inside {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  getter?: () => z.ZodType;
  options?: readonly z.ZodType[];
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  entries?: Record<string, string>;
}

/** The places `schema` takes text at, each once; a schema that holds itself is walked once a branch. */
export function textPlaces(schema: z.ZodType | undefined): Place[] {
  const found = new Map<string, Place>();
  const walk = (at: z.ZodType | undefined, place: Place, open: ReadonlySet<unknown>) => {
    if (at === undefined) return;
    const def = at._zod.def as Inside;
    switch (def.type) {
      case "string":
        found.set(place.join("."), place);
        return;
      case "object":
        for (const [key, field] of Object.entries(def.shape ?? {}))
          walk(field, [...place, key], open);
        return;
      case "array":
        return walk(def.element, [...place, 0], open);
      case "record":
        return walk(def.valueType, [...place, "any"], open);
      case "union":
        for (const option of def.options ?? []) walk(option, place, open);
        return;
      case "pipe":
        walk(def.in, place, open);
        return walk(def.out, place, open);
      case "lazy": {
        const inner = def.getter?.();
        if (inner === undefined || open.has(at)) return;
        return walk(inner, place, new Set([...open, at]));
      }
      default:
        return walk(def.innerType, place, open);
    }
  };
  walk(schema, [], new Set());
  return [...found.values()];
}

/** A request that holds `text` at `place` and nothing else. */
export function holding(place: Place, text: string): unknown {
  return place.reduceRight<unknown>(
    (inner, key) => (typeof key === "number" ? [inner] : { [key]: inner }),
    text,
  );
}

/** The values a field of an object takes when it is one of a few named ones; none for any other. */
export function choicesOf(schema: z.ZodType | undefined, field: string): string[] {
  const inside = (schema?._zod.def as Inside | undefined)?.shape?.[field];
  return Object.values((inside?._zod.def as Inside | undefined)?.entries ?? {});
}

import type { FunctionDef } from "@novi/query";
import type { VisualizationDefinition } from "@novi/viz";
import type { AnyTool } from "./agents/registry.ts";
import type { Channel } from "./channels/registry.ts";
import type { EngineDefinition } from "./engines.ts";
import type { SignInProvider } from "./identity/providers.ts";
import { StartError } from "./starting.ts";

/** What tells a part of one kind from the others: what it is called where a part is written, and it. */
interface Told<T> {
  label: string;
  of(part: T): string;
}

/** How a start speaks of parts of one kind, and tells them apart. */
export interface PartKind<T> {
  one: string;
  many: string;
  /** What is saved of a part, or written to call it. */
  key: Told<T>;
  /** What people know it by. */
  name: Told<T>;
}

/** The kinds of part a server is started with. */
export const PARTS = {
  engine: {
    one: "engine",
    many: "engines",
    key: { label: "id", of: ({ driver }) => driver.id },
    name: { label: "display name", of: ({ driver }) => driver.displayName },
  } satisfies PartKind<EngineDefinition>,
  function: {
    one: "function",
    many: "functions",
    key: { label: "name", of: ({ name }) => name },
    name: { label: "display name", of: ({ displayName }) => displayName },
  } satisfies PartKind<FunctionDef>,
  visualization: {
    one: "visualization",
    many: "visualizations",
    key: { label: "id", of: ({ id }) => id },
    name: { label: "name", of: ({ name }) => name },
  } satisfies PartKind<VisualizationDefinition>,
  tool: {
    one: "tool",
    many: "tools",
    key: { label: "name", of: ({ name }) => name },
    name: { label: "title", of: ({ title }) => title },
  } satisfies PartKind<AnyTool>,
  channel: {
    one: "channel",
    many: "channels",
    key: { label: "id", of: ({ id }) => id },
    name: { label: "name", of: ({ name }) => name },
  } satisfies PartKind<Channel>,
  signInProvider: {
    one: "sign-in provider",
    many: "sign-in providers",
    key: {
      label: "type",
      of: (provider) => (provider.shape === "redirect" ? provider.type : provider.id),
    },
    // One that recognizes requests is never shown to anybody.
    name: {
      label: "display name",
      of: (provider) => (provider.shape === "per-request" ? provider.id : provider.displayName),
    },
  } satisfies PartKind<SignInProvider>,
};

/** A name as two are compared: people do not tell them apart by case, or by blanks around them. */
const asRead = (name: string) => name.trim().toLowerCase();

/**
 * What a server offers of one kind, from the list a build starts it with:
 * each part once, however often that object is given. Refuses two parts
 * with one key or one name, `own`, Novi's list, included whether or not the
 * build gives it: what is saved for one would be read by the other, and
 * people could not choose. A part is Novi's own when it is one of the
 * objects in `own`, which Novi's lists hand out each time they are asked.
 */
export function offered<T extends object>(
  kind: PartKind<T>,
  given: readonly T[],
  own: readonly T[],
): T[] {
  const novis = new Set(own);
  const parts = new Set(given);
  for (const [told, by] of [
    [kind.key, kind.name],
    [kind.name, kind.key],
  ] as const) {
    const taken = new Map<string, T>();
    for (const part of new Set([...own, ...given])) {
      const name = asRead(told.of(part));
      const other = taken.get(name);
      if (other !== undefined) throw clash(kind, told, by, novis, other, part);
      taken.set(name, part);
    }
  }
  return [...parts];
}

/** Two parts told alike by `told`, each called by what it does not share with the other (`by`). */
function clash<T extends object>(
  kind: PartKind<T>,
  told: Told<T>,
  by: Told<T>,
  novis: ReadonlySet<T>,
  first: T,
  second: T,
): StartError {
  const name = `the ${told.label} “${told.of(second)}”`;
  const [one, other] = [`“${by.of(first)}”`, `“${by.of(second)}”`];
  // Novi's own come first, so where one of the two is Novi's, it is the first.
  const why = novis.has(second)
    ? `this build changed one of Novi's own ${kind.many}: ${one} and ${other} both have ${name}. Leave Novi's own as they are.`
    : novis.has(first)
      ? `the ${kind.one} ${other} this build adds has ${name}, which Novi's own ${one} has. Give it another.`
      : `this build adds two ${kind.many} with ${name}: ${one} and ${other}. Give one of them another.`;
  return new StartError(`Novi could not start: ${why} Nothing was changed.`);
}

import { isNovisOwn } from "@novi/core";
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
 * each part once, however often it is given. Refuses a part of the build's
 * that has the key or the name of one of Novi's own (`own`), whether or not
 * the list holds that one, and two parts with one key or one name: what is
 * saved for one would be read by the other, and people could not choose.
 */
export function offered<T extends object>(
  kind: PartKind<T>,
  given: readonly T[],
  own: readonly T[],
): T[] {
  const added = [...new Set(given)].filter((part) => !isNovisOwn(part));
  for (const [told, by] of [
    [kind.key, kind.name],
    [kind.name, kind.key],
  ] as const) {
    const taken = new Map(own.map((part) => [asRead(told.of(part)), { part, novis: true }]));
    for (const part of added) {
      const key = asRead(told.of(part));
      const other = taken.get(key);
      if (other !== undefined) {
        // Each is called by what it does not share with the other.
        throw new StartError(
          other.novis
            ? `Novi could not start: the ${kind.one} “${by.of(part)}” this build adds has the ${told.label} “${told.of(part)}”, which Novi's own “${by.of(other.part)}” has. Give it another. Nothing was changed.`
            : `Novi could not start: this build adds two ${kind.many} with the ${told.label} “${told.of(part)}”: “${by.of(other.part)}” and “${by.of(part)}”. Give one of them another. Nothing was changed.`,
        );
      }
      taken.set(key, { part, novis: false });
    }
  }
  // One given twice is the same one, and Novi's lists make their parts anew at each call.
  const parts = new Map<string, T>();
  for (const part of given) {
    if (!parts.has(kind.key.of(part))) parts.set(kind.key.of(part), part);
  }
  return [...parts.values()];
}

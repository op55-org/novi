import { NoviError } from "@novi/core";
import type { VizColumn } from "./columns.ts";
import {
  type Suitability,
  VISUALIZATION_GROUPS,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "./contracts.ts";
import type { ResultStats } from "./stats.ts";

/** A visualization with how well it fits a result, as the picker lists them. */
export interface RankedVisualization {
  definition: VisualizationDefinition;
  suitability: Suitability;
}

/**
 * The visualizations an app offers, by id. An instance, so tests and
 * plugins make their own; built-in ones are registered with the same call.
 */
export interface VisualizationRegistry {
  /** Adds a visualization; an id already taken is refused. */
  register(definition: VisualizationDefinition): void;
  get(id: string): VisualizationDefinition | undefined;
  /** Every visualization, in the order registered. */
  list(): VisualizationDefinition[];
  /**
   * Every visualization with its fit to a result: those that fit, best
   * first (ties in the picker's group order), then those that do not.
   */
  ranked(columns: readonly VizColumn[], stats: ResultStats): RankedVisualization[];
  /** A visualization's implementation, loaded once. Refuses an unknown id with `not-found`. */
  load(id: string): Promise<VisualizationImplementation>;
}

export function createVisualizationRegistry(
  definitions: Iterable<VisualizationDefinition> = [],
): VisualizationRegistry {
  const byId = new Map<string, VisualizationDefinition>();
  const loading = new Map<string, Promise<VisualizationImplementation>>();

  const registry: VisualizationRegistry = {
    register(definition) {
      if (definition.id === "auto") {
        throw new NoviError(
          "invalid-request",
          'The id "auto" means "choose for me" and cannot name a visualization.',
        );
      }
      if (byId.has(definition.id)) {
        throw new NoviError(
          "conflict",
          `A visualization with the id "${definition.id}" is already registered.`,
        );
      }
      byId.set(definition.id, definition);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    ranked(columns, stats) {
      const order = (definition: VisualizationDefinition) =>
        VISUALIZATION_GROUPS.indexOf(definition.group);
      return [...byId.values()]
        .map((definition, index) => ({
          definition,
          index,
          suitability: definition.suitability(columns, stats),
        }))
        .sort((a, b) => {
          if (a.suitability.fits !== b.suitability.fits) return a.suitability.fits ? -1 : 1;
          if (
            a.suitability.fits &&
            b.suitability.fits &&
            a.suitability.score !== b.suitability.score
          ) {
            return b.suitability.score - a.suitability.score;
          }
          return order(a.definition) - order(b.definition) || a.index - b.index;
        })
        .map(({ definition, suitability }) => ({ definition, suitability }));
    },
    load(id) {
      const definition = byId.get(id);
      if (!definition) {
        return Promise.reject(
          new NoviError("not-found", `There is no visualization "${id}" in this version of Novi.`),
        );
      }
      let pending = loading.get(id);
      if (!pending) {
        pending = definition.load();
        // A failed load is tried again next time.
        pending.catch(() => loading.delete(id));
        loading.set(id, pending);
      }
      return pending;
    },
  };
  for (const definition of definitions) registry.register(definition);
  return registry;
}

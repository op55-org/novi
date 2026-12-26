import { NoviError } from "@novi/core";
import type { VizColumn } from "./columns.ts";
import {
  type Suitability,
  VISUALIZATION_GROUPS,
  type VisualizationDefinition,
  type VisualizationGroup,
  type VisualizationImplementation,
} from "./contracts.ts";
import type { ResultStats } from "./stats.ts";

/**
 * How a definition says it fits a result. One that throws does not fit: all
 * are asked before any is chosen, so it takes only itself out.
 */
function fitOf(
  definition: VisualizationDefinition,
  columns: readonly VizColumn[],
  stats: ResultStats,
): Suitability {
  try {
    return definition.suitability(columns, stats);
  } catch {
    return { fits: false, reason: "It could not check whether it fits these results." };
  }
}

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
   * The groups the visualizations are in, in the picker's order: the
   * built-in groups first, then groups definitions brought, in the order
   * they were first registered.
   */
  groups(): VisualizationGroup[];
  /**
   * Every visualization with its fit to a result: those that fit, best
   * first (ties in the picker's group order), then those that do not, one
   * that cannot say among them.
   */
  ranked(columns: readonly VizColumn[], stats: ResultStats): RankedVisualization[];
  /**
   * The visualization "automatic" draws a result as: of those that fit,
   * the one asking most strongly to draw it (`Suitability.automatic`), ties
   * in the order `ranked` lists them; where none asks, the best fit; where
   * none fits, the first ranked. Undefined only for an empty registry.
   */
  automatic(columns: readonly VizColumn[], stats: ResultStats): string | undefined;
  /** A visualization's implementation, loaded once. Refuses an unknown id with `not-found`. */
  load(id: string): Promise<VisualizationImplementation>;
}

/**
 * A registry holding `definitions`, each once however often it is given,
 * which a page or a test can add to with `register`.
 */
export function createVisualizationRegistry(
  definitions: Iterable<VisualizationDefinition> = [],
): VisualizationRegistry {
  const byId = new Map<string, VisualizationDefinition>();
  const loading = new Map<string, Promise<VisualizationImplementation>>();
  // Groups by id in the picker's order: the built-in ones, then new ones as they come.
  const groups = new Map<string, VisualizationGroup>(
    VISUALIZATION_GROUPS.map((group) => [group.id, group]),
  );
  const groupOrder = (definition: VisualizationDefinition) =>
    [...groups.keys()].indexOf(definition.group.id);

  const registry: VisualizationRegistry = {
    register(definition) {
      if (definition.id === "auto") {
        throw new NoviError(
          "invalid-request",
          'The id "auto" means "choose for me" and cannot name a visualization.',
        );
      }
      const other = byId.get(definition.id);
      if (other !== undefined) {
        throw new NoviError(
          "conflict",
          `A visualization with the id "${definition.id}" is already registered: “${other.name}”. Give “${definition.name}” another.`,
        );
      }
      byId.set(definition.id, definition);
      // A group is named by its first definition; a built-in group keeps its own label.
      if (!groups.has(definition.group.id)) groups.set(definition.group.id, definition.group);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    groups() {
      const used = new Set([...byId.values()].map((definition) => definition.group.id));
      return [...groups.values()].filter((group) => used.has(group.id));
    },
    ranked(columns, stats) {
      return [...byId.values()]
        .map((definition, index) => ({
          definition,
          index,
          suitability: fitOf(definition, columns, stats),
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
          return groupOrder(a.definition) - groupOrder(b.definition) || a.index - b.index;
        })
        .map(({ definition, suitability }) => ({ definition, suitability }));
    },
    automatic(columns, stats) {
      const ranked = registry.ranked(columns, stats);
      let chosen: RankedVisualization | undefined;
      let strongest = 0;
      for (const entry of ranked) {
        const strength = entry.suitability.fits ? (entry.suitability.automatic ?? 0) : 0;
        if (strength > strongest) {
          chosen = entry;
          strongest = strength;
        }
      }
      chosen ??= ranked.find((entry) => entry.suitability.fits) ?? ranked[0];
      return chosen?.definition.id;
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
        // One that throws at once has failed to load, as one whose promise is refused.
        pending = (async () => definition.load())();
        // A failed load is tried again next time.
        pending.catch(() => loading.delete(id));
        loading.set(id, pending);
      }
      return pending;
    },
  };
  for (const definition of new Set(definitions)) registry.register(definition);
  return registry;
}

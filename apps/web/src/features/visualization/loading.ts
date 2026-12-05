import type { ResultSet } from "@novi/core";
import {
  type ResultStats,
  resultStats,
  type VisualizationImplementation,
  type VisualizationRegistry,
} from "@novi/viz";
import { useEffect, useReducer } from "react";

/**
 * What is loaded or computed once and kept outside React state: a
 * result's statistics (by result), a visualization's implementation (by
 * registry and id), and the module that draws, which holds Herceg and is
 * loaded when a result is first drawn.
 */

const stats = new WeakMap<ResultSet, ResultStats>();

/** A result's statistics, computed once per result object (one pass over each column). */
export function statsOf(result: ResultSet): ResultStats {
  let found = stats.get(result);
  if (found === undefined) {
    found = resultStats(result);
    stats.set(result, found);
  }
  return found;
}

/** Something loaded on demand, as a component reads it. */
export type Loaded<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "failed"; error: unknown; retry: () => void };

type Entry<T> =
  | { status: "loading"; promise: Promise<T> }
  | { status: "ready"; value: T }
  | { status: "failed"; error: unknown };

/** Starts loading `key` into `cache`, unless it is loading or loaded; a failed load starts again. */
function start<T>(cache: Map<string, Entry<T>>, key: string, load: () => Promise<T>): Entry<T> {
  const current = cache.get(key);
  if (current !== undefined && current.status !== "failed") return current;
  const promise = load();
  const entry: Entry<T> = { status: "loading", promise };
  cache.set(key, entry);
  promise.then(
    (value) => cache.set(key, { status: "ready", value }),
    (error: unknown) => cache.set(key, { status: "failed", error }),
  );
  return entry;
}

/** What an entry has settled to, once it has. */
function settled<T>(entry: Entry<T>): Promise<unknown> {
  return entry.status === "loading" ? entry.promise.catch(() => undefined) : Promise.resolve();
}

/** Loads `key` once into `cache`, and re-renders the component when it settles. */
function useLoaded<T>(
  cache: Map<string, Entry<T>>,
  key: string | null,
  load: () => Promise<T>,
): Loaded<T> {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const entry = key === null ? undefined : cache.get(key);

  // `load` is the same function for a key: the key alone says what to load.
  useEffect(() => {
    if (key === null) return;
    const current = entry?.status === "failed" ? entry : start(cache, key, load);
    if (current.status !== "loading") return;
    let live = true;
    settled(current).then(() => live && rerender());
    return () => {
      live = false;
    };
  }, [cache, key, entry]);

  if (key === null || entry === undefined || entry.status === "loading") {
    return { status: "loading" };
  }
  if (entry.status === "failed") {
    return {
      status: "failed",
      error: entry.error,
      retry: () => {
        start(cache, key, load);
        rerender();
      },
    };
  }
  return entry;
}

const implementations = new WeakMap<
  VisualizationRegistry,
  Map<string, Entry<VisualizationImplementation>>
>();

function implementationsOf(
  registry: VisualizationRegistry,
): Map<string, Entry<VisualizationImplementation>> {
  let cache = implementations.get(registry);
  if (cache === undefined) {
    cache = new Map();
    implementations.set(registry, cache);
  }
  return cache;
}

/** A visualization's implementation, loaded when first asked for; `null` asks for none. */
export function useImplementation(
  registry: VisualizationRegistry,
  type: string | null,
): Loaded<VisualizationImplementation> {
  return useLoaded(implementationsOf(registry), type, () => registry.load(type ?? ""));
}

/** The module that draws: Herceg, its React components, and Novi's views over them. */
export type DrawingModule = typeof import("./drawing/index.tsx");

const drawingModule = new Map<string, Entry<DrawingModule>>();
const loadDrawing = () => import("./drawing/index.tsx");

/** The drawing module, loaded the first time a result is drawn. */
export function useDrawingModule(): Loaded<DrawingModule> {
  return useLoaded(drawingModule, "drawing", loadDrawing);
}

/**
 * Starts loading the drawing code ahead of need (a page that will draw
 * soon), and a visualization's implementation with it where a registry and
 * a type are given; settles once both have loaded or failed.
 */
export async function preloadDrawing(
  registry?: VisualizationRegistry,
  type?: string,
): Promise<void> {
  const loads = [settled(start(drawingModule, "drawing", loadDrawing))];
  if (registry !== undefined && type !== undefined && type !== "auto") {
    loads.push(settled(start(implementationsOf(registry), type, () => registry.load(type))));
  }
  await Promise.all(loads);
}

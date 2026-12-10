import type { VisualizationDefinition, VisualizationExample } from "@novi/viz";
import { useEffect, useState } from "react";

/** A visualization's example as the gallery reads it: loading, loaded, or none brought. */
export type ExampleState =
  | { status: "loading" }
  | { status: "ready"; example: VisualizationExample }
  | { status: "none" };

/** Examples by definition, each loaded once and kept outside React. */
const examples = new WeakMap<VisualizationDefinition, Promise<VisualizationExample | null>>();

/** A definition's example, loaded once; null where it brings none. */
export function exampleOf(
  definition: VisualizationDefinition,
): Promise<VisualizationExample | null> {
  let found = examples.get(definition);
  if (found === undefined) {
    found = definition.example?.() ?? Promise.resolve(null);
    examples.set(definition, found);
  }
  return found;
}

/** The example a visualization brings (`VisualizationDefinition.example`), loaded when first shown. */
export function useExample(definition: VisualizationDefinition): ExampleState {
  const [state, setState] = useState<ExampleState>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    exampleOf(definition).then(
      (example) => {
        if (live) setState(example === null ? { status: "none" } : { status: "ready", example });
      },
      () => {
        if (live) setState({ status: "none" });
      },
    );
    return () => {
      live = false;
    };
  }, [definition]);
  return state;
}

import type { VisualizationRegistry } from "@novi/viz";
import { createContext, type ReactNode, useContext } from "react";

const RegistryContext = createContext<VisualizationRegistry | null>(null);

/**
 * Gives the visualizations an app offers to everything under it: the
 * picker, the settings panel, and every `Visualization`. Render once at
 * the app's root; tests and the gallery render their own.
 */
export function VisualizationRegistryProvider({
  registry,
  children,
}: {
  registry: VisualizationRegistry;
  children: ReactNode;
}) {
  return <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>;
}

/** The registry the nearest provider gives; throws outside one, which is a mistake in the code. */
export function useVisualizationRegistry(): VisualizationRegistry {
  const registry = useContext(RegistryContext);
  if (registry === null) {
    throw new Error(
      "A visualization was rendered outside a VisualizationRegistryProvider. Render one at the app's root.",
    );
  }
  return registry;
}

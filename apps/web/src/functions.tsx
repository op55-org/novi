import { builtinFunctions, type FunctionRegistry } from "@novi/query";
import { createContext, type ReactNode, useContext } from "react";

const Functions = createContext<FunctionRegistry>(builtinFunctions());

/**
 * Gives the functions questions may call to everything under it, which
 * offers, reads, and names them from the registry alone. The app renders one
 * at its root (`createNoviApp`); without one they are Novi's own.
 */
export function FunctionRegistryProvider({
  registry,
  children,
}: {
  registry: FunctionRegistry;
  children: ReactNode;
}) {
  return <Functions.Provider value={registry}>{children}</Functions.Provider>;
}

/** The functions the app knows: passed with every call of `@novi/query` that reads an expression. */
export function useFunctions(): FunctionRegistry {
  return useContext(Functions);
}

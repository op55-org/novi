import { builtinEngines } from "./engines.ts";
import { startNovi } from "./start.ts";

/**
 * Novi's entry point: the server with the engines Novi ships. See
 * `start.ts` for the commands, and for starting it with more engines.
 */
await startNovi({ engines: builtinEngines() });

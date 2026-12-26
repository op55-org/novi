import { builtinEngines } from "./engines.ts";
import { startNovi } from "./start.ts";

/**
 * Novi's entry point: the server with what Novi ships. See `start.ts` for
 * the commands, and for starting it with parts of one's own.
 */
await startNovi({ engines: builtinEngines() });

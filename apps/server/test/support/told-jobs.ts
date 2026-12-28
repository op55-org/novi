import { builtinEngines } from "../../src/engines.ts";
import { startNovi } from "../../src/start.ts";

/**
 * Novi as it ships, but that it looks for background work by itself only as
 * it starts: work queued later runs because the server was told of it.
 */
await startNovi({ engines: builtinEngines(), jobPollMs: 2 ** 31 - 1 });

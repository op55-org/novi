import { builtinEngines } from "../../src/engines.ts";
import { startNovi } from "../../src/start.ts";

/** Novi as it ships, but for how soon it looks for background work, so a test need not wait for it. */
await startNovi({ engines: builtinEngines(), jobPollMs: 250 });

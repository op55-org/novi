/**
 * The server for a build of Novi with engines of its own (`docs/extending.md`,
 * "Adding a data source engine"): start it with Novi's engines and more.
 * Supported, as `@novi/connectors`' building blocks for drivers are.
 */
export { builtinEngines, type EngineDefinition, syncedEngine } from "./engines.ts";
export { type StartOptions, startNovi } from "./start.ts";

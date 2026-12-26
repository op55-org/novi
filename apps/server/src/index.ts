/**
 * The server for a build of Novi with parts of its own (docs/extending.md,
 * "A build of one's own"): `startNovi` starts it with Novi's engines,
 * functions, charts, tools, channels, and sign-in providers, and more.
 * Supported, as `@novi/connectors`' building blocks for drivers are;
 * everything else in this package may change without notice.
 */

// Tools for agents.
export { builtinTools } from "./agents/builtin.ts";
export { defineTool, refuse } from "./agents/registry.ts";
export { runForCall } from "./agents/runs.ts";
// Channels for reports. Their connections go through `outboundSocket` or `sendOutbound` of `@novi/connectors`.
export { builtinChannels, type Channel, type ChannelRules } from "./channels/registry.ts";
// Engines. A driver is written with `@novi/connectors`, a dialect and a function with `@novi/sql`.
export { builtinEngines, type EngineDefinition, syncedEngine } from "./engines.ts";
// Sign-in providers.
export { builtinSignInProviders } from "./identity/builtin.ts";
export { outboundFor } from "./identity/outbound.ts";
export {
  type CredentialsProvider,
  type PerRequestProvider,
  type ProviderConfig,
  type RedirectProvider,
  SignInError,
} from "./identity/providers.ts";
// Starting.
export { type StartOptions, startNovi } from "./start.ts";
// What a channel is given to send, and how it reads the text.
export type { Report } from "./subscriptions/message.ts";
export { messageText } from "./subscriptions/text.ts";

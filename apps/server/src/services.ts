import type { SyncedKindRegistry } from "@novi/connectors";
import type { AppDocuments } from "./agents/authorization/documents.ts";
import type { ToolRegistry } from "./agents/registry.ts";
import type { ChannelRegistry } from "./channels/registry.ts";
import type { Config } from "./config.ts";
import type { ConnectionManager } from "./datasources/connections.ts";
import type { Database, Readiness } from "./db/database.ts";
import type { SchemaWatch } from "./db/schema-watch.ts";
import type { EngineRegistry } from "./engines.ts";
import type { SignInRegistry } from "./identity/providers.ts";
import type { Subject } from "./identity/subject.ts";
import type { JobQueue } from "./jobs/queue.ts";
import type { Membership } from "./jobs/servers.ts";
import type { Pipeline } from "./pipeline/pipeline.ts";
import type { Clock } from "./platform/clock.ts";
import type { Logger } from "./platform/logger.ts";
import type { PasswordHasher } from "./platform/passwords.ts";
import type { SecretBox } from "./platform/secret-box.ts";
import type { DrawingLimits } from "./subscriptions/pictures.ts";

/**
 * What the server's modules share: built once by `createApp` and passed to
 * every service function. Nothing here is a module-level singleton, so tests
 * build their own.
 */
export interface Services {
  config: Config;
  db: Database;
  clock: Clock;
  logger: Logger;
  secrets: SecretBox;
  passwords: PasswordHasher;
  /** The engines data sources may use: each one's driver and, for SQL, its dialect. */
  engines: EngineRegistry;
  /** The kinds of synced source among them (each also an engine), by id. */
  syncedKinds: SyncedKindRegistry;
  connections: ConnectionManager;
  /** What every query run shares: limits, places at data sources, the result cache, hooks. */
  pipeline: Pipeline;
  jobs: JobQueue;
  /** This server among the others on its database; null for a server alone (embedded mode). */
  membership: Membership | null;
  signIn: SignInRegistry;
  channels: ChannelRegistry;
  /** The tools agents may call (`agents/registry.ts`): `builtinTools()`, and any a build adds. */
  tools: ToolRegistry;
  /** The documents apps that connect by signing in are identified by, read and kept a while. */
  appDocuments: AppDocuments;
  /** The module that lists the visualizations reports are drawn with (`subscriptions/visualizations.ts`). */
  visualizations: URL;
  /** How long a report waits for the thread that draws its charts. */
  drawing: DrawingLimits;
  /** Whether the database answers and has this release's schema. */
  ready: () => Promise<Readiness>;
  /** Whether a newer release has upgraded the database, as last looked; requests are refused while so. */
  schema: SchemaWatch;
  /** Check every response against its route's contract; on in tests. */
  validateResponses: boolean;
}

/** Where a request came from, for sessions and audit events. */
export interface RequestInfo {
  requestId: string;
  /** The client's address: the peer's, or a trusted proxy's forwarded one. */
  ipAddress: string | null;
  userAgent: string | null;
}

/** Who is acting, and from which request (null for scheduled work). */
export interface Actor {
  subject: Subject;
  request: RequestInfo | null;
}

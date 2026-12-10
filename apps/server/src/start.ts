import { type ServerType, serve } from "@hono/node-server";
import { createConnectContext } from "@novi/connectors";
import { NoviError } from "@novi/core";
import { createApp } from "./app.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import type { ConnectContextFactory } from "./datasources/connections.ts";
import { ensureSampleDatasource } from "./datasources/sample.ts";
import { SchemaError } from "./db/database.ts";
import type { EngineDefinition } from "./engines.ts";
import { DEFAULT_WEB_DIST } from "./http/web.ts";
import { ensureSetupLink, recoveryLink } from "./identity/accounts.ts";
import { DataDirectoryError } from "./platform/data-dir.ts";
import { createLogger, type Logger } from "./platform/logger.ts";
import { createSecretBox } from "./platform/secret-box.ts";
import { openRuntime } from "./runtime.ts";

/**
 * Starting the server: the commands of `main.ts`, for any set of engines.
 * Novi's own entry point starts it with the built-in engines; a build that
 * adds engines of its own calls `startNovi` with those too:
 *
 * ```ts
 * import { builtinEngines } from "./engines.ts";
 * import { startNovi } from "./start.ts";
 * await startNovi({ engines: [...builtinEngines(), myEngine] });
 * ```
 *
 * ```sh
 * node src/main.ts                       # serve (the default)
 * node src/main.ts migrate               # apply migrations and exit
 * node src/main.ts recovery-link <email> # print a password reset link for a locked-out person
 * ```
 */

/** What the server starts with. */
export interface StartOptions {
  /** The engines data sources may use, in the order the admin screen lists them. */
  engines: readonly EngineDefinition[];
}

/**
 * What drivers may reach: the hosts in `NOVI_ALLOWED_HOSTS`, and files under
 * the data directory's `files` folder and the folders in `NOVI_FILE_ROOTS`,
 * never the rest of the data directory.
 */
const connectContextOf =
  (config: Config): ConnectContextFactory =>
  ({ sourceTimeZone, session }) =>
    createConnectContext({
      allowedHosts: config.allowedHosts,
      fileRoots: [config.filesDir, ...config.fileRoots],
      deniedDirectories: [config.dataDir],
      sourceTimeZone,
      session,
    });

async function runServer(
  config: Config,
  logger: Logger,
  engines: readonly EngineDefinition[],
): Promise<void> {
  const runtime = await openRuntime(config, logger);
  logger.info(`Novi is starting. ${runtime.description}`, { mode: config.mode });
  try {
    // Before any job or request: a database this release does not match is never written to.
    await runtime.database.migrate();
    const schema = await runtime.database.ready();
    if (!schema.ok) throw new SchemaError(schema.reason);
  } catch (error) {
    await runtime.close();
    throw error;
  }

  // Servers on one PostgreSQL database share query work; one in embedded mode is alone.
  const signals = runtime.database.mode === "postgres" ? runtime.database.signals(logger) : null;
  const novi = createApp({
    config,
    db: runtime.database.db,
    ready: runtime.database.ready,
    engines,
    connectContext: connectContextOf(config),
    logger,
    secrets: createSecretBox(runtime.secretKeys),
    webDist: DEFAULT_WEB_DIST,
    cluster: signals === null ? null : { signals, heartbeat: runtime.database.heartbeat },
  });
  await novi.start();
  try {
    await ensureSampleDatasource(novi.services);
  } catch (error) {
    // The sample is a welcome, not a need: a server that cannot add it still serves.
    logger.warn("Novi could not add the sample data source.", { error });
  }
  novi.services.jobs.start();

  const setupUrl = await ensureSetupLink(novi.services);
  if (setupUrl) {
    // A warning, so that it is still printed when the log level hides ordinary lines:
    // the link is the only way into a new installation.
    logger.warn(
      "Novi is not set up yet. Open the setup link to create the first administrator; it works once.",
      { setupUrl },
    );
  }

  const server = serve(
    { fetch: novi.app.fetch, port: config.port, hostname: config.host },
    (info) =>
      logger.info(
        `Novi is listening on ${config.host}:${info.port}; people open ${config.site.origin}.`,
      ),
  );

  let stopping = false;
  const stop = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    const began = performance.now();
    logger.info("Novi is stopping.", { signal, notReadyMs: config.stopNotReadyMs });
    setTimeout(() => {
      logger.error("Stopping took too long; Novi ends now.");
      end(signal);
    }, config.stopNotReadyMs + STOP_MS).unref();
    // 0. Not ready at once, and still serving for a while, so a load balancer sends people
    // to the other servers before this one refuses them.
    novi.unready();
    if (config.stopNotReadyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.stopNotReadyMs));
    }
    // 1. Runs and downloads are cancelled, so their streams end; new ones are refused.
    novi.cancel();
    // 2. No new connections; open ones close as their streams end, idle ones at once.
    await closeListener(server, CLOSE_LISTENER_MS);
    // 3. What it holds for the other servers: its claims, its places once its statements
    // have ended, and its row.
    await novi.close();
    await signals?.close();
    await runtime.close();
    logger.info("Novi stopped.", { durationMs: Math.round(performance.now() - began) });
    if (novi.services.pipeline.stops.open > 0) {
      logger.warn(
        "A statement Novi stopped had not ended in its data source's engine; Novi ends without waiting for it.",
        { statements: novi.services.pipeline.stops.open },
      );
      end(signal);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

/**
 * The longest stopping takes once the server stops serving (after
 * `stopNotReadyMs` from the signal): past it the process ends whatever is left.
 */
export const STOP_MS = 8_000;
/** How long open connections have to end once their runs are cancelled, before they are closed. */
const CLOSE_LISTENER_MS = 2_000;

/**
 * Stops accepting connections, closes each one as soon as it is idle (its
 * stream ended), and closes those still open after `waitMs`.
 */
async function closeListener(server: ServerType, waitMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  const closeIdle = () => {
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  };
  closeIdle();
  const idle = setInterval(closeIdle, 20);
  const late = await Promise.race([
    closed.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), waitMs).unref()),
  ]);
  clearInterval(idle);
  if (late && "closeAllConnections" in server) {
    server.closeAllConnections();
    await closed;
  }
}

/**
 * Ends the process as the signal that stopped it would have. Exiting
 * normally waits for every thread to finish its step, and a driver's
 * thread inside a long native step (SQLite has no way to be interrupted
 * from outside) would keep the process alive; the signal ends it with
 * every thread.
 */
function end(signal: NodeJS.Signals): never {
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // The signal is delivered at once; this is not reached.
  process.exit(1);
}

async function runMigrations(config: Config, logger: Logger): Promise<void> {
  const runtime = await openRuntime(config, logger);
  try {
    await runtime.database.migrate();
    logger.info("Migrations are applied.", { mode: config.mode });
  } finally {
    await runtime.close();
  }
}

async function printRecoveryLink(
  config: Config,
  logger: Logger,
  engines: readonly EngineDefinition[],
  email: string | undefined,
) {
  if (!email) throw new Error("Give the person's email: recovery-link <email>.");
  const runtime = await openRuntime(config, logger);
  try {
    await runtime.database.migrate();
    const novi = createApp({
      config,
      db: runtime.database.db,
      ready: runtime.database.ready,
      engines,
      connectContext: connectContextOf(config),
      logger,
      secrets: createSecretBox(runtime.secretKeys),
    });
    const link = await recoveryLink(novi.services, email);
    process.stdout.write(
      `Open this link within an hour to choose a new password for ${email}:\n${link.url}\n`,
    );
  } finally {
    await runtime.close();
  }
}

/** Runs the command in `process.argv` (serving by default) with `options.engines`. */
export async function startNovi(options: StartOptions): Promise<void> {
  const [command = "serve", ...args] = process.argv.slice(2);
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof ConfigError ? error.message : String(error)}\n`);
    process.exit(1);
  }
  const logger = createLogger({ level: config.logLevel });
  try {
    if (command === "serve") await runServer(config, logger, options.engines);
    else if (command === "migrate") await runMigrations(config, logger);
    else if (command === "recovery-link") {
      await printRecoveryLink(config, logger, options.engines, args[0]);
    } else {
      process.stderr.write(
        `Unknown command "${command}". Commands: serve (the default), migrate, recovery-link <email>.\n`,
      );
      process.exit(2);
    }
  } catch (error) {
    if (
      error instanceof DataDirectoryError ||
      error instanceof SchemaError ||
      error instanceof NoviError
    ) {
      logger.error(error.message);
    } else {
      logger.error("Novi could not start.", { error });
    }
    process.exit(1);
  }
}

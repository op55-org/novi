import { serve } from "@hono/node-server";
import { NoviError } from "@novi/core";
import { createApp } from "./app.ts";
import { type Config, ConfigError, loadConfig } from "./config.ts";
import type { ConnectContextFactory } from "./datasources/connections.ts";
import { createDriverRegistry } from "./datasources/driver-registry.ts";
import { DEFAULT_WEB_DIST } from "./http/web.ts";
import { ensureSetupLink, recoveryLink } from "./identity/accounts.ts";
import { DataDirectoryError } from "./platform/data-dir.ts";
import { createLogger, type Logger } from "./platform/logger.ts";
import { createSecretBox } from "./platform/secret-box.ts";
import { openRuntime } from "./runtime.ts";

/**
 * The server's entry point.
 *
 * ```sh
 * node src/main.ts                       # serve (the default)
 * node src/main.ts migrate               # apply migrations and exit
 * node src/main.ts recovery-link <email> # print a password reset link for a locked-out person
 * ```
 */

/**
 * What drivers may reach. The connectors package will provide the real
 * implementation (`createConnectContext`, with the host and file rules of
 * `NOVI_ALLOWED_HOSTS` and `NOVI_FILE_ROOTS`); until it does, connections
 * are refused rather than allowed without those rules.
 */
const refusingConnectContext: ConnectContextFactory = ({ sourceTimeZone }) => ({
  resolveHost: async () => {
    throw new NoviError("unsupported", "This build cannot connect to data sources yet.");
  },
  resolveFile: async () => {
    throw new NoviError("unsupported", "This build cannot open data source files yet.");
  },
  sourceTimeZone,
});

async function runServer(config: Config, logger: Logger): Promise<void> {
  const runtime = await openRuntime(config, logger);
  logger.info(`Novi is starting. ${runtime.description}`, { mode: config.mode });
  await runtime.database.migrate();

  const novi = createApp({
    config,
    db: runtime.database.db,
    ready: runtime.database.ready,
    drivers: createDriverRegistry(),
    connectContext: refusingConnectContext,
    logger,
    secrets: createSecretBox(runtime.secretKeys),
    webDist: DEFAULT_WEB_DIST,
  });
  novi.services.jobs.start();

  const setupUrl = await ensureSetupLink(novi.services);
  if (setupUrl) {
    logger.info(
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
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("Novi is stopping.", { signal });
    setTimeout(() => {
      logger.error("Stopping took too long; exiting.");
      process.exit(1);
    }, 15_000).unref();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await novi.close();
    await runtime.close();
    logger.info("Novi stopped.");
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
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

async function printRecoveryLink(config: Config, logger: Logger, email: string | undefined) {
  if (!email) throw new Error("Give the person's email: recovery-link <email>.");
  const runtime = await openRuntime(config, logger);
  try {
    await runtime.database.migrate();
    const novi = createApp({
      config,
      db: runtime.database.db,
      ready: runtime.database.ready,
      drivers: createDriverRegistry(),
      connectContext: refusingConnectContext,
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

async function main(): Promise<void> {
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
    if (command === "serve") await runServer(config, logger);
    else if (command === "migrate") await runMigrations(config, logger);
    else if (command === "recovery-link") await printRecoveryLink(config, logger, args[0]);
    else {
      process.stderr.write(
        `Unknown command "${command}". Commands: serve (the default), migrate, recovery-link <email>.\n`,
      );
      process.exit(2);
    }
  } catch (error) {
    if (error instanceof DataDirectoryError || error instanceof NoviError) {
      logger.error(error.message);
    } else {
      logger.error("Novi could not start.", { error });
    }
    process.exit(1);
  }
}

await main();

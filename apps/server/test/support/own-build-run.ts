import { type ChildProcess, spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { join } from "node:path";

/**
 * Runs the build of one's own (`own-build/`) as its operator would, with
 * the badge desk its sign-in provider sends people to: for its test, and
 * for the walkthrough of it in a browser (`own-build-serve.ts`).
 */

/** How long the build may take to listen, in milliseconds. */
const START_TIMEOUT_MS = 60_000;
/** How long it may take to end by itself once told to, in milliseconds. */
const STOP_TIMEOUT_MS = 15_000;

export const portOf = (server: Server) => (server.address() as AddressInfo).port;
export const listening = (server: Server) =>
  new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

/** A port of the loopback address nothing listens on at the moment of asking. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await listening(probe);
  const port = portOf(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Starts the badge desk's stand-in: whoever comes to it shows the one badge it knows. */
export async function startDesk(key: string): Promise<{ address: string; close: () => void }> {
  /** The attempt each slip was given in. */
  const slips = new Map<string, string>();
  const desk = createHttpServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://desk");
    if (pathname === "/show") {
      const slip = `slip-${slips.size + 1}`;
      slips.set(slip, searchParams.get("state") ?? "");
      const back = new URL(searchParams.get("back") ?? "");
      back.searchParams.set("state", searchParams.get("state") ?? "");
      back.searchParams.set("slip", slip);
      response.writeHead(302, { location: back.href }).end();
    } else if (pathname === "/badge" && request.headers["x-desk-key"] === key) {
      const badge = { number: "0042", name: "Bea Badge", email: "bea@example.com", checked: true };
      const state = slips.get(searchParams.get("slip") ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ...badge, state }));
    } else response.writeHead(pathname === "/open" ? 204 : 403).end();
  });
  await listening(desk);
  return {
    address: `http://127.0.0.1:${portOf(desk)}`,
    close: () => {
      desk.closeAllConnections();
      desk.close();
    },
  };
}

/** The build's process, listening. */
export interface RunningBuild {
  /** All it has logged so far. */
  log: () => string;
  /** The token of the setup link it logged. */
  token: string;
  /** Ends it, by force when it does not end by itself. */
  stop: () => Promise<void>;
}

/** Starts `main.ts` of `folder` on an empty data directory; resolves once it listens. */
export async function startBuild(
  folder: string,
  { dataDir, port, siteUrl }: { dataDir: string; port: number; siteUrl: string },
): Promise<RunningBuild> {
  const child = spawn(process.execPath, [join(folder, "main.ts")], {
    env: {
      ...process.env,
      NOVI_DATABASE_URL: "",
      NOVI_DATA_DIR: dataDir,
      NOVI_HOST: "127.0.0.1",
      NOVI_LOG_LEVEL: "info",
      NOVI_PORT: String(port),
      NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
      NOVI_SITE_URL: siteUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Whoever started it may be told to end while it starts.
  const orphaned = () => child.kill("SIGKILL");
  process.once("exit", orphaned);
  child.once("exit", () => process.off("exit", orphaned));
  let log = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (why: string) => reject(new Error(`${why}: ${log}`));
      const late = setTimeout(() => fail("The build did not start in time"), START_TIMEOUT_MS);
      child.once("exit", () => {
        clearTimeout(late);
        fail("The build ended");
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          log += chunk.toString("utf8");
          if (!log.includes("Novi is listening")) return;
          clearTimeout(late);
          resolve();
        });
      }
    });
    const token = /#token=([\w-]+)/.exec(log)?.[1];
    if (token === undefined) throw new Error(`No setup link was logged: ${log}`);
    return { log: () => log, token, stop: () => end(child) };
  } catch (error) {
    await end(child);
    throw error;
  }
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const late = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await ended;
  clearTimeout(late);
}

// Novi's server as the walkthroughs run it: started on a data directory with
// the settings one needs, set up, and stopped. The runner
// (scripts/walkthroughs.mjs) starts one for all of them; a walkthrough that
// needs Novi started its own way imports this and starts its own.

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER = resolve(fileURLToPath(import.meta.url), "../../../server");

/** The administrator `setUp` creates. */
export const ADMIN = { email: "ada@example.com", password: "walkthrough-admin", name: "Ada Admin" };

/** How long the server, or a program a walkthrough serves, may take to start, in milliseconds. */
export const START_TIMEOUT_MS = 60 * 1000;

/** Children this process started and has not seen end, which end with it. */
export const running = new Set();

export function stopAll() {
  for (const child of running) child.kill();
}

process.on("SIGINT", () => {
  stopAll();
  process.exit(130);
});
process.on("SIGTERM", () => {
  stopAll();
  process.exit(143);
});

/** A port nothing listens on at the moment of asking. */
export function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/**
 * Starts the server on a data directory, with the settings `env` names
 * beside the usual ones. Resolves once it listens, with its address, the
 * token of its setup link (null once that directory is set up), and a way
 * to stop it.
 */
export async function startServer(dataDir, log, env = {}) {
  const port = Number(env.NOVI_PORT ?? process.env.NOVI_WALKTHROUGH_PORT) || (await freePort());
  const base = `http://localhost:${port}`;
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: SERVER,
    env: {
      ...process.env,
      NOVI_DATA_DIR: dataDir,
      NOVI_PORT: String(port),
      // The street map walkthrough's tile stand-in takes the first free port from 3186 to 3189.
      NOVI_BASE_MAP_LOOPBACK_HTTP: [3186, 3187, 3188, 3189]
        .flatMap((tiles) => [`127.0.0.1:${tiles}`, `localhost:${tiles}`])
        .join(","),
      NOVI_SITE_URL: base,
      // The sign-in walkthrough's test provider listens on a loopback address over plain http.
      NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
      // So do the synced-source walkthroughs' stand-ins (Azure DevOps, DynamoDB), on ports from 3241 to 3249.
      NOVI_SYNC_LOOPBACK_HTTP: Array.from(
        { length: 9 },
        (_, index) => `127.0.0.1:${3241 + index}`,
      ).join(","),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  const file = createWriteStream(log);
  child.stderr.pipe(file, { end: false });
  const stopped = new Promise((done) => {
    child.on("close", () => {
      running.delete(child);
      file.end(done);
    });
  });
  const stop = () => {
    child.kill();
    return stopped;
  };

  let token = null;
  let pending = "";
  const listening = new Promise((done, fail) => {
    const late = setTimeout(
      () => fail(new Error(`The server did not start within a minute. Its log is ${log}.`)),
      START_TIMEOUT_MS,
    );
    child.on("close", () => {
      clearTimeout(late);
      fail(new Error(`The server stopped while starting. Its log is ${log}.`));
    });
    child.stdout.on("data", (chunk) => {
      file.write(chunk);
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const entry = parsed(line);
        if (typeof entry?.setupUrl === "string") {
          token = new URL(entry.setupUrl).hash.replace(/^#token=/, "");
        }
        if (typeof entry?.msg === "string" && entry.msg.startsWith("Novi is listening")) {
          clearTimeout(late);
          done();
        }
      }
    });
  });
  try {
    await listening;
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, token, stop };
}

function parsed(line) {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Creates the administrator through the API, where no walkthrough does it through the page. */
export async function setUp(base, token) {
  const response = await fetch(`${base}/api/v1/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, "X-Novi-Request": "1" },
    body: JSON.stringify({ token, ...ADMIN }),
  });
  if (!response.ok) throw new Error(`Setting up failed: ${response.status}`);
}

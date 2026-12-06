import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { authRoutes, datasourceRoutes, routeUrl, runEventSchema, runRoutes } from "@novi/core";
import { afterEach, describe, expect, it } from "vitest";
import { STOP_MS } from "../src/start.ts";

/**
 * Stopping a real server (`node src/main.ts`, embedded mode, a data
 * directory of its own) while a statement runs that its engine cannot stop
 * mid-step: SQLite counting to three billion in a thread of its own.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const SLOW =
  "with recursive c(x) as (select 1 union all select x + 1 from c where x < 3000000000) select count(*) from c";

let child: ChildProcess | null = null;
let dataDir: string | null = null;
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  child = null;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = null;
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Whether a process with this id still exists. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a server that stops with a run in flight", () => {
  it("cancels it, says it stopped, and ends within the time it states, leaving no process", {
    timeout: 60_000,
  }, async () => {
    dataDir = await mkdtemp(join(tmpdir(), "novi-stopping-"));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, ["src/main.ts"], {
      cwd: SERVER,
      env: {
        ...process.env,
        NOVI_DATA_DIR: dataDir,
        NOVI_PORT: String(port),
        NOVI_HOST: "127.0.0.1",
        NOVI_SITE_URL: base,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = server;
    const lines: Record<string, unknown>[] = [];
    let pending = "";
    server.stdout?.on("data", (chunk: Buffer) => {
      pending += chunk.toString();
      const complete = pending.split("\n");
      pending = complete.pop() ?? "";
      for (const line of complete) {
        try {
          lines.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Not a log line.
        }
      }
    });
    server.stderr?.resume();
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      server.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const until = Date.now() + 30_000;
    while (!lines.some((line) => String(line.msg).startsWith("Novi is listening"))) {
      if (Date.now() > until) throw new Error("The server did not start.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const setupUrl = String(lines.find((line) => typeof line.setupUrl === "string")?.setupUrl);
    const token = setupUrl.split("#token=")[1] as string;
    const headers = {
      origin: base,
      "x-novi-request": "1",
      "content-type": "application/json",
    };
    const setup = await fetch(`${base}${routeUrl(authRoutes.setup.path)}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        token,
        email: "admin@example.com",
        name: "Ada",
        password: "correct horse battery",
      }),
    });
    expect(setup.status).toBe(200);
    const cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const listed = (await (
      await fetch(`${base}${routeUrl(datasourceRoutes.list.path)}`, {
        headers: { ...headers, cookie },
      })
    ).json()) as { items?: { id: string }[]; datasources?: { id: string }[] };
    const sample = (listed.items ?? listed.datasources ?? [])[0]?.id as string;
    const response = await fetch(`${base}${routeUrl(runRoutes.adHoc.path)}`, {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({
        query: { type: "native", version: 1, datasourceId: sample, text: SLOW, tags: [] },
      }),
    });
    const stream = (async () => {
      const text = await response.text();
      return text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => runEventSchema.parse(JSON.parse(line)));
    })();
    // The statement is under way in SQLite.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const signalled = performance.now();
    server.kill("SIGTERM");
    const ending = await exited;
    const tookMs = performance.now() - signalled;
    const events = await stream;

    expect(tookMs).toBeLessThan(STOP_MS);
    expect(lines.map((line) => line.msg)).toContain("Novi stopped.");
    // The run was cancelled, and its stream ended with that.
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    expect(last?.type === "error" ? last.error.code : null).toBe("query-cancelled");
    // The SQLite thread could not stop mid-step: the process ended by its signal, with it.
    expect(ending.signal ?? ending.code).not.toBeNull();
    expect(exists(server.pid as number)).toBe(false);
    // What the server recorded, and that it left no row behind.
    const database = new PGlite(join(dataDir, "db"));
    try {
      const recorded = await database.query<{ error_code: string | null; context: string }>(
        "select error_code, context from query_executions where context = 'ad-hoc'",
      );
      expect(recorded.rows.map((row) => row.error_code)).toEqual(["query-cancelled"]);
      const rows = await database.query<{ n: number }>("select count(*)::int as n from servers");
      expect(rows.rows[0]?.n).toBe(0);
    } finally {
      await database.close();
    }
    console.info(
      `Stopping with a SQLite statement in flight took ${Math.round(tookMs)} ms (stated at most ${STOP_MS} ms); the process ended by ${ending.signal ?? `exit code ${ending.code}`}.`,
    );
  });
});

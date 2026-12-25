import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import {
  authRoutes,
  datasourceRoutes,
  healthRoutes,
  routeUrl,
  runEventSchema,
  runRoutes,
} from "@novi/core";
import { afterEach, describe, expect, it } from "vitest";
import { STOP_MS } from "../src/start.ts";
import { freePort } from "./support/ports.ts";
import { counting, inRounds, waitFor } from "./support/waiting.ts";

/**
 * Stopping a real server (`node src/main.ts`, embedded mode, a data
 * directory of its own) while a statement runs that its engine cannot stop
 * mid-step (SQLite counting to three billion in a host of its own) and a
 * download is being written.
 */

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const SLOW =
  "with recursive c(x) as (select 1 union all select x + 1 from c where x < 3000000000) select count(*) from c";
/** Rows of a hundred bytes and more, far more than the stop leaves time to write. */
const MANY =
  "with recursive c(x) as (select 1 union all select x + 1 from c where x < 100000000) select x, printf('%0100d', x) as pad from c";
/** How long the server answers not ready before it stops serving, in seconds. */
const NOT_READY_SECONDS = 5;

let child: ChildProcess | null = null;
let dataDir: string | null = null;
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  child = null;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = null;
});

/** Whether a process with this id still exists. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The database hosts `server` started, each with the processor time it has used, in seconds. */
function hostsOf(server: ChildProcess): { pid: number; seconds: number }[] {
  if (process.platform === "win32") return [];
  return execFileSync("ps", ["-axo", "ppid=,pid=,time=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes("/host/child.ts"))
    .map((line) => line.trim().split(/\s+/))
    .filter(([parent]) => Number(parent) === server.pid)
    .map(([, pid, time = "0"]) => ({
      pid: Number(pid),
      // [[days-]hours:]minutes:seconds, whose hundredths only some systems say.
      seconds: time.split(/[-:]/).reduce((sum, part) => sum * 60 + Number(part), 0),
    }));
}

describe("a server that stops with a run and a download in flight", () => {
  it("answers not ready first, cuts them as restarting, logs only through its logger, and ends without waiting for its engine", async () => {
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
        NOVI_STOP_NOT_READY_SECONDS: String(NOT_READY_SECONDS),
        NOVI_DOWNLOAD_MAX_ROWS: "100000000",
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
          printed.push(line);
        }
      }
    });
    // Everything the server prints is a log line, but Node's own notice that SQLite is
    // experimental.
    const printed: string[] = [];
    server.stderr?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim() !== "" && !/ExperimentalWarning|--trace-warnings/.test(line)) {
          printed.push(line);
        }
      }
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      server.once("exit", (code, signal) => resolve({ code, signal })),
    );
    await waitFor(
      () => lines.some((line) => String(line.msg).startsWith("Novi is listening")),
      "the server's start",
    );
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
    // A download read as fast as it comes.
    const downloading = await fetch(`${base}${routeUrl(runRoutes.downloadAdHoc.path)}`, {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({
        query: { type: "native", version: 1, datasourceId: sample, text: MANY, tags: [] },
        format: "csv",
      }),
    });
    expect(downloading.status).toBe(200);
    const file = (async () => {
      const reader = (downloading.body as ReadableStream<Uint8Array>).getReader();
      try {
        for (;;) if ((await reader.read()).done) return "complete";
      } catch {
        return "failed";
      }
    })();
    // The statement and the download are each under way in a host of their own.
    const hosts =
      process.platform === "win32"
        ? []
        : await inRounds(
            () => hostsOf(server),
            (found) => found.filter((host) => host.seconds >= 1).length >= 2,
            "The statements are not under way in their hosts",
          );
    const signalled = performance.now();
    const rounds = counting(100);
    server.kill("SIGTERM");
    // Not ready as soon as it begins to stop, asked once, and goes on answering for a while.
    await waitFor(
      () => lines.some((line) => line.msg === "Novi is stopping."),
      "the server's word that it stops",
    );
    const ready = await fetch(`${base}${routeUrl(healthRoutes.ready.path)}`);
    const live = await fetch(`${base}${routeUrl(healthRoutes.live.path)}`);
    const ending = await exited;
    const tookMs = performance.now() - signalled;
    const took = rounds();
    const events = await stream;

    expect(ready.status).toBe(503);
    expect(live.status).toBe(200);
    expect(tookMs).toBeGreaterThanOrEqual(NOT_READY_SECONDS * 1000);
    // It ended within the longest a stop takes, and not because that ran out.
    expect(took).toBeLessThan((NOT_READY_SECONDS * 1000 + STOP_MS) / 100);
    expect(lines.map((line) => line.msg)).toContain("Novi stopped.");
    expect(lines.map((line) => line.msg)).not.toContain("Stopping took too long; Novi ends now.");
    // The run was cancelled, and its stream ended saying the server is restarting.
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    expect(last?.type === "error" ? last.error : null).toMatchObject({
      code: "query-cancelled",
      message: expect.stringContaining("Run it again"),
    });
    // The download's file never looks complete, and its end went through the logger.
    expect(await file).toBe("failed");
    expect(lines.map((line) => line.msg)).toContain(
      "A streamed answer ended before it was complete.",
    );
    expect(printed).toEqual([]);
    for (const { pid } of hosts) await waitFor(() => !exists(pid), "the end of a host");
    expect(ending.signal ?? ending.code).not.toBeNull();
    expect(exists(server.pid as number)).toBe(false);
    // What the server recorded, and that it left no row behind.
    const database = new PGlite(join(dataDir, "db"));
    try {
      const recorded = await database.query<{ error_code: string | null; context: string }>(
        "select error_code, context from query_executions where context in ('ad-hoc', 'download') order by context",
      );
      expect(recorded.rows).toEqual([
        { error_code: "query-cancelled", context: "ad-hoc" },
        { error_code: "query-cancelled", context: "download" },
      ]);
      const rows = await database.query<{ n: number }>("select count(*)::int as n from servers");
      expect(rows.rows[0]?.n).toBe(0);
    } finally {
      await database.close();
    }
    console.info(
      `Stopping with a SQLite statement and a download in flight took ${Math.round(tookMs)} ms, not ready for ${NOT_READY_SECONDS * 1000} of them; the process ended by ${ending.signal ?? `exit code ${ending.code}`}.`,
    );
  });
});

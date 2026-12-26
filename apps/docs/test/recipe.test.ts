import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { textOf } from "./support/repository.ts";

/**
 * The script `running.md` gives an administrator for what the app's form
 * does not show, run word for word against a server that answers as Novi
 * does: it holds a password and a session, so what it leaves is tested,
 * also where it is stopped halfway.
 */

const SCRIPT = /```sh\n(#!\/bin\/sh\n# Shows a data source's settings[\s\S]*?)```/;
const PASSWORD = 'a "quoted" \\ password ';

interface Asked {
  method: string;
  path: string;
  cookie: string;
  body: string;
}

let folder = "";
let server: Server;
let asked: Asked[] = [];
/** What the server waits for before it answers a request, by its path. */
let holding: (path: string) => Promise<void> = async () => {};
/** The rights and names of what the script keeps, looked at as each request comes. */
let kept: { name: string; mode: string }[][] = [];

const temporary = () => join(folder, "temporary");
const read = async (request: IncomingMessage) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
};

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "novi-recipe-"));
  mkdirSync(temporary());
  asked = [];
  kept = [];
  holding = async () => {};
  server = createServer(async (request, response) => {
    const path = request.url ?? "";
    asked.push({
      method: request.method ?? "",
      path,
      cookie: request.headers.cookie ?? "",
      body: await read(request),
    });
    kept.push(
      readdirSync(temporary()).map((name) => ({
        name,
        mode: (statSync(join(temporary(), name)).mode & 0o777).toString(8),
      })),
    );
    await holding(path);
    if (request.headers.origin === undefined || request.headers["x-novi-request"] !== "1") {
      response.writeHead(403).end();
    } else if (path === "/api/v1/auth/sign-in") {
      response.setHeader("Set-Cookie", "novi_session=s1; Path=/; HttpOnly; SameSite=Lax");
      response.end("{}");
    } else response.end('{"revision":7}');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(folder, { recursive: true, force: true });
});

function start(...args: string[]): { child: ChildProcess; ended: Promise<number | null> } {
  const script = SCRIPT.exec(textOf("docs/running.md"))?.[1];
  if (script === undefined) throw new Error("running.md no longer has the script.");
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = join(folder, "source-settings.sh");
  // As it is written, but for the site and for how long it waits for one that does not answer.
  expect(script).toContain("--max-time 5 ");
  writeFileSync(
    file,
    script.replace("https://bi.example.com", site).replace("--max-time 5 ", "--max-time 1 "),
  );
  const child = spawn("sh", [file, ...args], {
    env: { ...process.env, TMPDIR: temporary() },
    stdio: "pipe",
    // A group of its own, so that a stop reaches what it runs, as Control and C does.
    detached: true,
  });
  child.stdin?.write(`ada@example.com\n${PASSWORD}\n`);
  return { child, ended: new Promise((done) => child.on("close", (code) => done(code))) };
}
const paths = () => asked.map(({ method, path }) => `${method} ${path}`);

describe("the script for a data source's settings", () => {
  it("shows them, signed in only as long as it runs", async () => {
    const { child, ended } = start("one");
    let said = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    expect(await ended).toBe(0);
    expect(said.trim()).toBe('{"revision":7}');
    expect(paths()).toEqual([
      "POST /api/v1/auth/sign-in",
      "GET /api/v1/datasources/one",
      "POST /api/v1/auth/sign-out",
    ]);
    expect(JSON.parse(asked[0]?.body ?? "")).toEqual({
      email: "ada@example.com",
      password: PASSWORD,
    });
    expect(asked.slice(1).map(({ cookie }) => cookie)).toEqual([
      "novi_session=s1",
      "novi_session=s1",
    ]);
    // What it kept while it ran was its owner's alone, and is gone.
    expect(kept.map((all) => all.map(({ mode }) => mode))).toEqual([["700"], ["700"], ["700"]]);
    expect(readdirSync(temporary())).toEqual([]);
  });

  it("makes a change as it is given", async () => {
    const change = '{"revision": 7, "statementLimit": 5}';
    expect(await start("one", change).ended).toBe(0);
    expect(asked[1]).toMatchObject({ method: "PATCH", body: change });
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "stopped by %s halfway, signs out and leaves nothing",
    async (signal) => {
      let begun = () => {};
      const waiting = new Promise<void>((done) => {
        begun = done;
      });
      holding = async (path) => {
        if (!path.includes("/datasources/")) return;
        begun();
        await new Promise((done) => setTimeout(done, 60_000).unref());
      };
      const { child, ended } = start("one");
      await waiting;
      expect(readdirSync(temporary())).toHaveLength(1);
      if (child.pid === undefined) throw new Error("The script did not start.");
      process.kill(-child.pid, signal);
      expect(await ended).not.toBe(0);
      expect(paths().at(-1)).toBe("POST /api/v1/auth/sign-out");
      expect(readdirSync(temporary())).toEqual([]);
    },
  );

  it("is not stopped while it signs out, and does not wait there for ever", async () => {
    let begun = () => {};
    const waiting = new Promise<void>((done) => {
      begun = done;
    });
    holding = async (path) => {
      if (!path.endsWith("/sign-out")) return;
      begun();
      await new Promise((done) => setTimeout(done, 60_000).unref());
    };
    const { child, ended } = start("one");
    let said = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    await waiting;
    if (child.pid === undefined) throw new Error("The script did not start.");
    for (const signal of ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"] as const) {
      if (child.exitCode === null) process.kill(-child.pid, signal);
      await new Promise((done) => setTimeout(done, 50));
    }
    await ended;
    expect(paths().filter((path) => path.endsWith("/sign-out"))).toHaveLength(1);
    expect(said).toContain("Not signed out");
    expect(readdirSync(temporary())).toEqual([]);
  });

  it("refused, says so with its exit and leaves nothing", async () => {
    holding = async (path) => {
      if (path.includes("/datasources/")) server.closeAllConnections();
    };
    expect(await start("one").ended).not.toBe(0);
    expect(readdirSync(temporary())).toEqual([]);
  });
});

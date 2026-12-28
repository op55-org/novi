import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What `pnpm measure` may touch and say (`scripts/measure.mjs`): it opens
 * only the installation it makes, removes only what it made, however it
 * ends, prints no password, and counts bytes as bytes.
 */

const SCRIPTS = join(import.meta.dirname, "../../../scripts");
/** A script's module, which has no types of its own. */
const script = async <T>(path: string) =>
  (await import(pathToFileURL(join(SCRIPTS, path)).href)) as T;

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "novi-measuring-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

/** Settings of another installation, as someone's shell may hold them. */
const ANOTHER = {
  NOVI_DATABASE_URL: "postgres://them:secret@db.example.test/novi",
  NOVI_SECRET_KEY: "another-key",
  NOVI_DATA_DIR: "/somewhere/else",
  NOVI_TEST_POSTGRES_URL: "postgres://them:secret@db.example.test/postgres",
  AWS_SECRET_ACCESS_KEY: "another-secret",
};

interface ServedApp {
  startServer(options: Record<string, unknown>): Promise<{ stop(): Promise<void> }>;
  run(
    command: string,
    args: string[],
    options: Record<string, unknown>,
  ): Promise<{ code: number; printed: string }>;
  freePort(): Promise<number>;
}

describe("the servers a script starts", () => {
  const PROGRAM = `console.log(JSON.stringify({ msg: "Novi is listening", env: process.env }));
    setInterval(() => {}, 1000);`;
  const TOLD = `console.log(JSON.stringify(process.env));`;

  it("know nothing of an installation named where the script was started", async () => {
    for (const [name, value] of Object.entries(ANOTHER)) vi.stubEnv(name, value);
    const { startServer } = await script<ServedApp>("served-app.mjs");
    const program = join(folder, "program.mjs");
    const log = join(folder, "log");
    await writeFile(program, PROGRAM);
    const dataDir = join(folder, "data");
    const server = await startServer({
      dataDir,
      log,
      port: 3299,
      program,
      env: { NOVI_X: "ours" },
    });
    await server.stop();
    const { env } = JSON.parse(await readFile(log, "utf8")) as { env: Record<string, string> };
    expect(env).toMatchObject({ NOVI_DATA_DIR: dataDir, NOVI_PORT: "3299", NOVI_X: "ours" });
    expect(env.PATH).toBe(process.env.PATH);
    const theirs = Object.entries(ANOTHER).filter(([name, value]) => env[name] === value);
    expect(theirs).toEqual([]);
    expect(env.NOVI_DATABASE_URL).toBeUndefined();
  });

  it("nor does the program that fills one", async () => {
    for (const [name, value] of Object.entries(ANOTHER)) vi.stubEnv(name, value);
    const { run } = await script<ServedApp>("served-app.mjs");
    const told = await run(process.execPath, ["--input-type=module", "-e", TOLD], {
      cwd: folder,
      env: { NOVI_DATA_DIR: folder },
      listed: true,
    });
    const env = JSON.parse(told.printed) as Record<string, string>;
    expect(env.NOVI_DATA_DIR).toBe(folder);
    expect(Object.keys(env).filter((name) => /^(NOVI|AWS)_/.test(name))).toEqual(["NOVI_DATA_DIR"]);
  });

  it("serve with their work counted", async () => {
    const { startServer, freePort } = await script<ServedApp>("served-app.mjs");
    // Resolves once it listens; a start that is refused fails here.
    const server = await startServer({
      dataDir: join(folder, "data"),
      log: join(folder, "log"),
      port: await freePort(),
      program: "scripts/measured-server.ts",
      ipc: true,
    });
    await server.stop();
  });
});

describe("a measuring run's folder", () => {
  const RUN = `
    import { rmSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const { ending, ownFolder } = await import(process.argv[1]);
    const out = ownFolder(process.argv[2]);
    const { onEnd, end } = ending();
    writeFileSync(join(out, "data"), "");
    writeFileSync(join(out, "table"), "");
    onEnd(() => rmSync(join(out, "data")));
    onEnd(() => new Promise((done) => setTimeout(done, 100)));
    onEnd(() => { throw new Error("One thing did not stop."); });
    console.log(out);
    try {
      if (process.argv[3] === "wait") await new Promise(() => setInterval(() => {}, 1000));
      throw new Error("Failed.");
    } catch {} finally { await end(); }
  `;

  it.each([
    ["an error", null, 1],
    ["Ctrl-C, told twice", "SIGINT", 130],
    ["a signal", "SIGTERM", 143],
  ] as const)("is its own, and its data is removed after %s", async (_, signal, code) => {
    await writeFile(join(folder, "theirs"), "kept");
    const module = pathToFileURL(join(SCRIPTS, "measure/run.mjs")).href;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", RUN, module, folder, signal === null ? "fail" : "wait"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let printed = "";
    const ended = new Promise<number | null>((done) => child.on("exit", done));
    child.stdout.on("data", (chunk) => {
      printed += chunk;
      if (signal !== null && printed.includes("\n")) {
        child.kill(signal);
        child.kill(signal);
      }
    });
    expect(await ended).toBe(code);
    const out = printed.trim();
    expect(join(out, "..")).toBe(folder);
    expect(await readdir(out)).toEqual(["table"]);
    expect(await readFile(join(folder, "theirs"), "utf8")).toBe("kept");
    expect(existsSync(folder)).toBe(true);
  });
});

describe("what a measuring run says", () => {
  it("names whom to sign in as and what to open, and no password or address of a database", async () => {
    const { introduction } = await script<{
      introduction(installation: unknown, base: string): string;
    }>("measure/installation.mjs");
    const text = introduction(
      {
        people: {
          admin: { email: "ada@example.com", password: "measure-administrator" },
          mia: { email: "mia@example.com", password: "measure-a-colleague" },
        },
        dashboards: { duckdb: "d1" },
        everyOrder: { duckdb: "q1" },
        largest: "c1",
        sources: { catalog: "s1" },
        catalogSource: { settings: { host: "127.0.0.1", user: "novi_admin", password: "random" } },
      },
      "http://localhost:3207",
    );
    expect(text).toContain("mia@example.com");
    expect(text).toContain("http://localhost:3207/dashboard/d1");
    expect(text).not.toMatch(/measure-a|novi_admin|random|127\.0\.0\.1/);
  });

  it("counts a script's bytes, those that ran by the places Chrome names in its text", async () => {
    const { usedBytes } = await script<{
      usedBytes(script: { source: string; functions: unknown[] }): number;
    }>("measure/walker.mjs");
    // Three bytes each in UTF-8, one place each in the text.
    const source = "€€€€€abcde";
    const range = (startOffset: number, endOffset: number, count: number) => ({
      startOffset,
      endOffset,
      count,
    });
    const functions = [{ ranges: [range(0, 10, 1), range(2, 6, 0)] }, { ranges: [range(3, 4, 1)] }];
    // The first two, the one inside what did not run, and the last four.
    expect(usedBytes({ source, functions })).toBe(6 + 3 + 4);
  });
});

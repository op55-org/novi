import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpServer } from "../src/start.ts";
import { freePort } from "./support/ports.ts";
import { createTestServer } from "./support/server.ts";

/**
 * What the image runs beside Novi: the program that starts it, and the
 * check of its health. That Docker and Linux take them as they are is shown
 * by GitHub, which builds the image and starts it until it is healthy.
 */

const DEPLOY = join(import.meta.dirname, "../../../deploy");
const run = promisify(execFile);

describe("the check of its health", () => {
  /** Runs the image's check as Docker does; the code it ended with. */
  async function check(env: Record<string, string>): Promise<number> {
    const image = await readFile(join(DEPLOY, "Dockerfile"), "utf8");
    const [, command = ""] = /^HEALTHCHECK .*\\\n +CMD (\[.*\])$/m.exec(image) ?? [];
    const [program = "", ...args] = JSON.parse(command) as string[];
    return run(program, args, { env }).then(
      () => 0,
      (error: { code: number }) => error.code,
    );
  }

  /** What the check says of `answer` at a port of its own. */
  async function checked(answer: Parameters<typeof createHttpServer>[0]): Promise<number> {
    const http = createHttpServer(answer);
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    try {
      return await check({ NOVI_PORT: String((http.address() as AddressInfo).port) });
    } finally {
      await new Promise((resolve) => http.close(resolve));
    }
  }

  it("passes where Novi can serve, at its port, and nowhere else", async () => {
    const server = await createTestServer();
    try {
      expect(await checked(server.app.fetch)).toBe(0);
    } finally {
      await server.stop();
    }
    expect(await checked(async () => new Response("Not ready.", { status: 503 }))).toBe(1);
    expect(await check({ NOVI_PORT: String(await freePort()) })).toBe(1);
  });
});

describe("the start", () => {
  /** Stands for the container's own files. */
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "novi-start-"));
    // Says what Node would be started with.
    await put(
      "bin/node",
      '#!/bin/sh\nprintf "%s\\n" "$NODE_OPTIONS" "$MALLOC_ARENA_MAX" "$*" "$MALLOC_MMAP_THRESHOLD_"\n',
    );
    await chmod(join(root, "bin/node"), 0o755);
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  async function put(path: string, text: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }

  const V2 = "sys/fs/cgroup/memory.max";
  const V1 = "sys/fs/cgroup/memory/memory.limit_in_bytes";
  const mb = (count: number) => String(count * 1024 ** 2);

  /** What `docker run novi <args>` starts Node with where the machine has `machine` MB. */
  async function started(
    machine: number,
    limits: Record<string, string>,
    { env = {}, args = ["serve"] }: { env?: Record<string, string>; args?: string[] } = {},
  ) {
    await rm(join(root, "sys"), { recursive: true, force: true });
    await put("proc/meminfo", `MemTotal:       ${machine * 1024} kB\nMemFree:        1024 kB\n`);
    for (const [path, text] of Object.entries(limits)) await put(path, `${text}\n`);
    const script = await readFile(join(DEPLOY, "start.sh"), "utf8");
    await put("start.sh", script.replace(/(?=\/(?:sys|proc)\/)/g, root));
    const { stdout, stderr } = await run("sh", [join(root, "start.sh"), ...args], {
      env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, ...env },
    });
    expect(stderr).toBe("");
    const [options, arenas, command, apart] = stdout.split("\n");
    return { options, arenas, command, apart };
  }

  const small = {
    options: "--max-semi-space-size=2",
    command: "--wasm-num-compilation-tasks=1 server/main.js serve",
    apart: "32768",
  };
  const smallest = {
    options: "--max-semi-space-size=2",
    command: "--no-wasm-tier-up --no-wasm-dynamic-tiering server/main.js serve",
    apart: "131072",
  };
  const large = { options: "", command: "server/main.js serve", apart: "32768" };

  it.each([
    ["a small container", 16_000, { [V2]: mb(384) }, small],
    ["a larger one", 16_000, { [V2]: mb(385) }, large],
    ["one that is small, but not the smallest", 16_000, { [V2]: mb(320) }, small],
    ["the smallest", 16_000, { [V2]: mb(319) }, smallest],
    ["the smallest, on version 1", 16_000, { [V1]: mb(256) }, smallest],
    ["one with no limit, on version 2", 16_000, { [V2]: "max" }, large],
    ["one with no limit, on version 1", 16_000, { [V1]: "9223372036854771712" }, large],
    ["a small machine that limits nothing", 380, { [V2]: "max" }, small],
    ["a machine that says nothing of limits", 16_000, {}, large],
  ])("suits %s", async (_, machine, limits, settings) => {
    expect(await started(machine, limits)).toEqual({ arenas: "2", ...settings });
  });

  it("maps as much apart as the embedded database needs only where there is one", async () => {
    const env = { NOVI_DATABASE_URL: "postgres://novi@db.internal/novi" };
    expect(await started(16_000, {}, { env })).toEqual({ arenas: "2", ...large, apart: "131072" });
    // Blanks are no address: the server is embedded.
    env.NOVI_DATABASE_URL = " ";
    expect(await started(16_000, {}, { env })).toEqual({ arenas: "2", ...large });
  });

  it("leaves the last word to the operator, and hands on the command", async () => {
    const env = {
      NODE_OPTIONS: "--max-semi-space-size=8",
      MALLOC_ARENA_MAX: "4",
      MALLOC_MMAP_THRESHOLD_: "65536",
    };
    const args = ["recovery-link", "ada@example.com"];
    expect(await started(16_000, { [V2]: mb(256) }, { env, args })).toEqual({
      options: `${small.options} --max-semi-space-size=8`,
      arenas: "4",
      apart: "65536",
      command:
        "--no-wasm-tier-up --no-wasm-dynamic-tiering server/main.js recovery-link ada@example.com",
    });
  });
});

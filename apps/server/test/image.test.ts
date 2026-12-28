import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createHttpServer } from "../src/start.ts";
import { freePort } from "./support/ports.ts";
import { createTestServer } from "./support/server.ts";

/**
 * What the image runs beside Novi: the check of its health. That Docker
 * takes it as it is is shown by GitHub, which builds the image and starts
 * it until it is healthy.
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

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestServer, type TestServer } from "./support/server.ts";

/**
 * The built app's files in the forms its build left beside each: a browser
 * is sent the smallest it says it takes, and the file itself otherwise.
 */
describe("serving the web app compressed", () => {
  const SCRIPT = "console.log('novi');\n".repeat(200);
  let server: TestServer;
  let dist: string;

  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), "novi-web-"));
    await mkdir(join(dist, "assets"));
    await writeFile(join(dist, "index.html"), "<!doctype html><title>Novi</title>");
    await writeFile(join(dist, "assets", "app-1a2b.js"), SCRIPT);
    await writeFile(join(dist, "assets", "app-1a2b.js.br"), brotliCompressSync(SCRIPT));
    await writeFile(join(dist, "assets", "app-1a2b.js.gz"), gzipSync(SCRIPT));
    await writeFile(join(dist, "assets", "small-3c4d.js"), "export{};");
    server = await createTestServer({ webDist: dist });
  });
  afterAll(async () => {
    await server.stop();
    await rm(dist, { recursive: true, force: true });
  });

  const get = (path: string, accept?: string) =>
    server.app.request(
      path,
      accept === undefined ? {} : { headers: { "accept-encoding": accept } },
    );
  const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

  it.each([
    ["gzip, deflate, br, zstd", "br", brotliDecompressSync],
    ["gzip, deflate", "gzip", gunzipSync],
  ])("sends a browser that takes %s the file as %s", async (accept, encoding, decompress) => {
    const answer = await get("/assets/app-1a2b.js", accept);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-encoding")).toBe(encoding);
    expect(answer.headers.get("content-type")).toMatch(/^text\/javascript/);
    // A cache between them keeps the forms apart.
    expect(answer.headers.get("vary")).toMatch(/accept-encoding/i);
    expect(answer.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    const sent = await bytes(answer);
    expect(answer.headers.get("content-length")).toBe(String(sent.length));
    expect(sent.length).toBeLessThan(SCRIPT.length / 10);
    expect(decompress(sent).toString()).toBe(SCRIPT);
  });

  it("sends the file itself where none is asked for, or none was made", async () => {
    for (const [path, accept, text] of [
      ["/assets/app-1a2b.js", undefined, SCRIPT],
      ["/assets/app-1a2b.js", "deflate", SCRIPT],
      ["/assets/small-3c4d.js", "gzip, br", "export{};"],
    ] as const) {
      const answer = await get(path, accept);
      expect(answer.headers.get("content-encoding")).toBeNull();
      expect(await answer.text()).toBe(text);
    }
  });
});

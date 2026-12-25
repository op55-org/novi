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

  it.each([
    // What the browser weighs most, whatever the order and case it names them in.
    ["gzip;q=1, br;q=0.5, identity;q=0", "gzip"],
    ["GZIP;Q=0.4, BR", "br"],
    ["br ; q=0.2 , gzip ; q=0.8", "gzip"],
    ["*", "br"],
    ["br;q=0, *;q=0.1", "gzip"],
    // Refused, or a weight that is none.
    ["br;q=0, gzip", "gzip"],
    ["br;q=0.0, gzip;q=0", null],
    ["br;q=2, gzip;q=x", null],
    // The file as it is, liked better, and sent rather than nothing.
    ["identity, br;q=0.5", null],
    ["gzip;q=0, br;q=0, identity;q=0", null],
    ["*;q=0", null],
    ["deflate", null],
    ["", null],
    [undefined, null],
  ])("sends someone whose request says %j the file as %j", async (accept, encoding) => {
    const answer = await get("/assets/app-1a2b.js", accept);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-encoding")).toBe(encoding);
    expect(answer.headers.get("content-type")).toMatch(/^text\/javascript/);
    // The file as it is too, or a cache would give it to everyone.
    expect(answer.headers.get("vary")).toMatch(/accept-encoding/i);
    const sent = await bytes(answer);
    const read = encoding === "br" ? brotliDecompressSync : gunzipSync;
    expect((encoding === null ? sent : read(sent)).toString()).toBe(SCRIPT);
  });

  it("sends a part of the form it chose", async () => {
    const whole = await bytes(await get("/assets/app-1a2b.js", "br"));
    const answer = await server.app.request("/assets/app-1a2b.js", {
      headers: { "accept-encoding": "br", range: "bytes=1-9" },
    });
    expect(answer.status).toBe(206);
    expect(answer.headers.get("content-encoding")).toBe("br");
    expect(answer.headers.get("content-range")).toBe(`bytes 1-9/${whole.length}`);
    expect(answer.headers.get("vary")).toMatch(/accept-encoding/i);
    expect(await bytes(answer)).toEqual(whole.subarray(1, 10));
  });

  it("sends a file no form was made of as it is, for everyone", async () => {
    const answer = await get("/assets/small-3c4d.js", "gzip, br");
    expect(answer.headers.get("content-encoding")).toBeNull();
    expect(answer.headers.get("vary")).toBeNull();
    expect(await answer.text()).toBe("export{};");
  });
});

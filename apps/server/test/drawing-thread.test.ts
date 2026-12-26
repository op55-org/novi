import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

/**
 * The thread that draws a report's charts is stopped when it takes too
 * long, which may be while it still loads. A native module stopped there
 * can end the whole process, as DuckDB's does; the rasterizer's does not.
 */
it("loads no native module to draw a chart but the rasterizer's", async () => {
  const program = fileURLToPath(new URL("./support/one-picture.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [program]);
  expect(JSON.parse(stdout)).toEqual({
    kind: "picture",
    modules: [expect.stringMatching(/^resvgjs\..*\.node$/)],
  });
});

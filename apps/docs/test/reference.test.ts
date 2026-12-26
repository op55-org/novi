import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ROOT } from "../src/site.ts";

it("the reference pages say what the code does", () => {
  const ran = spawnSync(process.execPath, [join(ROOT, "scripts/docs-reference.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  expect(ran.stderr + (ran.status === 0 ? "" : ran.stdout)).toBe("");
  expect(ran.status).toBe(0);
});

import { describe, expect, it } from "vitest";

/**
 * The tests' own servers: a file that would start one for no tests is an
 * error that says so, not tests that skip for want of it.
 */

const SCRIPT = new URL("../../../scripts/engine-test-servers.mjs", import.meta.url);
const { checkStartedFor }: { checkStartedFor: (file: string, given: unknown) => Promise<void> } =
  await import(SCRIPT.href);

describe("what a test server is started for", () => {
  it("is packages, or projects, whose tests start servers", async () => {
    await checkStartedFor("a-test-server.mjs", ["packages/sql"]);
    await checkStartedFor("a-test-server.mjs", ["apps/server", "apps/server:engines"]);
  });

  it.each([
    ["nothing", undefined, "that is no list."],
    ["an empty list", [], "that names no tests."],
    ["a project misspelled", ["apps/server:engnie"], 'names "apps/server:engnie", which starts'],
    ["a project that starts none", ["apps/server:server"], 'names "apps/server:server"'],
    ["a package that starts none", ["packages/sql", "packages/viz"], 'names "packages/viz"'],
  ])("is refused, naming it: %s", async (_what, given, words) => {
    const refused = checkStartedFor("a-test-server.mjs", given);
    await expect(refused).rejects.toThrow(words);
    await expect(refused).rejects.toThrow(/^scripts\/a-test-server\.mjs .*packages\/sql/);
  });
});

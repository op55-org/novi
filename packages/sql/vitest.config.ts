import { defineConfig } from "vitest/config";
import { testServers } from "../../scripts/engine-test-servers.mjs";

export default defineConfig({
  test: {
    // Real servers for the engines that have one, when their programs are here (each script
    // says where it looks for them).
    globalSetup: await testServers("packages/sql"),
    // Each file opens every engine here before its tests, the servers among them, and makes
    // its tables in each: on a busy machine that outlasts the default of ten seconds.
    hookTimeout: 60_000,
    // The usual report, and how many cases ran on each engine.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});

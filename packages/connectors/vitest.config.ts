import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Real servers for the engines that have one, when their programs are here (each script
    // says where it looks for them).
    globalSetup: ["../../scripts/engine-test-servers.mjs"],
    // For a test that hangs: no busy machine reaches it, and no test needs one of its own.
    testTimeout: 300_000,
    hookTimeout: 300_000,
    // The usual report, and how many cases ran on each engine, and what each could not observe.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});

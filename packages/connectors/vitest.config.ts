import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Real servers for the engines that have one, when their programs are here (each script
    // says where it looks for them).
    globalSetup: ["../../scripts/engine-test-servers.mjs"],
    // The usual report, and how many cases ran on each engine, and what each could not observe.
    reporters: ["default", "../../scripts/engine-cases-reporter.mjs"],
  },
});

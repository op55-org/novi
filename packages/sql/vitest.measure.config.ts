import { defineConfig, mergeConfig } from "vitest/config";
import suite from "./vitest.config.ts";

/** `node scripts/measure-statements.mjs`: the files that measure, which are no part of the suite. */
export default mergeConfig(
  suite,
  defineConfig({ test: { include: ["test/measure/*.measure.ts"], testTimeout: 7_200_000 } }),
);

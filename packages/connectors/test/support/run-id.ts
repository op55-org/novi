import { randomBytes } from "node:crypto";

/** A run id for tests that start runs directly, as the pipeline gives one to every run. */
export const TEST_RUN = "0193a000-0000-7000-8000-0000000000aa";

/**
 * Fresh run ids, as the pipeline gives one to every run, no two test files' alike: files run at
 * the same time on one server, whose lists of what runs name each statement by its run.
 */
export function runIds(): () => string {
  const own = randomBytes(6).toString("hex");
  let runs = 0;
  return () => `${own.slice(0, 8)}-${own.slice(8)}-7000-8000-${String(++runs).padStart(12, "0")}`;
}

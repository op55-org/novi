/**
 * How a test waits, and how it bounds what code costs, so that a machine
 * busy with other work makes it slower and never makes it fail.
 */

/**
 * Waits until `check` holds. It is given up, saying `what` never came,
 * after far more looks than it takes on the busiest machine: the bound is
 * for what never comes, not for what comes late.
 */
export async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let look = 0; look < 6_000; look++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Never came: ${what}.`);
}

/**
 * The processor time `work` takes in this process, in milliseconds. It
 * bounds what an algorithm costs: waiting for the processor adds nothing
 * to it, as it does to a time by the clock.
 */
export async function processorMs(work: () => unknown): Promise<number> {
  const before = process.cpuUsage();
  await work();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

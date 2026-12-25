/**
 * How a test waits, and how it bounds what code costs, so that a machine
 * busy with other work makes it slower and never makes it fail.
 */

// Node's own timer, which goes on where a test holds the global ones.
import { setTimeout as pause } from "node:timers/promises";

/**
 * Waits until `check` holds, looking every 20 ms at the soonest. It is
 * given up, saying `what` never came, after `looks`: far more than it takes
 * on the busiest machine, unless the test says fewer.
 */
export async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  looks = 6_000,
): Promise<void> {
  for (let look = 0; look < looks; look++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(`Never came: ${what}.`);
}

/**
 * What `work` comes to, given up after `rounds` of a timer of 100 ms: for
 * what must come at once, as the end of a cancelled read does. Rounds are
 * this process's own, so one the machine gives no time counts none.
 */
export function soon<T>(work: Promise<T>, what: string, rounds = 50): Promise<T> {
  let over = false;
  const late = async (): Promise<never> => {
    for (let round = 0; round < rounds && !over; round++) await pause(100);
    throw new Error(`Did not come within ${rounds} rounds of 100 ms: ${what}.`);
  };
  return Promise.race([work, late()]).finally(() => {
    over = true;
  });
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

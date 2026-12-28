import { readFileSync, writeFileSync } from "node:fs";

/** A file of the system's own; null where this system has none. */
function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Makes this process the one Linux ends first when memory runs out, before
 * the server that started it: one person's work is lost, and the server is
 * there to say so. Without effect elsewhere, or where it may not.
 */
export function endFirst(): void {
  try {
    writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {}
}

/** How many processes this machine has ended for want of memory since it started; 0 where it does not say. */
export function endedForMemory(): number {
  return Number(/^oom_kill (\d+)$/m.exec(read("/proc/vmstat") ?? "")?.[1] ?? 0);
}

import { readFileSync, writeFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";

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

/** Where the two versions of Linux's control groups keep what a container uses, and which of it is cache. */
const GROUPS = [
  {
    line: /^0::(.*)$/m,
    at: "/sys/fs/cgroup",
    used: "memory.current",
    cache: /^(?:inactive_file|active_file|slab_reclaimable) (\d+)$/gm,
  },
  {
    line: /^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(.*)$/m,
    at: "/sys/fs/cgroup/memory",
    used: "memory.usage_in_bytes",
    cache: /^(?:total_inactive_file|total_active_file) (\d+)$/gm,
  },
];

/** Bytes this process's container holds that the system cannot take back by dropping cache; null where unknown. */
function heldByContainer(root: string): number | null {
  const own = read(join(root, "/proc/self/cgroup")) ?? "";
  for (const { line, at, used, cache } of GROUPS) {
    const path = line.exec(own)?.[1];
    if (path === undefined) continue;
    // Within a container its own group is the root of what it sees, whatever the path says.
    for (const folder of [join(root, at, path), join(root, at)]) {
      const held = read(join(folder, used));
      const stat = read(join(folder, "memory.stat"));
      if (held === null || stat === null) continue;
      let cached = 0;
      for (const [, bytes] of stat.matchAll(cache)) cached += Number(bytes);
      return Number(held) - cached;
    }
  }
  return null;
}

/** Bytes of memory this process and those it starts may use: its container's limit, or the machine's all. */
export function memoryLimit(): number {
  // 0, or more than the machine has, where nothing limits this process.
  const limit = process.constrainedMemory();
  const machine = totalmem();
  return limit > 0 && limit < machine ? limit : machine;
}

/**
 * Bytes of memory left to this process and those it starts: the machine's,
 * or its container's where that has a limit and leaves less.
 * What holds files the system can read again counts as free, as it does
 * for the machine's. `root` is where the system's files are.
 */
export function freeMemory(root = "/"): number {
  // Elsewhere what is free leaves out what the system would take back at once.
  const machine = process.platform === "linux" ? freemem() : process.availableMemory();
  const limit = memoryLimit();
  if (limit === totalmem()) return machine;
  const held = heldByContainer(root);
  return held === null ? machine : Math.max(0, Math.min(machine, limit - held));
}

import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";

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

/** Where the two versions of Linux's control groups keep what a container may use, what it does, and which of it is cache. */
const GROUPS = [
  {
    line: /^0::(.*)$/m,
    at: "/sys/fs/cgroup",
    limit: "memory.max",
    used: "memory.current",
    cache: /^(?:inactive_file|active_file|slab_reclaimable) (\d+)$/gm,
    events: "memory.events",
  },
  {
    line: /^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(.*)$/m,
    at: "/sys/fs/cgroup/memory",
    limit: "memory.limit_in_bytes",
    used: "memory.usage_in_bytes",
    cache: /^(?:total_inactive_file|total_active_file) (\d+)$/gm,
    events: "memory.oom_control",
  },
];

/**
 * The folders of this process's control group and of those around it, the
 * innermost first, with the names of their files. Within a container its own
 * group is the root of what it sees, whatever the path says, so some of these
 * are not there.
 */
function* groups(root: string) {
  const own = read(join(root, "/proc/self/cgroup")) ?? "";
  for (const { line, at, ...files } of GROUPS) {
    const path = line.exec(own)?.[1];
    if (path === undefined) continue;
    for (let inner = join("/", path); ; inner = dirname(inner)) {
      yield { ...files, folder: join(root, at, inner) };
      if (inner === "/") break;
    }
  }
}

/**
 * How many processes the system has ended for want of memory: in this
 * process's container, or in the machine where the container does not say;
 * 0 where neither does.
 */
export function endedForMemory(root = "/"): number {
  const count = /^oom_kill (\d+)$/m;
  for (const { folder, events } of groups(root)) {
    const ended = count.exec(read(join(folder, events)) ?? "")?.[1];
    if (ended !== undefined) return Number(ended);
  }
  return Number(count.exec(read(join(root, "/proc/vmstat")) ?? "")?.[1] ?? 0);
}

/** Whether one processor or less is all there is here. Node counts a share below one as no limit. */
export function oneProcessor(root = "/"): boolean {
  for (const { folder } of groups(root)) {
    const [, quota, period] = /^(\d+) (\d+)/.exec(read(join(folder, "cpu.max")) ?? "") ?? [];
    if (Number(quota) <= Number(period)) return true;
  }
  return availableParallelism() === 1;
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
 * or its container's, or a group's around that, whichever leaves least.
 * What holds files the system can read again counts as free, as it does
 * for the machine's. `root` is where the system's files are.
 */
export function freeMemory(root = "/"): number {
  // Elsewhere what is free leaves out what the system would take back at once.
  let left = process.platform === "linux" ? freemem() : process.availableMemory();
  for (const { folder, limit, used, cache } of groups(root)) {
    const most = Number(read(join(folder, limit)) ?? Number.NaN);
    const held = Number(read(join(folder, used)) ?? Number.NaN);
    // Not a number where nothing limits the group, or it is not there.
    if (Number.isNaN(most - held)) continue;
    let cached = 0;
    for (const [, bytes] of (read(join(folder, "memory.stat")) ?? "").matchAll(cache))
      cached += Number(bytes);
    left = Math.min(left, most - held + cached);
  }
  return Math.max(0, left);
}

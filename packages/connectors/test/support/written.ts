import { setImmediate as turn } from "node:timers/promises";
import { inspect } from "node:util";
import { vi } from "vitest";
import type { ConnectContext } from "../../src/index.ts";

/** Written before the work, and so heard: what is not heard afterwards was not written. */
const HEARD = "This line is heard.";

/**
 * Every line written while `work` runs, by whatever a driver could write
 * with: `console`, the process's own outputs, a warning of Node's, and
 * `ConnectContext.engineEnded`, the only thing its context gives it for the
 * operator's log. A driver is given no logger, so one that keeps to its
 * context writes nothing.
 */
export async function written(
  context: ConnectContext,
  work: (context: ConnectContext) => Promise<void>,
): Promise<string[]> {
  const lines: string[] = [];
  const hear = (...parts: unknown[]) => {
    const texts = parts.map((part) =>
      typeof part === "string" ? part : inspect(part, { depth: null }),
    );
    lines.push(texts.join(" "));
  };
  const output = (text: unknown) => {
    hear(text);
    return true;
  };
  const spies = [
    ...(["debug", "error", "info", "log", "trace", "warn"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(hear),
    ),
    vi.spyOn(process.stdout, "write").mockImplementation(output),
    vi.spyOn(process.stderr, "write").mockImplementation(output),
  ];
  process.on("warning", hear);
  try {
    console.log(HEARD);
    process.stderr.write(HEARD);
    if (lines.splice(0).join() !== `${HEARD},${HEARD}`) throw new Error("Nothing can be heard.");
    await work({ ...context, engineEnded: hear });
    // A warning is told of in the turn after the one it was given in.
    await turn();
  } finally {
    process.off("warning", hear);
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

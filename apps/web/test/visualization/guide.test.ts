// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every block of code in "Adding a chart type" (docs/extending.md) is
 * held by the file it names in the comment over it, word for word: those
 * files are type-checked and run by the tests, so the guide's examples
 * compile and work, and cannot drift from what does.
 */

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const GUIDE = readFileSync(`${ROOT}docs/extending.md`, "utf8");

/** The section of the guide about chart types. */
function section(text: string): string {
  const start = text.indexOf("## Adding a chart type");
  const end = text.indexOf("\n## ", start + 1);
  if (start === -1) throw new Error("The guide has no section on adding a chart type.");
  return text.slice(start, end === -1 ? undefined : end);
}

interface Block {
  language: string;
  /** The file the comment over it names, if any. */
  heldBy: string | undefined;
  lines: string[];
  /** Where the block starts in the section, for the failure's words. */
  line: number;
}

/** The fenced blocks of a text, each with the file its comment names. */
function blocks(text: string): Block[] {
  const found: Block[] = [];
  const lines = text.split("\n");
  for (let at = 0; at < lines.length; at++) {
    const open = /^(\s*)```(\w+)\s*$/.exec(lines[at] ?? "");
    if (open === null) continue;
    const indent = open[1]?.length ?? 0;
    const body: string[] = [];
    let end = at + 1;
    while (end < lines.length && (lines[end] ?? "").trim() !== "```") {
      body.push((lines[end] ?? "").slice(indent));
      end++;
    }
    const before = lines
      .slice(Math.max(0, at - 2), at)
      .map((line) => /<!-- held by (\S+) -->/.exec(line)?.[1])
      .find((path) => path !== undefined);
    found.push({ language: open[2] ?? "", heldBy: before, lines: body, line: at + 1 });
    at = end;
  }
  return found;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * Whether `lines` stand in `file` as consecutive lines, each as written,
 * indented alike among themselves (the block may be set further in or out
 * than the file sets it).
 */
function holds(file: string, lines: readonly string[]): boolean {
  const all = file.split("\n").map((line) => line.trimEnd());
  const wanted = lines.map((line) => line.trimEnd());
  const first = wanted[0] ?? "";
  for (let start = 0; start + wanted.length <= all.length; start++) {
    const shift = indentOf(all[start] ?? "") - indentOf(first);
    const same = wanted.every((line, offset) => {
      const there = all[start + offset] ?? "";
      if (line.trim() === "") return there.trim() === "";
      return there.trimStart() === line.trimStart() && indentOf(there) - indentOf(line) === shift;
    });
    if (same) return true;
  }
  return false;
}

describe("the guide to adding a chart type", () => {
  const found = blocks(section(GUIDE));

  it("has code to hold", () => {
    expect(found.filter((block) => block.language === "ts").length).toBeGreaterThan(5);
  });

  it("takes every block of TypeScript from a file the tests type-check and run", () => {
    const faults: string[] = [];
    for (const block of found.filter((each) => each.language === "ts")) {
      if (block.heldBy === undefined) {
        faults.push(`the block at line ${block.line} names no file that holds it`);
        continue;
      }
      const path = `${ROOT}${block.heldBy}`;
      if (!existsSync(path)) {
        faults.push(`the block at line ${block.line}: there is no ${block.heldBy}`);
        continue;
      }
      if (!/\/test\/|\/src\//.test(block.heldBy)) {
        faults.push(`the block at line ${block.line}: ${block.heldBy} is not checked`);
      }
      if (!holds(readFileSync(path, "utf8"), block.lines)) {
        faults.push(`the block at line ${block.line} is not in ${block.heldBy} as written`);
      }
    }
    expect(faults).toEqual([]);
  });

  it("names commands that run", () => {
    const faults: string[] = [];
    for (const block of found.filter((each) => each.language === "sh")) {
      for (const line of block.lines) {
        const command = line.replace(/#.*$/, "").trim();
        if (command === "") continue;
        // A command may have settings written before it.
        const filtered = /^(?:[A-Z_]+=\S+ )*pnpm --filter (\S+) (\S+)$/.exec(command);
        if (filtered === null) {
          faults.push(`a command not held: ${command}`);
          continue;
        }
        const [, name, script] = filtered;
        const where = { "@novi/viz": "packages/viz", "@novi/web": "apps/web" }[name ?? ""];
        const manifest =
          where === undefined
            ? undefined
            : (JSON.parse(readFileSync(`${ROOT}${where}/package.json`, "utf8")) as {
                scripts?: Record<string, string>;
              });
        if (manifest?.scripts?.[script ?? ""] === undefined) {
          faults.push(`${command}: no such package or script`);
        }
      }
    }
    expect(faults).toEqual([]);
  });

  it("finds a block that drifted from its file", () => {
    const drifted = blocks(
      [
        "## Adding a chart type",
        "",
        "<!-- held by apps/web/test/visualization/dot-plot/definition.ts -->",
        "```ts",
        'export const dotPlot: VisualizationDefinition = { id: "dots" };',
        "```",
      ].join("\n"),
    )[0];
    if (drifted === undefined) throw new Error("No block read.");
    const file = readFileSync(`${ROOT}${drifted.heldBy}`, "utf8");
    expect(holds(file, drifted.lines)).toBe(false);
    expect(holds(file, ['  id: "dot-plot",', '  name: "Dot plot",'])).toBe(true);
    expect(holds(file, ['  id: "dot-plot",', '    name: "Dot plot",'])).toBe(false);
  });
});

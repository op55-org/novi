import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Every block of code in "Adding a data source engine" (docs/extending.md)
 * is held by the file named in the comment over it, word for word: those
 * files are type-checked, and run by the tests where they run, so the
 * guide's code compiles and cannot drift from what does. Its commands name
 * packages and files that exist. (The same check holds "Adding a chart
 * type", in `apps/web/test/visualization/guide.test.ts`.)
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GUIDE = readFileSync(`${ROOT}docs/extending.md`, "utf8");

/** The section of the guide about engines. */
function section(text: string): string {
  const start = text.indexOf("## Adding a data source engine");
  const end = text.indexOf("\n## ", start + 1);
  if (start === -1) throw new Error("The guide has no section on adding a data source engine.");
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
    const heldBy = lines
      .slice(Math.max(0, at - 2), at)
      .map((line) => /<!-- held by (\S+) -->/.exec(line)?.[1])
      .find((path) => path !== undefined);
    found.push({ language: open[2] ?? "", heldBy, lines: body, line: at + 1 });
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

/** The package directory of each workspace package by name. */
const PACKAGES: Record<string, string> = {
  "@novi/connectors": "packages/connectors",
  "@novi/sql": "packages/sql",
  "@novi/server": "apps/server",
};

describe("the guide to adding a data source engine", () => {
  const found = blocks(section(GUIDE));

  it("has code to hold", () => {
    expect(found.filter((block) => block.language === "ts").length).toBeGreaterThanOrEqual(3);
  });

  it("takes every block of TypeScript from a file the type checker reads", () => {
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

  it("names commands that run, on files that are there", () => {
    const faults: string[] = [];
    for (const block of found.filter((each) => each.language === "sh")) {
      for (const line of block.lines) {
        const command = line.replace(/#.*$/, "").trim();
        if (command === "" || /^export NOVI_TEST_[A-Z_]+=\S+$/.test(command)) continue;
        const filtered = /^pnpm --filter (\S+) (test|exec vitest run (\S+))$/.exec(command);
        const where = PACKAGES[filtered?.[1] ?? ""];
        if (filtered === null || where === undefined) {
          faults.push(`a command not held: ${command}`);
          continue;
        }
        const file = filtered[3];
        if (file !== undefined && !existsSync(`${ROOT}${where}/${file}`)) {
          faults.push(`${command}: there is no ${where}/${file}`);
        }
      }
    }
    expect(faults).toEqual([]);
  });

  it("finds a block that drifted from its file", () => {
    const drifted = blocks(
      [
        "<!-- held by packages/connectors/test/example/batches.ts -->",
        "```ts",
        "const meter = new ByteMeter(options.maxRows);",
        "```",
      ].join("\n"),
    )[0];
    if (drifted?.heldBy === undefined) throw new Error("No block read.");
    const file = readFileSync(`${ROOT}${drifted.heldBy}`, "utf8");
    expect(holds(file, drifted.lines)).toBe(false);
    expect(
      holds(file, ["const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);"]),
    ).toBe(true);
  });
});

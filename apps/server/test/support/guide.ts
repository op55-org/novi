import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GUIDE = fileURLToPath(new URL("../../../../docs/running.md", import.meta.url));

/**
 * The commands a section of the guide to running Novi (`docs/running.md`)
 * gives, in order: every line of its `sh` blocks, one that goes on over
 * several joined into one, comments left out. For a test that follows the
 * guide, so that the guide is what it tests; a section that is not there,
 * or gives no command, fails the test.
 */
export function guideCommands(heading: string): string[] {
  const guide = readFileSync(GUIDE, "utf8");
  const start = guide.indexOf(`\n### ${heading}\n`);
  if (start < 0) throw new Error(`The guide has no section "${heading}".`);
  const rest = guide.slice(start + 1);
  const end = rest.slice(1).search(/\n#{2,3} /);
  const section = end < 0 ? rest : rest.slice(0, end + 1);
  const commands = [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gm)]
    .flatMap(([, block = ""]) => block.replace(/\s*\\\n\s*/g, " ").split("\n"))
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  if (commands.length === 0) throw new Error(`The guide's section "${heading}" gives no command.`);
  return commands;
}

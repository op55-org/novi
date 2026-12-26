import type { DatabasePosition } from "../../errors.ts";

/** Where in `text` a line and a column, each from 1, are, in characters. */
export function positionIn(
  text: string,
  line: number,
  column: number,
): DatabasePosition | undefined {
  const lines = text.split("\n");
  if (line < 1 || line > lines.length) return undefined;
  const before = lines.slice(0, line - 1).reduce((sum, each) => sum + [...each].length + 1, 0);
  return { at: before + column, unit: "character" };
}

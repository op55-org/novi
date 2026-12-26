import { rowWindow } from "../src/compile/window.ts";
import { type Dialect, render } from "../src/index.ts";

/** How a dialect limits a select's rows: at its end, or at its head (`Dialect.window`). */

/** What follows `SELECT` and what follows its last clause, for `rows` rows after `skip`; empty where nothing does. */
export function limitText(
  dialect: Dialect,
  rows: number,
  { skip = 0, ordered = false }: { skip?: number; ordered?: boolean } = {},
): { head: string; tail: string } {
  const { head, tail } = rowWindow(dialect, rows, skip, ordered);
  return { head: render(head, dialect).text, tail: render(tail, dialect).text };
}

/** `SELECT columns`, limited to `rows` rows, as a person writes it in the dialect. */
export function selectLimited(dialect: Dialect, columns: string, rows: number): string {
  const { head, tail } = limitText(dialect, rows);
  return ["SELECT", head, columns, tail].filter((part) => part !== "").join(" ");
}

/** Whether a statement's own select, not a part of it, is limited to `rows` rows, and nothing else is. */
export function limitsWhole(dialect: Dialect, text: string, rows: number): boolean {
  const { head, tail } = limitText(dialect, rows);
  const written = tail === "" ? head : tail;
  if (text.split(written).length !== 2) return false;
  return tail === "" ? text.startsWith(`SELECT ${head} `) : text.trimEnd().endsWith(tail);
}

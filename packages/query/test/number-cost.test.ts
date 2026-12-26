import { decimalDigits, numberValue } from "@novi/core";
import { describe, expect, it } from "vitest";
import { numberLiteral } from "../src/index.ts";

/**
 * What reading a number costs: a request sends its text, so the work grows with the text's length
 * and not with its square, also for a text that is refused only at its last character.
 */

const LENGTH = 20_000;
const PIECES = 40;

const run = (character: string, length: number) => character.repeat(length);

const texts: [string, (length: number) => string][] = [
  ["zeroes before a last digit", (n) => `1${run("0", n)}1`],
  ["the same as a fraction", (n) => `0.1${run("0", n)}1`],
  ["the same with an exponent that takes them back", (n) => `1${run("0", n)}1e-${n + 1}`],
  ["zeroes alone", (n) => run("0", n)],
  ["digits alone", (n) => run("1", n)],
  ["digits, and an exponent without its number", (n) => `${run("1", n)}e`],
  ["digits, a point, digits, and a letter", (n) => `${run("1", n / 2)}.${run("1", n / 2)}x`],
  ["an exponent of digits, and a letter", (n) => `1e${run("1", n)}x`],
  ["blanks before a letter", (n) => `${run(" ", n)}x`],
  ["a digit among blanks, and a letter", (n) => `${run(" ", n / 2)}1${run(" ", n / 2)}x`],
];

/** The least of a few runs, in milliseconds: what else the machine does only adds to one. */
function least(work: () => void): number {
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    work();
    return performance.now() - start;
  });
  return Math.min(...times);
}

describe.each<[string, (text: string) => unknown]>([
  ["a number in a formula or a rule", numberLiteral],
  ["a filter's number", numberValue],
  ["a number's digits", decimalDigits],
])("%s", (_, read) => {
  // Read in one piece or in forty, the same characters are the same work; were each character to
  // cost as many steps as there are others, one piece would take forty times as long.
  it.each(texts)("costs what its length does: %s", (_, text) => {
    const whole = text(LENGTH);
    const piece = text(LENGTH / PIECES);
    const pieces = least(() => {
      for (let n = 0; n < PIECES; n++) read(piece);
    });
    expect(least(() => read(whole)) / pieces).toBeLessThan(8);
  });
});

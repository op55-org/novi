import type { ColumnData } from "@novi/core";
import { valueBytes } from "./batch-bytes.ts";

/**
 * How a long column of text is held in memory: as its values' JSON, some
 * hundreds of values in one string. A short text of its own costs V8 32
 * bytes and more, whatever is in it, and a dictionary's code 8, so millions
 * of them take several times their count (`valueBytes`); in one string they
 * take what they are sent as. A short column is held as a result carries it.
 *
 * Strings and not bytes: bytes lie outside V8's heap, where blocks this
 * small leave the C library's memory in pieces it does not give back.
 */

/** Consecutive values of a column. */
export interface HeldPart<T> {
  rows: number;
  /** What its values count (`valueBytes`). */
  bytes: number;
  /** Their JSON, a list; or the values themselves, where they take less so. */
  json: string | T[];
}

/** A long column of text, or of a dictionary's codes. */
export interface HeldValues<T> {
  parts: HeldPart<T>[];
  /** Of all its parts. */
  rows: number;
  bytes: number;
}

/**
 * A column's values as they are held: as a result carries them, or a long
 * one of text packed. Plain objects, so a result is serialized as it is.
 */
export type HeldData =
  | ColumnData
  | HeldValues<string | null>
  | { codes: number[] | HeldValues<number>; dictionary: string[] };

/** The values of one part. */
export function partValues<T>({ json }: HeldPart<T>): T[] {
  return typeof json === "string" ? JSON.parse(json) : json;
}

/** A column's values as a result carries them: what reads values goes through this. */
export function plainData(data: HeldData): ColumnData {
  if ("parts" in data) return data.parts.flatMap(partValues);
  if (!("dictionary" in data)) return data;
  const { codes, dictionary } = data;
  return { codes: "parts" in codes ? codes.parts.flatMap(partValues) : codes, dictionary };
}

/** A part ends once its texts have this many characters, or a text as long is kept apart. */
const PART_UNITS = 4096;
/** Or once it holds this many values: until then each is held by itself. */
const PART_VALUES = 256;

/**
 * Characters past Latin-1. Node holds a string with one of them at two bytes
 * a character, and any other at one: a single curly quote doubles its part.
 */
const WIDE = /[\u0100-\uffff]/;

/** What a part in one string takes beside its characters: 80 to 90 bytes, measured. */
const PART_BYTES = 90;

/** About what a part takes in memory in one string, its JSON. */
export function packedBytes(json: string): number {
  return PART_BYTES + json.length * (WIDE.test(json) ? 2 : 1);
}

/** What values take each by itself, at the least: 16 bytes for a text, and its characters. */
function bytesApart(values: readonly unknown[]): number {
  let bytes = 0;
  for (const value of values) {
    bytes += typeof value === "string" ? 16 + value.length * (WIDE.test(value) ? 2 : 1) : 8;
  }
  return bytes;
}

/** Collects a column's values, packing them as they come. */
export class ValuePacker<T extends string | number | null> {
  #parts: HeldPart<T>[] = [];
  #loose: T[] = [];
  #units = 0;

  add(value: T): void {
    const units = typeof value === "string" ? value.length : 0;
    if (units >= PART_UNITS) {
      this.#pack();
      this.#parts.push({ rows: 1, bytes: valueBytes(value), json: [value] });
      return;
    }
    this.#loose.push(value);
    this.#units += units;
    if (this.#units >= PART_UNITS || this.#loose.length >= PART_VALUES) this.#pack();
  }

  #pack(): void {
    const rows = this.#loose.length;
    if (rows === 0) return;
    const json = JSON.stringify(this.#loose);
    // Text and a missing one count as their JSON and a comma; a number as the longest there is.
    const numbers = typeof this.#loose[0] === "number";
    const bytes = numbers ? rows * valueBytes(0) : Buffer.byteLength(json) - 1;
    const packed = packedBytes(json);
    // Apart they take 8 bytes each and their characters or more, so most parts need no closer look.
    const apart = !numbers && packed > this.#units + 8 * rows && bytesApart(this.#loose) < packed;
    this.#parts.push({ rows, bytes, json: apart ? this.#loose : json });
    this.#loose = [];
    this.#units = 0;
  }

  /** What was added, a part at a time. */
  *each(): Generator<T[]> {
    for (const part of this.#parts) yield partValues(part);
    yield this.#loose;
  }

  /** The column; nothing is added after. One that filled no part is as a result carries it. */
  finish(): T[] | HeldValues<T> {
    if (this.#parts.length === 0) return this.#loose;
    this.#pack();
    const sum = (of: "rows" | "bytes") => this.#parts.reduce((all, part) => all + part[of], 0);
    return { parts: this.#parts, rows: sum("rows"), bytes: sum("bytes") };
  }
}

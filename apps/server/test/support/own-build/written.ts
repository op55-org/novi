import { createFunctions, type FunctionWriter, sql } from "@novi/sql";
import { cube, position } from "./functions.ts";

const instr: FunctionWriter = ({ args: [text, piece], unsupported }) =>
  text && piece
    ? { sql: sql`instr(${text.sql}, ${piece.sql})`, type: "integer" }
    : unsupported("Position needs a text and a piece of it.");

export const functions = createFunctions([
  { definition: cube },
  { definition: position, writers: { till: instr, sqlite: instr, duckdb: instr } },
]);

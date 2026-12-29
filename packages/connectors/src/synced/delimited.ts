import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { DuckDBConnection, DuckDBDataChunk } from "@duckdb/node-api";
import {
  type FileChoices,
  type FileReading,
  type FileSample,
  type FileType,
  isNoviError,
  NoviError,
} from "@novi/core/engine";
import { allowedName, NAME_MAX } from "./names.ts";
import type { SyncedColumn } from "./types.ts";

type Column = FileReading["columns"][number];
const invalid = (message: string) =>
  new NoviError("invalid-request", message, { details: { discardWorking: true } });
const encoding = "Save the file as UTF-8 delimited text and upload it again.";
// A file of line ends alone holds nothing to read: the words a file of no bytes is refused with.
const empty = "This file is empty. Choose a file with rows to read.";
const format =
  "Check the quotes and give each row the same number of fields. Save the file as UTF-8 CSV.";

// The sniffer guesses a dialect. Its padded width can include the very
// field we should refuse. Use the physical records to set read_csv's
// width, retaining at most three records' dimensions and no field values.
// `widthOnly` stops once they have, for a file whose other records are known to fit.
async function recordWidth(
  file: string,
  delimiter: string | undefined,
  header: boolean,
  widthOnly = false,
) {
  type RecordSize = { line: number; width: number; trailing: boolean };
  const first: RecordSize[] = [];
  const fits = (row: RecordSize, width: number) =>
    row.width === width || (row.width === width + 1 && row.trailing);
  let expected = 0;
  function check(row: RecordSize) {
    if (!fits(row, expected))
      throw invalid(
        `The row on line ${row.line} has too ${row.width > expected ? "many" : "few"} fields. Give each row ${expected === 1 ? "1 field" : `${expected} fields`} and upload the file again.`,
      );
  }
  function chooseWidth() {
    // A heading sets the width. Without one, don't blame the second
    // record just because the first is different. Two must agree.
    const candidates = first
      .map((r) => r.width)
      .filter((w) => first.filter((r) => fits(r, w)).length >= Math.min(first.length, 2));
    expected = header ? (first[0]?.width ?? 0) : Math.min(...candidates);
    if (!Number.isFinite(expected)) throw invalid(format);
    for (const row of first) check(row);
  }
  let line = 1,
    start = 1,
    width = 1,
    opening = 0;
  let record = false,
    trailing = false,
    closing = false,
    carriageReturn = false;
  const end = () => {
    if (record) {
      const row = { line: start, width, trailing };
      if (expected) check(row);
      else {
        first.push(row);
        if (header || first.length === 3) chooseWidth();
      }
    }
    width = 1;
    trailing = false;
    record = false;
    start = line + 1;
  };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const bytes of createReadStream(file)) {
      const text = decoder.decode(bytes, { stream: true });
      if (text.includes("\0") || text.includes("PK\x03\x04")) throw invalid(encoding);
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        const paired = carriageReturn && char === "\n";
        carriageReturn = char === "\r";
        if (paired) continue;
        // A second quote escapes the first, even across a chunk boundary.
        if (closing) {
          closing = false;
          if (char === '"') continue;
          opening = 0;
        }
        if (carriageReturn || char === "\n") {
          if (!opening) end();
          line++;
          continue;
        }
        record = true;
        trailing = !opening && char === delimiter;
        if (trailing) width++;
        if (char === '"') {
          if (opening) closing = true;
          else opening = line;
        }
      }
      if (widthOnly && expected) return expected;
    }
    decoder.decode();
  } catch (error) {
    if (error instanceof TypeError) throw invalid(encoding);
    throw error;
  }
  if (opening && !closing)
    throw invalid(`Close the quote opened on line ${opening} and upload the file again.`);
  if (record) end();
  if (!expected && first.length) chooseWidth();
  if (!expected) throw invalid(empty);
  return expected;
}

/** A private instance per file. The copy writer sees native chunks, never a CSV statement. */
async function read<T>(file: string, work: (db: DuckDBConnection) => Promise<T>): Promise<T> {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(":memory:", {
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    allow_community_extensions: "false",
    allow_unsigned_extensions: "false",
    allow_persistent_secrets: "false",
    home_directory: "/nonexistent",
    secret_directory: "/nonexistent",
    threads: "1",
    memory_limit: "384MB",
    temp_directory: "",
  });
  const db = await instance.connect();
  try {
    await db.run("SET allowed_paths=[$1]", [file]);
    await db.run("SET enable_external_access=false");
    await db.run("SET lock_configuration=true");
    return await work(db);
  } catch (error) {
    if (isNoviError(error)) throw error;
    // The reader's diagnostic may include a line of the file or a server path.
    const message = error instanceof Error ? error.message : "";

    if (/Maximum line size of [0-9]+ bytes exceeded\. Actual Size: *[0-9]+ bytes/i.test(message))
      throw invalid("A row is longer than 2 MB. Shorten it and upload the file again.");
    throw invalid(format);
  } finally {
    db.closeSync();
    instance.closeSync();
  }
}

/** Names are decided in file order, including the columns the person may put back. */
function names(header: readonly unknown[], choices: FileChoices) {
  const seen = new Set<string>();
  return header.map((value, i) => {
    const base = allowedName(
      (choices.columns?.[i]?.name ?? String(value ?? "")).trim() || `Column ${i + 1}`,
    );
    let name = base;
    for (let n = 2; seen.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name =
        Array.from(base)
          .slice(0, NAME_MAX - suffix.length)
          .join("") + suffix;
    }
    seen.add(name.toLowerCase());
    return name;
  });
}

// Only generated ordinals and fixed SQL fragments are used for the reader's schema.
// Delimiter and path are bound, and a header is read as data to preserve duplicates.
// With one column DuckDB returns blank lines as nulls. Read the heading
// as the first nonblank record even when a file starts with blank lines.
const source = (width: number, header: boolean) =>
  `(select * from read_csv($1,auto_detect=false,compression='none',parallel=false,hive_partitioning=false,header=false,delim=$2,allow_quoted_nulls=false,columns={${Array.from({ length: width }, (_, i) => `c${i}:'VARCHAR'`).join(",")}}) ${width === 1 ? "where c0 is not null" : ""} ${header ? "offset 1" : ""})`;
const numberPattern = "'[+-]?[0-9]+([.][0-9]+)?'";
// Regular expressions in DuckDB use RE2. Spell out years instead of a
// lookahead, and the Gregorian leap rule (centuries only if divisible by 400).
const year = "([1-9][0-9]{3}|0[1-9][0-9]{2}|00[1-9][0-9]|000[1-9])";
const fourth = "(0[48]|[2468][048]|[13579][26])";
const leap = `([0-9]{2}${fourth}|${fourth}00)`;
function calendar(order: "date" | "month-first" | "day-first") {
  const pair = (y: string, m: string, d: string) =>
    order === "date"
      ? `${y}-${m}-${d}`
      : order === "day-first"
        ? `${d}/${m}/${y}`
        : `${m}/${d}/${y}`;
  const zero = order === "date" ? "0" : "0?";
  return (
    "(" +
    [
      pair(year, `(${zero}[1-9]|1[0-2])`, `(${zero}[1-9]|1[0-9]|2[0-8])`),
      pair(year, `(${zero}[13-9]|1[0-2])`, "(29|30)"),
      pair(year, `(${zero}[13578]|1[02])`, "31"),
      pair(leap, `${zero}2`, "29"),
    ].join("|") +
    ")"
  );
}
const iso = calendar("date");
const time = `${iso}[T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?`;
const offset = "(Z|[+-](0[0-9]|1[0-4])(:?[0-5][0-9])?)";
function convert(c: string, type: FileType, scale: number): string {
  if (!Number.isInteger(scale) || scale < 0 || scale > 38) throw invalid(format);
  const cast = (pattern: string, as: string) =>
    `if(regexp_full_match(${c},${pattern}),try_cast(${c} as ${as}),null)`;
  switch (type) {
    case "text":
      return c;
    case "integer":
      return cast("'[+-]?[0-9]+'", "bigint");
    case "decimal":
      // Questions return decimals as doubles. Never offer a reading that loses digits there.
      return `if(length(split_part(${c},'.',2))<=${scale} and length(ltrim(replace(${c},'.',''),'+-0'))<=15,${cast(numberPattern, `decimal(38,${scale})`)},null)`;
    case "boolean":
      return cast("'(?i:true|false|yes|no|1|0)'", "boolean");
    case "date":
      return cast(`'${iso}'`, "date");
    case "day-first":
    case "month-first": {
      const pattern = type === "day-first" ? "%d/%m/%Y" : "%m/%d/%Y";
      return `if(regexp_full_match(${c},'${calendar(type)}'),try_strptime(${c},'${pattern}')::date,null)`;
    }
    case "local":
    case "instant": {
      const zone = type === "instant" ? offset : "";
      const as = type === "instant" ? "timestamptz" : "timestamp";
      // Truncate before the cast, including instants just before the epoch.
      return `if(regexp_full_match(${c},'${time}${zone}'),try_cast(regexp_replace(${c},'([.][0-9]{3})[0-9]+','\\1') as ${as}),null)`;
    }
  }
}

// One vote per nonmissing value, intersected over the whole column. An integer
// with zeros in front can be an identifier, even amongst ordinary numbers.
const kinds = [
  "integer",
  "decimal",
  "boolean",
  "date",
  "day-first",
  "month-first",
  "local",
  "instant",
] as const;
// A column's type is found in one pass over every value, and no value is tried against a
// kind its characters rule out: only words begin at ":" or after it, only times hold a
// ":", only slash dates a "/", and the other dates are ten characters. Each test must let
// through all that `convert` takes for its kinds, or a value loses a vote it had.
const NUMBER = 2 ** kinds.length;
function votes(c: string) {
  const vote = (type: (typeof kinds)[number]) =>
    `if((${convert(c, type, 0)}) is not null,${2 ** kinds.indexOf(type)},0)`;
  return `case when ${c} is null then null
    when ${c}>=':' then if(strlen(${c})<=5,${vote("boolean")},0)
    when contains(${c},':') then ${vote("local")}+${vote("instant")}
    when contains(${c},'/') then ${vote("day-first")}+${vote("month-first")}
    when strlen(${c})=10 and (${convert(c, "date", 0)}) is not null then ${2 ** kinds.indexOf("date")}
    when regexp_full_match(${c},${numberPattern}) then ${NUMBER}+if(regexp_matches(${c},'^[+-]?0[0-9]'),0,
      ${2 ** kinds.indexOf("decimal")}+${vote("integer")}+if(${c} in ('0','1'),${2 ** kinds.indexOf("boolean")},0))
    else 0 end`;
}
/**
 * The kinds every value of a column fits, and the most digits its numbers have after the
 * point and before it, from the column and its `votes`. The digits before it are counted
 * only for numbers without zeros in front: with one that has them, no kind fits.
 */
function profile(c: string, vote: string) {
  const whole = `split_part(${c},'.',1)`;
  return `bit_and(${vote}),
    max(if(${vote}>=${NUMBER} and contains(${c},'.'),strlen(${c})-instr(${c},'.'),0)),
    max(if(${vote}>${NUMBER},if(${whole} in ('0','+0','-0'),0,strlen(${whole})-if(${c}<'0',1,0)),0))`;
}

/**
 * What a whole reading of a file finds that no correction changes: its rows, and for
 * each column what `profile` gives. It holds no value of the file.
 */
interface Facts {
  version: 1;
  rows: number;
  columns: [fits: number, scale: number, whole: number][];
}
/** More than 2,000 columns can need, each number being at most a 2 MB row's length. */
const FACTS_BYTES = 48 * 1024;
/**
 * What facts are for: one file's bytes, one way to read them, and the rules that found them,
 * by their own text. A copy that keeps a file's time of writing has its own time of change.
 */
export async function factsOf(file: string, delimiter: string, header: boolean, engine: unknown) {
  const { size, mtimeNs, ctimeNs } = await stat(file, { bigint: true });
  const rules = [engine, votes("c"), profile("c", "v"), source(1, header), recordWidth, findFacts];
  return [size, mtimeNs, ctimeNs, delimiter, header, ...rules].join("\n");
}
/** Facts as they are kept: a digest of what they are for and of themselves, then themselves. */
export const sealed = (of: string, body: string) =>
  `${createHash("sha256").update(`${of}\n${body}`).digest("hex")}\n${body}`;
/** The facts kept at a path, if they are `of` this reading and as `findFacts` could have found them. */
async function keptFacts(path: string, of: string, file: string): Promise<Facts | undefined> {
  try {
    const kept = await stat(path);
    if (!kept.isFile() || kept.size > FACTS_BYTES) return;
    const text = await readFile(path, "utf8");
    const body = text.slice(text.indexOf("\n") + 1);
    if (text !== sealed(of, body)) return;
    const { version, rows, columns } = JSON.parse(body) as Facts;
    // A row and each digit take at least a byte of the file.
    const { size } = await stat(file);
    const upTo = (most: number, n: unknown) =>
      Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= most;
    const sound =
      version === 1 &&
      upTo(size, rows) &&
      columns.every(
        ([fits, scale, whole]) =>
          upTo(2 * NUMBER - 1, fits) && upTo(size, scale) && upTo(size, whole),
      );
    const facts: Facts = { version, rows, columns: columns.map(([a, b, c]) => [a, b, c]) };
    // Written again it is the same text: nothing else was in it.
    if (sound && JSON.stringify(facts) === body) return facts;
  } catch {
    // Facts that cannot be read are none.
  }
}
/** Facts save a reading and nothing else, so a draft goes on where they cannot be written. */
async function keepFacts(path: string, of: string, facts: Facts) {
  const part = `${path}.${randomUUID()}`;
  try {
    await writeFile(part, sealed(of, JSON.stringify(facts)), { mode: 0o600 });
    await rename(part, path);
  } catch {
    await rm(part, { force: true }).catch(() => {});
  }
}
async function findFacts(
  query: (sql: string) => Promise<unknown[][]>,
  width: number,
  from: string,
): Promise<Facts> {
  const facts: Facts = { version: 1, rows: 0, columns: [] };
  // Keep the plan and aggregate state bounded even on a very wide file.
  for (let at = 0; at < width; at += 64) {
    const group = Array.from({ length: Math.min(64, width - at) }, (_, i) => at + i);
    const stats =
      (
        await query(
          `select count(*),${group.map((i) => profile(`c${i}`, `v${i}`)).join(",")} from (select ${group.map((i) => `c${i},${votes(`c${i}`)} v${i}`).join(",")} from ${from})`,
        )
      )[0] ?? [];
    facts.rows = Number(stats[0]);
    group.forEach((_, j) => {
      const stat = (n: number) => Number(stats[3 * j + n] ?? 0);
      facts.columns.push([stat(1), stat(2), stat(3)]);
    });
  }
  return facts;
}

/** Bounds on an unconfirmed file, before it is in any data source. */
export interface SampleOptions {
  file: string;
  /** Where what the first reading finds is kept, so that a correction need not read it all again. */
  facts?: string;
  choices: FileChoices;
  maxColumns: number;
  maxRows: number;
  maxBytes: number;
}

/**
 * Inspect the whole file with the reader that writes it. Only short samples leave the writer.
 * With the facts of an earlier look, only the values that do not fit a corrected type are counted.
 */
export async function sampleFile({
  file,
  facts: path,
  choices,
  maxColumns,
  maxRows,
  maxBytes,
}: SampleOptions): Promise<FileSample> {
  const { jsonRows } = await import("../drivers/duckdb/text.ts");
  return read(file, async (db) => {
    const [sniff] = await jsonRows(
      db,
      `select Delimiter,HasHeader,version() from sniff_csv($1,sample_size=1024,compression='none',comment='',quote='"',escape='"',null_padding=true)`,
      [file],
    ).catch(async (error) => {
      // Even when no dialect was detected, report invalid bytes and
      // unfinished quotes without guessing which separator was used.
      await recordWidth(file, undefined, false);
      throw error;
    });
    const delimiter = sniff?.[0];
    if (delimiter !== "," && delimiter !== ";" && delimiter !== "\t" && delimiter !== "|")
      throw invalid(format);
    const header = choices.header ?? sniff?.[1] === true;
    const of = path && (await factsOf(file, delimiter, header, sniff?.[2]));
    let known = path && of ? await keptFacts(path, of, file) : undefined;
    if (known && known.columns.length !== (await recordWidth(file, delimiter, header, true)))
      known = undefined;
    const width = known?.columns.length ?? (await recordWidth(file, delimiter, header));
    if (width > maxColumns || width > 2000)
      throw invalid(
        `A file can have at most ${maxColumns.toLocaleString("en-US")} columns. Remove columns or ask the operator about the column limit.`,
      );
    if (!width) throw invalid(format);
    const query = (sql: string) => jsonRows(db, sql, [file, delimiter]);
    const first = (await query(`select * from ${source(width, false)} limit 1`))[0];
    if (!first) throw invalid("This file has no rows. Choose another file.");
    const labels = names(header ? first : first.map(() => null), choices);
    const from = source(width, header);
    const facts = known ?? (await findFacts(query, width, from));
    if (path && of && !known) await keepFacts(path, of, facts);
    const columns: Column[] = [];
    const problems: FileSample["problems"] = [];
    // Whether every value is known to fit the column's type.
    const fitting: boolean[] = [];
    facts.columns.forEach(([mask, scale, whole], i) => {
      const edit = choices.columns?.[i];
      const fits = kinds.filter(
        (kind, n) => (mask & (1 << n)) !== 0 && (kind !== "decimal" || whole + scale <= 15),
      );
      const ambiguous = fits.includes("day-first") && fits.includes("month-first");
      const type = edit?.type ?? (ambiguous ? "text" : (fits[0] ?? "text"));
      columns.push({
        name: labels[i] ?? "",
        type,
        scale: type === "decimal" ? Math.min(38, scale) : 0,
        omit: edit?.omit ?? false,
        emptyInvalid: edit?.emptyInvalid ?? false,
      });
      problems.push({ count: 0, examples: [], ambiguous });
      fitting.push(type === "text" || fits.includes(type));
    });
    const corrections = columns.flatMap(({ type, scale, omit }, i) => {
      if (omit || fitting[i]) return [];
      const bad = `c${i} is not null and (${convert(`c${i}`, type, scale)}) is null`;
      return [
        {
          i,
          sql: `count(*) filter(where ${bad}),min(left(c${i},80)) filter(where ${bad}),max(left(c${i},80)) filter(where ${bad})`,
        },
      ];
    });
    for (let offset = 0; offset < corrections.length; offset += 64) {
      const group = corrections.slice(offset, offset + 64);
      const stats =
        (await query(`select ${group.map(({ sql }) => sql).join(",")} from ${from}`))[0] ?? [];
      group.forEach(({ i }, j) => {
        const problem = problems[i];
        if (!problem) return;
        problem.count = Number(stats[3 * j]);
        if (problem.count)
          problem.examples = [...new Set([String(stats[3 * j + 1]), String(stats[3 * j + 2])])];
      });
    }
    const sampleRows = Math.min(12, maxRows, Math.max(1, Math.floor(2400 / width)));
    const values: FileSample["values"] = [];
    let bytes = 0;
    // Render a correction as it will be stored. Keep a refused value visible
    // until the person agrees that an unreadable value may become missing.
    const cells = columns.map((column, i) => {
      const raw = `c${i}`;
      const text = `if(length(${raw})>256,left(${raw},255)||'…',${raw})`;
      if (column.omit || column.type === "text") return text;
      const value = `cast(${convert(raw, column.type, column.scale)} as varchar)`;
      return column.emptyInvalid ? value : `coalesce(${value},${text})`;
    });
    for (const row of await query(`select ${cells.join(",")} from ${from} limit ${sampleRows}`)) {
      const sample = row.map((value) => (value === null ? null : String(value)));
      bytes += Buffer.byteLength(JSON.stringify(sample));
      if (bytes > maxBytes) break;
      values.push(sample);
    }
    return {
      reading: { version: 1, delimiter, header, columns, rows: facts.rows },
      values,
      problems,
    };
  });
}

/**
 * How a file and its reading become rows. Raise it when the same file with
 * the same reading would give other rows (`convert`, the types they are
 * kept as): copies made before, finished or not, are then made again from
 * their files.
 */
export const LOAD_VERSION = 1;

/**
 * One immutable file's typed rows in the destination table's order, for a
 * stage after its order column (`staged`), which is left empty. A chunk is
 * `append`'s until it returns.
 */
export async function loadFile(
  file: string,
  reading: FileReading,
  columns: SyncedColumn[],
  staged: boolean,
  append: (chunk: DuckDBDataChunk) => void,
) {
  const { clearChunk } = await import("../drivers/duckdb/types.ts");
  return read(file, async (db) => {
    const byName = new Map(
      reading.columns.flatMap((c, i) => (c.omit ? [] : [[c.name, { c, i }] as const])),
    );
    const fields = columns.map((column) => {
      const found = byName.get(column.name);
      if (!found) throw invalid("The file no longer matches its table.");
      const { c, i } = found;
      const expression = convert(`c${i}`, c.type, c.scale);
      return c.emptyInvalid || c.type === "text"
        ? expression
        : `if(c${i} is not null and (${expression}) is null,error('Cannot convert value'),${expression})`;
    });
    const result = await db.stream(
      `select ${staged ? "null::bigint," : ""}${fields.join(",")} from ${source(reading.columns.length, reading.header)}`,
      [file, reading.delimiter],
    );
    let rows = 0;
    try {
      for (
        let chunk = await result.fetchChunk();
        chunk?.rowCount;
        chunk = await result.fetchChunk()
      ) {
        rows += chunk.rowCount;
        try {
          append(chunk);
        } finally {
          clearChunk(chunk);
        }
      }
    } finally {
      result.closeSync();
    }
    if (rows !== reading.rows)
      throw invalid("The file changed after the preview. Upload it again.");
    return rows;
  });
}

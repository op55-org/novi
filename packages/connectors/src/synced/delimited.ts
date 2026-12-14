import { createReadStream } from "node:fs";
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
const format =
  "Check the quotes and give each row the same number of fields. Save the file as UTF-8 CSV.";

// The CSV sniffer can sample past bad bytes, and strings with NUL cannot travel through
// the application database. Validate the byte stream independently of record boundaries.
async function checkText(file: string) {
  let quoted = false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const bytes of createReadStream(file)) {
      const text = decoder.decode(bytes, { stream: true });
      // An unterminated final record can be silently dropped beyond the sniffer's
      // sample. Doubled quotes leave parity unchanged, even across chunks.
      for (let i = text.indexOf('"'); i >= 0; i = text.indexOf('"', i + 1)) quoted = !quoted;
      // A binary database or Parquet file contains NUL or invalid UTF-8.
      // Its printable magic bytes alone can equally be a valid field name.
      if (text.includes("\0") || text.includes("PK\x03\x04")) throw invalid(encoding);
    }
    decoder.decode();
    if (quoted) throw await diagnose(file);
  } catch (error) {
    if (error instanceof TypeError) throw invalid(encoding);
    throw error;
  }
}

// DuckDB reports logical records (and with padding may blame the header).
// Only on a refusal, locate the fault in physical lines. Never decode fields
// here. A quoted newline advances the line but does not end the record.
async function diagnose(file: string, delimiter?: string) {
  let line = 1,
    start = 1,
    opening = 0,
    width = 1,
    expected = 0;
  let record = false,
    closing = false,
    carriageReturn = false;
  const end = () => {
    if (!expected) expected = width;
    if (width !== expected)
      throw invalid(
        `The row on line ${start} has too ${width > expected ? "many" : "few"} fields. Give each row ${expected} fields and upload the file again.`,
      );
    record = false;
    width = 1;
    start = line + 1;
  };
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    for (const char of String(chunk)) {
      const paired = carriageReturn && char === "\n";
      carriageReturn = char === "\r";
      if (paired) continue;
      record = true;
      // Only a following character distinguishes a closing quote from
      // the first half of a doubled one. Keep the original opening line.
      if (closing) {
        closing = false;
        if (char === '"') continue;
        opening = 0;
      }
      if (char === '"') {
        if (opening) closing = true;
        else opening = line;
      } else if (carriageReturn || char === "\n") {
        if (!opening) end();
        line++;
      } else if (!opening && char === delimiter) width++;
    }
  }
  if (opening && !closing)
    return invalid(`Close the quote opened on line ${opening} and upload the file again.`);
  if (record) end();
  return invalid(format);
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
const source = (width: number, header: boolean) =>
  `read_csv($1,auto_detect=false,compression='none',parallel=false,hive_partitioning=false,header=${header ? "true" : "false"},delim=$2,allow_quoted_nulls=false,columns={${Array.from({ length: width }, (_, i) => `c${i}:'VARCHAR'`).join(",")}})`;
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
function profile(c: string) {
  const votes = kinds.map((type, i) => {
    const test =
      type === "decimal"
        ? `regexp_full_match(${c},${numberPattern})`
        : `(${convert(c, type, 0)}) is not null`;
    return `if(${test},${2 ** i},0)`;
  });
  return `bit_and(if(${c} is null,null,if(regexp_matches(${c},'^[+-]?0[0-9]+([.][0-9]+)?$'),0,${votes.join("+")}))),
    max(if(regexp_full_match(${c},${numberPattern}),length(split_part(${c},'.',2)),0)),
    max(if(regexp_full_match(${c},${numberPattern}),length(ltrim(split_part(${c},'.',1),'+-0')),0))`;
}

/** Bounds on an unconfirmed file, before it is in any data source. */
export interface SampleOptions {
  file: string;
  choices: FileChoices;
  maxColumns: number;
  maxRows: number;
  maxBytes: number;
}

/** Inspect the whole file with the reader that writes it. Only short samples leave the writer. */
export async function sampleFile({
  file,
  choices,
  maxColumns,
  maxRows,
  maxBytes,
}: SampleOptions): Promise<FileSample> {
  return read(file, async (db) => {
    await checkText(file);
    const [sniff] = (
      await db.runAndReadAll(
        `select Delimiter,HasHeader,len(Columns) from sniff_csv($1,sample_size=1024,compression='none',comment='',quote='"',escape='"',null_padding=true)`,
        [file],
      )
    ).getRowsJson();
    const delimiter = sniff?.[0];
    if (delimiter !== "," && delimiter !== ";" && delimiter !== "\t" && delimiter !== "|")
      throw invalid(format);
    const width = Number(sniff?.[2]);
    if (width > maxColumns || width > 2000)
      throw invalid(
        `A file can have at most ${maxColumns.toLocaleString("en-US")} columns. Remove columns or ask the operator about the column limit.`,
      );
    if (!width) throw invalid(format);
    const header = choices.header ?? sniff?.[1] === true;
    const query = async (sql: string) => {
      try {
        return (await db.runAndReadAll(sql, [file, delimiter])).getRowsJson();
      } catch (error) {
        if (
          error instanceof Error &&
          /Expected Number of Columns: [0-9]+ Found:/.test(error.message)
        )
          throw await diagnose(file, delimiter);
        throw error;
      }
    };
    const first = (await query(`select * from ${source(width, false)} limit 1`))[0];
    if (!first) throw invalid("This file has no rows. Choose another file.");
    const labels = names(header ? first : first.map(() => null), choices);
    const from = source(width, header);
    const columns: Column[] = [];
    const problems: FileSample["problems"] = [];
    let rows = 0;
    // Keep the plan and aggregate state bounded even on a very wide file.
    for (let at = 0; at < width; at += 64) {
      const group = labels.slice(at, at + 64);
      const stats =
        (
          await query(
            `select count(*),${group.map((_, i) => profile(`c${i + at}`)).join(",")} from ${from}`,
          )
        )[0] ?? [];
      rows = Number(stats[0]);
      group.forEach((name, j) => {
        const i = at + j;
        const edit = choices.columns?.[i];
        const mask = Number(stats[3 * j + 1]);
        const scale = Number(stats[3 * j + 2] ?? 0);
        const whole = Number(stats[3 * j + 3] ?? 0);
        const fits = kinds.filter(
          (kind, n) => (mask & (1 << n)) !== 0 && (kind !== "decimal" || whole + scale <= 15),
        );
        const ambiguous = fits.includes("day-first") && fits.includes("month-first");
        const type = edit?.type ?? (ambiguous ? "text" : (fits[0] ?? "text"));
        columns.push({
          name,
          type,
          scale: type === "decimal" ? Math.min(38, scale) : 0,
          omit: edit?.omit ?? false,
          emptyInvalid: edit?.emptyInvalid ?? false,
        });
        problems.push({ count: 0, examples: [], ambiguous });
      });
    }
    const corrections = columns.flatMap(({ type, scale, omit }, i) => {
      if (omit || type === "text" || !choices.columns?.[i]?.type) return [];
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
    return { reading: { version: 1, delimiter, header, columns, rows }, values, problems };
  });
}

/** One immutable file's typed rows in the destination table's order. */
export async function loadFile(
  file: string,
  reading: FileReading,
  columns: SyncedColumn[],
  append: (chunk: DuckDBDataChunk) => void,
) {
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
      `select null::bigint,${fields.join(",")} from ${source(reading.columns.length, reading.header)}`,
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
        append(chunk);
      }
    } finally {
      result.closeSync();
    }
    if (rows !== reading.rows)
      throw invalid("The file changed after the preview. Upload it again.");
    return rows;
  });
}

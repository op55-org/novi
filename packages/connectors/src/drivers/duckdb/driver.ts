import { type FormSpec, type FormValue, SQL_LANGUAGE } from "@novi/core/engine";
import { integerSetting, textSetting } from "../../config.ts";
import { invalidSetting } from "../../errors.ts";
import { hostedDriver } from "../../host/driver.ts";
import { DEFAULT_STATEMENT_LIMIT, type Driver } from "../../types.ts";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const form: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "path",
          kind: "text",
          label: "File on the server that runs Novi",
          help: "The path of a DuckDB file in one of the folders below. Leave it empty to read data files alone.",
          serverPath: true,
        },
        {
          key: "dataFiles",
          kind: "text",
          multiline: true,
          label: "Data files on the server that runs Novi",
          help: "CSV, Parquet, or JSON files in those folders, one path a line.",
          serverPath: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 16,
          integer: true,
          default: 2,
          advanced: true,
        },
        {
          key: "memoryLimitMb",
          kind: "number",
          label: "Memory limit (MB)",
          min: 64,
          max: 1_048_576,
          integer: true,
          default: 2048,
          advanced: true,
        },
        {
          key: "spill",
          kind: "toggle",
          label: "Use disk when memory runs out",
          help: "Writes data from this source to the server's disk.",
          default: false,
          advanced: true,
        },
        {
          key: "spillLimitGb",
          kind: "number",
          label: "Disk at most (GB)",
          min: 1,
          max: 10_000,
          integer: true,
          default: 10,
          advanced: true,
          visibleWhen: { key: "spill", in: [true] },
        },
      ],
    },
  ],
};

/** What `SELECT version()` says of the DuckDB this package depends on, held to it by a test. */
export const DUCKDB_VERSION = "v2.0.1";

/** Why a database file could not be opened. */
export type DuckdbOpenFailure = "locked" | "not-duckdb" | "version" | "other";

export interface DuckdbDriverOptions {
  /**
   * What a person reads when the database file cannot be opened, by why:
   * a driver built on this one for files of its own (a synced source's
   * copy) says what to do about those. The words about a file someone
   * chose (check the path) when absent.
   */
  openWords?: Readonly<Record<DuckdbOpenFailure, string>> | undefined;
}

export const FILE_OPEN_WORDS: Readonly<Record<DuckdbOpenFailure, string>> = {
  locked:
    "Another program has the DuckDB file open for writing. Close it, or give Novi a copy of the file.",
  "not-duckdb": "The file is not a DuckDB database. Check the path.",
  version:
    "The DuckDB file was written by a different version of DuckDB than Novi's. Export it with that version, or upgrade Novi.",
  other: "Novi could not open the DuckDB file. Check that it is a DuckDB database.",
};

/** One host owns a DuckDB instance and every connection to it. */
export function duckdbDriver(options: DuckdbDriverOptions = {}): Driver {
  const openWords = options.openWords ?? FILE_OPEN_WORDS;
  return hostedDriver(
    {
      id: "duckdb",
      displayName: "DuckDB",
      experimental: false,
      form,
      // A file each server opens, which may be on storage they share.
      defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
      statementLimitPerServer: false,
      // Text keeps a leading U+FEFF, in a column and within lists and structs.
      readingRevision: 2,
      engineVersion: DUCKDB_VERSION,
      capabilities: {
        structured: true,
        native: true,
        schemas: true,
        foreignKeys: true,
        // DuckDB interrupts the connection's query in-process; it then fails as interrupted.
        cancellation: "confirmed",
        readOnly: "connection",
        binds: true,
        limits: { time: false, rows: false, bytes: false, read: false },
        billsByRead: false,
        resumesListing: true,
      },
    },
    {
      entry: new URL("./engine.ts", import.meta.url),
      languages: [SQL_LANGUAGE],
      configure: (config) => {
        const settings = readSettings(config);
        return {
          // A statement has a connection of the engine's for as long as it runs.
          atOnce: settings.size,
          nativeMb: settings.memoryLimitMb,
          settings: openWords,
        };
      },
    },
  );
}

interface Settings {
  path: string | undefined;
  dataFiles: string[];
  size: number;
  memoryLimitMb: number;
  /** The most disk queries may use when memory runs out, in gigabytes; null to use none. */
  spillLimitGb: number | null;
}

/** Validated at pool creation and again at the engine. */
export function readSettings(config: FormValue): Settings {
  const path = textSetting(config, "path");
  const dataFiles = (textSetting(config, "dataFiles") ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (path === undefined && dataFiles.length === 0) {
    throw invalidSetting("Enter a DuckDB database file, data files, or both.");
  }
  return {
    path,
    dataFiles,
    size: integerSetting(config, "maxConnections", 2, {
      min: 1,
      max: 16,
      label: "Connections at most",
    }),
    memoryLimitMb: integerSetting(config, "memoryLimitMb", 2048, {
      min: 64,
      max: 1_048_576,
      label: "Memory limit",
    }),
    spillLimitGb:
      config.spill === true
        ? integerSetting(config, "spillLimitGb", 10, {
            min: 1,
            max: 10_000,
            label: "Disk at most",
          })
        : null,
  };
}

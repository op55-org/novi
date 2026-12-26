import {
  amazonDynamoDb,
  athenaDriver,
  azureDevOpsBoards,
  bigqueryDriver,
  type Combiner,
  clickhouseDriver,
  type Driver,
  databricksDriver,
  duckdbCombiner,
  duckdbDriver,
  influxdbDriver,
  mariadbDriver,
  mysqlDriver,
  postgresDriver,
  redshiftDriver,
  type SyncedKind,
  snowflakeDriver,
  sqliteDriver,
  sqlserverDriver,
  syncedDriver,
  trinoDriver,
  uploadedFiles,
} from "@novi/connectors";
import { type NativeSyntax, type SessionNeeds, SQL_LANGUAGE } from "@novi/core";
import {
  athena,
  bigquery,
  clickhouse,
  type Dialect,
  databricks,
  duckdb,
  influxdb,
  influxql,
  mariadb,
  mysql,
  type NativeLanguage,
  postgres,
  redshift,
  snowflake,
  sqlite,
  sqlLanguage,
  sqlserver,
  trino,
} from "@novi/sql";

/**
 * Engines: what the server can connect to. An engine is a driver (from
 * `@novi/connectors`) and, when it speaks SQL, the dialect its SQL is
 * written in (from `@novi/sql`); what the dialect needs of the engine's
 * sessions (`Dialect.session`) is handed to the driver whenever a data
 * source is opened. Built-in engines and engines from outside this
 * repository are registered by the same call, and the server reads
 * everything it needs of one from here: nothing else names an engine.
 */
export interface EngineDefinition {
  driver: Driver;
  /**
   * The dialect its SQL is written in. Absent for an engine that takes no
   * SQL: it can then run only native queries in its own language.
   */
  dialect?: Dialect | undefined;
  /**
   * The languages its questions may be written in by hand, the first the
   * one a question saved without a language is in. Absent: its dialect's
   * SQL alone. An engine with a dialect lists its SQL (`sqlLanguage`)
   * first, since every question saved without a language was written in it;
   * no other language has a dialect or the id `sql`.
   */
  languages?: readonly NativeLanguage[] | undefined;
  /**
   * For a synced source (a service Novi copies into a store of its own):
   * its kind, which the sync reads the service with. Its driver reads the
   * copy (`syncedEngine`).
   */
  synced?: SyncedKind | undefined;
  /**
   * Where the engine combines the inputs of questions over several data
   * sources: its combiner, whose statements its dialect writes. At most one
   * engine registered combines; a server without one refuses such
   * questions.
   */
  combines?: Combiner | undefined;
}

/** The engine that combines (`EngineDefinition.combines`): its combiner and the dialect of its statements. */
export interface CombiningEngine {
  id: string;
  /** How its answers are read (`Driver.readingRevision`). */
  reading: number;
  combiner: Combiner;
  dialect: Dialect;
}

/**
 * A kind of synced source as an engine: questions run on its copy through
 * the DuckDB driver, in DuckDB's dialect, and its sync reads the service
 * through the kind. Its questions written by hand are in the dialect's SQL,
 * as every engine's without languages of its own.
 */
export function syncedEngine(kind: SyncedKind): EngineDefinition {
  return { driver: syncedDriver(kind), dialect: duckdb, synced: kind };
}

/** How a driver reads values, as what is saved of them is known by (`Driver.readingRevision`). */
export const readingRevision = (driver: Driver): number => driver.readingRevision ?? 1;

/** The engines a server offers. An instance, so tests and builds can make their own. */
export interface EngineRegistry {
  /**
   * Adds an engine under its driver's id. Throws when the id is taken, when
   * the driver runs structured queries and no dialect writes them, when it
   * runs native queries in no language, or when its languages are not as
   * `EngineDefinition.languages` says: all programming errors.
   */
  register(engine: EngineDefinition): void;
  /** The engine of a data source, by the id stored on it. */
  get(id: string): EngineDefinition | undefined;
  list(): EngineDefinition[];
  /** The engine that combines data sources; undefined where none is registered. */
  combining(): CombiningEngine | undefined;
}

export function createEngineRegistry(engines: readonly EngineDefinition[] = []): EngineRegistry {
  const byId = new Map<string, EngineDefinition>();
  const registry: EngineRegistry = {
    register(engine) {
      const id = engine.driver.id;
      if (byId.has(id)) throw new Error(`An engine with the id "${id}" is already registered.`);
      if (engine.driver.capabilities.structured && engine.dialect === undefined) {
        throw new Error(
          `The engine "${id}" runs questions built without SQL, so it needs the dialect that writes them.`,
        );
      }
      const languages = engineLanguages(engine);
      if (engine.driver.capabilities.native && languages.length === 0) {
        throw new Error(`The engine "${id}" runs native queries, so it needs a language for them.`);
      }
      if (new Set(languages.map((language) => language.id)).size !== languages.length) {
        throw new Error(`The engine "${id}" lists a language twice.`);
      }
      if (
        engine.dialect !== undefined &&
        languages.length > 0 &&
        (languages[0]?.id !== SQL_LANGUAGE || languages[0].dialect !== engine.dialect)
      ) {
        throw new Error(
          `The engine "${id}" has a dialect, so its first language is that dialect's SQL (sqlLanguage).`,
        );
      }
      // Its SQL is the one language with a dialect, which builds on it and writes its field
      // filters; the summary calls a language SQL by that alone.
      const others = engine.dialect === undefined ? languages : languages.slice(1);
      if (
        others.some((language) => language.dialect !== undefined || language.id === SQL_LANGUAGE)
      ) {
        throw new Error(
          `The engine "${id}" lists SQL other than its dialect's: only its own dialect's SQL, listed first, has a dialect.`,
        );
      }
      // What a language's text may hold is its declaration, which shared code reads: a field
      // filter is a condition its dialect writes, and an engine that binds nothing takes no
      // tags at all, so its languages must say so.
      for (const language of languages) {
        const kinds = language.syntax.tagKinds;
        if (kinds.includes("field-filter") && language.dialect === undefined) {
          throw new Error(
            `The engine "${id}" lists ${language.displayName} as taking field filters, which only a language with a dialect writes.`,
          );
        }
        if (!engine.driver.capabilities.binds && kinds.length > 0) {
          throw new Error(
            `The engine "${id}" binds no values, so ${language.displayName} takes no tags (tagKinds is empty).`,
          );
        }
      }
      if (engine.combines !== undefined) {
        if (engine.dialect === undefined) {
          throw new Error(
            `The engine "${id}" combines data sources, so it needs the dialect that writes the statements.`,
          );
        }
        const other = [...byId.values()].find((each) => each.combines !== undefined);
        if (other !== undefined) {
          throw new Error(
            `The engine "${id}" combines data sources, and so does "${other.driver.id}": one engine combines.`,
          );
        }
      }
      byId.set(id, engine);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    combining: () => {
      for (const engine of byId.values()) {
        if (engine.combines !== undefined && engine.dialect !== undefined) {
          return {
            id: engine.driver.id,
            reading: readingRevision(engine.driver),
            combiner: engine.combines,
            dialect: engine.dialect,
          };
        }
      }
      return undefined;
    },
  };
  for (const engine of engines) registry.register(engine);
  return registry;
}

/** The languages an engine's questions may be written in by hand, its first what a new question starts in. */
export function engineLanguages(engine: EngineDefinition): readonly NativeLanguage[] {
  if (engine.languages !== undefined) return engine.languages;
  return engine.dialect === undefined ? [] : [sqlLanguage(engine.dialect)];
}

/**
 * The language of a native query on an engine, by the id it names (`sql`
 * where a stored query names none). Undefined when the engine does not take
 * that language.
 */
export function queryLanguage(engine: EngineDefinition, id: string): NativeLanguage | undefined {
  return engineLanguages(engine).find((language) => language.id === id);
}

/**
 * The names of the languages an engine's questions may be written in by
 * hand, as one phrase for a sentence (`SQL or InfluxQL`); null when it takes
 * none.
 */
export function languageNames(engine: EngineDefinition): string | null {
  if (!engine.driver.capabilities.native) return null;
  const names = engineLanguages(engine).map((language) => language.displayName);
  if (names.length === 0) return null;
  const last = names.pop() as string;
  return names.length === 0 ? last : `${names.join(", ")} or ${last}`;
}

/**
 * How each of an engine's languages writes strings, quoted names, and
 * comments, by the language's id, as its dialect declares them: what its
 * driver's check of a statement reads (`ConnectContext.syntax`).
 */
export function languageSyntax(engine: EngineDefinition): Record<string, NativeSyntax> {
  return Object.fromEntries(
    engineLanguages(engine).map((language) => [language.id, language.syntax]),
  );
}

/** What an engine's dialect needs of the sessions its driver opens; nothing when it takes no SQL. */
export function sessionNeeds(engine: EngineDefinition): SessionNeeds {
  return engine.dialect?.session ?? {};
}

/**
 * The kinds of synced source Novi ships, in the order the admin screen
 * lists them, after the databases. This is the one list a kind joins:
 * adding one is its folder and a line here.
 */
export function builtinSyncedKinds(): SyncedKind[] {
  return [azureDevOpsBoards(), amazonDynamoDb(), uploadedFiles()];
}

/**
 * The engines Novi ships, in the order the admin screen lists them, synced
 * sources last. This is the one list an engine joins: adding one is its
 * driver folder, its dialect file, and a line here.
 */
const BUILTIN: readonly EngineDefinition[] = [
  { driver: postgresDriver(), dialect: postgres },
  { driver: mysqlDriver(), dialect: mysql },
  { driver: mariadbDriver(), dialect: mariadb },
  { driver: sqliteDriver(), dialect: sqlite },
  { driver: duckdbDriver(), dialect: duckdb, combines: duckdbCombiner() },
  { driver: clickhouseDriver(), dialect: clickhouse },
  { driver: redshiftDriver(), dialect: redshift },
  { driver: databricksDriver(), dialect: databricks },
  { driver: bigqueryDriver(), dialect: bigquery },
  {
    driver: influxdbDriver(),
    dialect: influxdb,
    languages: [sqlLanguage(influxdb), influxql],
  },
  { driver: sqlserverDriver(), dialect: sqlserver },
  { driver: snowflakeDriver(), dialect: snowflake },
  { driver: trinoDriver(), dialect: trino },
  { driver: athenaDriver(), dialect: athena },
  ...builtinSyncedKinds().map(syncedEngine),
];

/** Novi's engines, for a registry to hold: the same ones each time. */
export const builtinEngines = (): EngineDefinition[] => [...BUILTIN];

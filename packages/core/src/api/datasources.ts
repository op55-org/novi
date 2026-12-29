import { z } from "zod";
import { dataLevelSchema } from "../access.ts";
import {
  FORM_CHOICE_LENGTH,
  formChoicesSchema,
  formListSchema,
  formSpecSchema,
  formValueSchema,
  secretStateSchema,
} from "../form.ts";
import { idSchema } from "../ids.ts";
import { keyTypesSchema } from "../metadata.ts";
import { JOIN_STRATEGIES, languageIdSchema, nativeSyntaxSchema } from "../query.ts";
import { defineRoute } from "../route.ts";
import { baseTypeSchema, timeZoneSchema } from "../types.ts";
import {
  descriptionSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
} from "./common.ts";

/**
 * Data sources: the databases Novi reads. Administrators add them with the
 * engine's connection form; secret settings (passwords, keys) are stored
 * encrypted and never sent back: responses say only whether each is set.
 */

/**
 * What an engine supports, as its driver declares it (`DriverCapabilities`
 * in `@novi/connectors`, where each member's rules are written).
 */
export const engineCapabilitiesSchema = z.strictObject({
  structured: z.boolean(),
  native: z.boolean(),
  schemas: z.boolean(),
  foreignKeys: z.boolean(),
  /**
   * How cancelling reaches the engine: it confirms the statement stopped;
   * the connection is destroyed and the engine is expected to stop; or the
   * engine may run the statement to its end.
   */
  cancellation: z.enum(["confirmed", "disconnect", "abandon"]),
  /**
   * How firmly runs are kept from writing: a read-only transaction rolled
   * back, a connection opened read-only, each statement in the engine's
   * read-only mode, or only the credentials.
   */
  readOnly: z.enum(["transaction", "connection", "statement", "none"]),
  /** Whether the engine takes bound values; without them only SQL without tags runs. */
  binds: z.boolean(),
  /** Which of a run's limits the engine itself enforces, besides Novi's own. */
  limits: z.strictObject({
    time: z.boolean(),
    rows: z.boolean(),
    bytes: z.boolean(),
    read: z.boolean(),
  }),
  /** Whether the engine bills by the data a statement reads (profiling is then off by default). */
  billsByRead: z.boolean(),
  /** Whether a sync that stopped can go on from where it stopped, rather than list from the start. */
  resumesListing: z.boolean(),
});
export type EngineCapabilities = z.infer<typeof engineCapabilitiesSchema>;

/**
 * A language people may write an engine's questions in by hand: its id
 * (`NativeQuery.language`) and the name people see.
 */
export const engineLanguageSchema = z.strictObject({
  id: languageIdSchema,
  displayName: z.string().min(1).max(64),
});
export type EngineLanguage = z.infer<typeof engineLanguageSchema>;

/**
 * A language a data source's questions may be written in, as the editor
 * needs it: how its text is written, so tags are found where the server
 * finds them, and whether it is the engine's SQL, whose questions alone
 * take field filters and may be built on.
 */
export const sourceLanguageSchema = engineLanguageSchema.extend({
  syntax: nativeSyntaxSchema,
  sql: z.boolean(),
});
export type SourceLanguage = z.infer<typeof sourceLanguageSchema>;

export const engineSchema = z.strictObject({
  id: z.string(),
  displayName: z.string(),
  /** Whether it has never run against the engine or service itself, as its driver declares it. */
  experimental: z.boolean(),
  form: formSpecSchema,
  /** Schema names for the sync settings, stored apart from the connection form. */
  schemaChoices: formListSchema.optional(),
  capabilities: engineCapabilitiesSchema,
  keyTypes: keyTypesSchema.optional(),
  /**
   * How many statements a source of it runs at once unless an administrator
   * sets another number (`statementLimit`).
   */
  defaultStatementLimit: z.number().int().min(1),
  /**
   * The languages its questions may be written in by hand, the first the
   * one a new question starts in; empty where it takes none. A question
   * names its language (`NativeQuery.language`, `sql` where it names none).
   */
  languages: z.array(engineLanguageSchema).max(16),
  /**
   * Present for a service Novi copies into a store of its own and queries
   * there (a synced source): how often its sources sync, in minutes, unless
   * an administrator says, and the shortest interval it allows.
   */
  synced: z
    .strictObject({
      managedFiles: z.boolean().optional(),
      defaultIntervalMinutes: z.number().int().min(1),
      minIntervalMinutes: z.number().int().min(1),
    })
    .optional(),
});
export type Engine = z.infer<typeof engineSchema>;

/**
 * Where a source's sync stands: waiting, running, finished (`ok`), stopped
 * before reading every table (`incomplete`: it continues on the next pass,
 * and what it has not read yet is kept as it was), ended without reading
 * everything (`unfinished`: a pass made no progress, it went on too long,
 * or tables or columns have names Novi's database cannot hold; what it read
 * is kept, and the next sync reads every table from the start), or `failed`
 * (it could read nothing).
 */
export const SYNC_STATUSES = [
  "pending",
  "running",
  "ok",
  "incomplete",
  "unfinished",
  "failed",
] as const;

/**
 * What an unfinished sync has read so far. Tables are read schema by
 * schema; a sync marks tables as gone only in schemas it has read in full.
 */
export const syncProgressSchema = z.strictObject({
  /** Tables read so far. */
  tables: z.number().int().min(0),
  /** Schemas read in full so far. */
  schemas: z.number().int().min(0),
  /** The last table read; the next pass goes on after it. */
  through: z.strictObject({ schema: z.string().nullable(), name: z.string() }).nullable(),
  /**
   * Why the last pass stopped: its time ran out, its server stopped it (both
   * go on in the next pass), the database failed, or an administrator
   * stopped it (it goes on with the next sync).
   */
  stoppedBy: z.enum(["time-limit", "stopped", "error", "requested"]),
  /** For a synced source: rows written to its next copy so far. */
  rows: z.number().int().min(0).optional(),
  /**
   * The tables found so far that could not be read: how many, and the first
   * of them, each with the start of why. Absent where there are none.
   */
  unread: z
    .strictObject({
      tables: z.number().int().min(1),
      named: z.array(
        z.strictObject({ schema: z.string().nullable(), name: z.string(), reason: z.string() }),
      ),
    })
    .optional(),
  /**
   * What the round has left out for names Novi's database cannot hold;
   * absent when it left out nothing. The round then ends `unfinished`.
   */
  leftOut: z
    .strictObject({
      schemas: z.number().int().min(0),
      tables: z.number().int().min(0),
      columns: z.number().int().min(0),
      /** Whether a table of the schema of `through` was. */
      inSchema: z.boolean(),
    })
    .optional(),
  /**
   * Tables read so far with a column whose type is told by its values, and
   * whose values could not be read: how many, and the names of the first.
   */
  untyped: z
    .strictObject({ count: z.number().int().min(1), first: z.array(z.string()).max(3) })
    .optional(),
});
export type SyncProgress = z.infer<typeof syncProgressSchema>;

/** Where a data source's sync stands. */
export const syncStateSchema = z.strictObject({
  status: z.enum(SYNC_STATUSES),
  /** When the running or last sync started. */
  startedAt: instantSchema.nullable(),
  /** When a sync last finished well. */
  lastSyncedAt: instantSchema.nullable(),
  /**
   * What went wrong the last time, why an incomplete sync stopped, or what
   * one that finished (`ok`) could not read, written for an administrator;
   * null for anyone else (a driver's words say where the source is).
   */
  lastError: z.string().nullable(),
  /**
   * While a sync has not read every table: what it has read. Null otherwise,
   * and for anyone but an administrator (it names tables).
   */
  progress: syncProgressSchema.nullable(),
  /**
   * The source's sync job, until it has ended; absent when there is none,
   * and for anyone but an administrator. `queued` while it waits for a
   * server to begin it: seconds, or minutes where it waits for the one
   * server that has the next copy half made, or for its next attempt.
   * `running` from when a server takes it until how it ended is recorded:
   * a moment before `status` says so and a moment after, in which `status`
   * is the sync's before, or an attempt's that another may follow.
   */
  job: z.enum(["queued", "running"]).optional(),
});
export type SyncState = z.infer<typeof syncStateSchema>;

/**
 * A synced source's copy: the store of its service's data that its
 * questions read, and the sync that writes the next one.
 */
export const copyStateSchema = z.strictObject({
  /** When the copy questions read was taken from the service; null until the first is. */
  asOf: instantSchema.nullable(),
  /** Its size on disk, in bytes; null until the first. */
  bytes: z.number().int().min(0).nullable(),
  /** The last sync of the copy that ended: when, what it wrote, how many requests it sent, how. */
  lastRun: z
    .strictObject({
      startedAt: instantSchema,
      endedAt: instantSchema,
      rows: z.number().int().min(0),
      requests: z.number().int().min(0),
      /**
       * It made a new copy; it was stopped, or is waiting because the
       * service asked Novi to wait (both go on from where they were); it
       * failed, and the copy before is kept; or its round did not finish
       * (it read for a day, or a pass read nothing), and the next sync
       * begins again.
       */
      outcome: z.enum(["published", "stopped", "waiting", "failed", "unfinished"]),
      /** What else it did that an administrator should know: it made the copy again, and why. */
      note: z.string().nullable(),
    })
    .nullable(),
  /** Whether the sync under way was asked to stop and has not yet. */
  stopping: z.boolean(),
  /** While the service has asked Novi to wait: when the sync goes on. */
  waitUntil: instantSchema.nullable(),
});
export type CopyState = z.infer<typeof copyStateSchema>;

/** A schema an administrator limits a source to, by its name in the database. */
const schemaNameSchema = z.string().min(1).max(255);

/**
 * The schemas Novi reads from a source: each named once; null for every
 * schema. Only for engines whose tables live in schemas.
 */
export const syncSchemasSchema = z
  .array(schemaNameSchema)
  .min(1, "Choose at least one schema, or none to read them all.")
  .max(1000)
  .refine((names) => new Set(names).size === names.length, "Each schema is named once.")
  .nullable();

/** The sync a request to sync is answered with: queued now, or one already waiting or running. */
export const syncRequestSchema = z.strictObject({
  jobId: idSchema,
  status: z.enum(["queued", "running"]),
});
export type SyncRequest = z.infer<typeof syncRequestSchema>;

/**
 * Who may use a new data source, which becomes Everyone's grant on it:
 * `query` (everyone may build questions), `view` (everyone may see saved
 * questions), or `none` (administrators only, until they grant more).
 */
export const initialAccessSchema = z.enum(["query", "view", "none"]);

/** A data source as everyone who may use it sees it. */
export const datasourceSummarySchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  engine: z.string(),
  engineName: z.string(),
  /** False when its engine is not available on this server. */
  engineAvailable: z.boolean(),
  /**
   * Its own zone: dates and times stored without one are read in it, and
   * its questions report in it. Null for none, when those are read as UTC
   * and its questions report in the instance's.
   */
  timeZone: z.string().nullable(),
  access: z.strictObject({
    /** What the person may do on every table of the source, with every row. */
    sourceLevel: dataLevelSchema,
    /** Whether they may build questions on at least one of its tables. */
    canQuery: z.boolean(),
    /** Whether they may write native queries (SQL) on it. */
    canWriteNative: z.boolean(),
  }),
  sync: syncStateSchema,
  /**
   * What its engine supports, which the question builder needs; null when
   * the engine is not available on this server.
   */
  capabilities: engineCapabilitiesSchema.nullable(),
  /**
   * The functions of the registry its engine can run, by name: the
   * builder offers and accepts only these. Absent when its engine is not
   * available on this server or does not take SQL.
   */
  functions: z.array(z.string()).optional(),
  /**
   * The types its engine does not compute a function of, by the name of a
   * function in `functions`: the builder offers and accepts it of any
   * other. Absent where it computes every function of all it takes.
   */
  functionsWithheld: z.record(z.string(), z.array(baseTypeSchema)).optional(),
  /**
   * The functions the engine that combines data sources can run, by name:
   * the builder offers and accepts only these from where a question of
   * this data source joins another's rows. Absent where `functions` is,
   * or where this server combines no data sources.
   */
  combines: z.array(z.string()).optional(),
  /** `functionsWithheld` of the engine that combines data sources, for `combines`. */
  combinesWithheld: z.record(z.string(), z.array(baseTypeSchema)).optional(),
  /**
   * The languages its questions may be written in by hand, the first the
   * one a new question starts in. Absent when its engine is not available
   * on this server.
   */
  languages: z.array(sourceLanguageSchema).max(16).optional(),
  /**
   * Which rows of a join its engine can keep (`left`, `inner`, `right`,
   * `full`): the builder offers only these. Absent when its engine is not
   * available on this server or does not take SQL.
   */
  joinStrategies: z.array(z.enum(JOIN_STRATEGIES)).optional(),
  keyTypes: keyTypesSchema.optional(),
  /**
   * How many tables sync found that are still there. Sent to administrators
   * only: other people see the tables their grants allow, in the metadata.
   */
  tableCount: z.number().int().min(0).optional(),
});
export type DatasourceSummary = z.infer<typeof datasourceSummarySchema>;

/** A data source as administrators see it. */
export const datasourceDetailSchema = datasourceSummarySchema.extend({
  /** The connection settings, without the secret ones. */
  settings: formValueSchema,
  /**
   * The revision of its connection (settings, secrets, and time zone),
   * raised by each change to it. A change to the connection sends back the
   * revision it was based on.
   */
  settingsVersion: z.number().int().min(1),
  /**
   * The revision of its other properties (name, description, sync
   * interval, sampling, schemas, statement limit, result lifetime), raised
   * by each change to them. A change to one sends back the revision it was
   * based on.
   */
  revision: z.number().int().min(1),
  /** Whether each secret setting of the engine's form has a value, and can be read. */
  secrets: z.record(z.string(), secretStateSchema),
  /** Minutes between syncs. */
  syncIntervalMinutes: z.number().int(),
  /**
   * For a synced source: the largest its copy may grow while a sync writes
   * it, in gigabytes (its default unless an administrator set another).
   * Null for a database.
   */
  copyLimitGb: z.number().int().nullable(),
  /** Whether its tables are sampled for field profiles after each sync. */
  profiling: z.boolean(),
  /** The only schemas Novi reads; null for every schema. */
  schemas: z.array(z.string()).nullable(),
  /**
   * How many statements Novi runs on it at once, every server together;
   * null for its engine's default (`defaultStatementLimit`).
   */
  statementLimit: z.number().int().min(1).nullable(),
  /** Its engine's default for `statementLimit`. */
  defaultStatementLimit: z.number().int().min(1),
  /** Seconds a result is kept and served again; null when its results are not kept. */
  cacheTtlSeconds: z.number().int().min(1).nullable(),
  /** For a synced source, its copy; null for a database Novi queries where it is. */
  copy: copyStateSchema.nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export type DatasourceDetail = z.infer<typeof datasourceDetailSchema>;

/** The largest a synced source's copy may grow while a sync writes it, in gigabytes, unless its administrator sets another. */
export const DEFAULT_COPY_LIMIT_GB = 20;
/** The fewest and most gigabytes an administrator may set a copy's largest size to. */
export const COPY_LIMIT_GB_RANGE = { min: 1, max: 100_000 } as const;

/** The largest a synced source's copy may grow, in gigabytes. */
const copyLimitSchema = z
  .number()
  .int()
  .min(1, "A copy may grow to at least 1 GB.")
  .max(100_000, "A copy may grow to at most 100,000 GB.")
  .nullable();

const syncIntervalSchema = z
  .number()
  .int()
  .min(5, "Sync at most every 5 minutes.")
  .max(7 * 24 * 60, "Sync at least once a week.");

/** The fewest and most statements an administrator may let a source run at once. */
export const STATEMENT_LIMIT_RANGE = { min: 1, max: 1000 } as const;

/** How many statements a source runs at once, every server together; null for its engine's default. */
const statementLimitSchema = z
  .number()
  .int()
  .min(STATEMENT_LIMIT_RANGE.min, "Let it run at least one query at a time.")
  .max(STATEMENT_LIMIT_RANGE.max, "At most 1000 queries at a time.")
  .nullable();

/** The shortest and longest a source's results may be kept, in seconds, where they are kept at all. */
export const CACHE_TTL_SECONDS_RANGE = { min: 1, max: 7 * 24 * 60 * 60 } as const;

/**
 * How long a source's results are kept, in seconds, when whoever adds it does
 * not say: absent is this, null is keeping none. An answer may then be this
 * much older than its data, and says so wherever it is shown.
 */
export const DEFAULT_CACHE_TTL_SECONDS = 5 * 60;

/** Seconds results are kept; null to keep none. */
const cacheTtlSchema = z
  .number()
  .int()
  .min(CACHE_TTL_SECONDS_RANGE.min, "Keep results at least a second, or not at all.")
  .max(CACHE_TTL_SECONDS_RANGE.max, "Keep results at most a week.")
  .nullable();

/** The draft's own revision, so its untouched secrets come from the same read. */
const savedFormSchema = z.strictObject({ id: idSchema, revision: z.number().int().positive() });
export const formOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("datasource"),
    engine: z.string().min(1).max(64),
    saved: savedFormSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("provider"),
    type: z.string().min(1).max(64),
    saved: savedFormSchema.optional(),
  }),
]);
export type FormOwner = z.infer<typeof formOwnerSchema>;

export const datasourceRoutes = {
  engines: defineRoute({
    method: "GET",
    path: "/api/v1/engines",
    access: "admin",
    response: z.strictObject({
      engines: z.array(engineSchema),
      /**
       * The folders on the server that file data sources may open files
       * from, as its operator set them; what a form's `serverPath` control
       * shows.
       */
      fileRoots: z.array(z.string()),
      /**
       * The places on the server's own machine (`127.0.0.1:3241`) a synced
       * source's service may be at, over plain `http` too, as its operator
       * opened them for trying Novi against a stand-in; empty almost always.
       */
      syncLoopback: z.array(z.string().max(80)).max(64),
    }),
    summary:
      "The engines this server can connect to, with their connection forms, and the folders file data sources may open files from.",
  }),
  list: defineRoute({
    method: "GET",
    path: "/api/v1/datasources",
    response: z.strictObject({ datasources: z.array(datasourceSummarySchema) }),
    summary: "The data sources the person may use (administrators: all of them).",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/datasources/:id",
    access: "admin",
    params: idParamsSchema,
    response: datasourceDetailSchema,
    summary: "One data source with its settings, but never its secrets.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/datasources",
    access: "admin",
    body: z.strictObject({
      name: entityNameSchema,
      description: descriptionSchema.optional(),
      engine: z.string().min(1).max(64),
      /** The connection form's value, secrets included. */
      settings: formValueSchema,
      timeZone: timeZoneSchema.nullable().optional(),
      syncIntervalMinutes: syncIntervalSchema.optional(),
      /** For a synced source: the largest its copy may grow, in GB; its default when absent or null. */
      copyLimitGb: copyLimitSchema.optional(),
      /** Whether its tables are sampled for field profiles after each sync; on when absent. */
      profiling: z.boolean().optional(),
      /** The only schemas Novi reads; every schema when absent or null. */
      schemas: syncSchemasSchema.optional(),
      /** How many statements it runs at once; its engine's default when absent or null. */
      statementLimit: statementLimitSchema.optional(),
      /** Seconds results are kept: `DEFAULT_CACHE_TTL_SECONDS` when absent, none when null. */
      cacheTtlSeconds: cacheTtlSchema.optional(),
      access: initialAccessSchema,
    }),
    response: datasourceDetailSchema,
    summary:
      "Adds a data source, gives Everyone the chosen access to it, and queues its first sync.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/datasources/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      name: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
      /**
       * The whole form's value. A secret left out keeps its stored value;
       * a secret set to null is cleared.
       */
      settings: formValueSchema.optional(),
      timeZone: timeZoneSchema.nullable().optional(),
      /**
       * The connection's revision (`settingsVersion`) the change is based
       * on: needed with `settings` or a different `timeZone`, and a change
       * based on an older revision is refused with `conflict`.
       */
      settingsVersion: z.number().int().min(1).optional(),
      /**
       * The revision of its other properties (`revision`) the change is
       * based on: needed with any of them, and a change based on an older
       * revision is refused with `conflict`.
       */
      revision: z.number().int().min(1).optional(),
      syncIntervalMinutes: syncIntervalSchema.optional(),
      /** For a synced source: the largest its copy may grow, in GB; null for its default. */
      copyLimitGb: copyLimitSchema.optional(),
      /** Whether its tables are sampled for field profiles after each sync. */
      profiling: z.boolean().optional(),
      /**
       * The only schemas Novi reads; null for every schema. A change starts
       * a sync; tables of schemas left out are marked as gone once it ends.
       */
      schemas: syncSchemasSchema.optional(),
      /** How many statements it runs at once, every server together; null for its engine's default. */
      statementLimit: statementLimitSchema.optional(),
      /** Seconds results are kept; null to keep none. */
      cacheTtlSeconds: cacheTtlSchema.optional(),
    }),
    response: datasourceDetailSchema,
    summary:
      "Changes the fields it is given. Each change names the revision it was based on: the connection's (`settingsVersion`), the other properties' (`revision`), or both. Changing the connection reopens its pool.",
  }),
  delete: defineRoute({
    method: "DELETE",
    path: "/api/v1/datasources/:id",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary:
      "Removes a data source with its tables and grants. Questions on it stay and say their data source is gone.",
  }),
  choices: defineRoute({
    method: "POST",
    path: "/api/v1/forms/choices",
    access: "admin",
    body: z.strictObject({
      owner: formOwnerSchema,
      settings: formValueSchema,
      list: formListSchema.shape.list,
      search: z.string().max(FORM_CHOICE_LENGTH),
    }),
    response: formChoicesSchema,
    summary:
      "Lists names for a data source or sign-in provider form with the settings entered so far.",
  }),
  test: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/test",
    access: "admin",
    body: z.strictObject({
      engine: z.string().min(1).max(64),
      settings: formValueSchema,
      /** When editing a saved source: secrets left out of `settings` come from it. */
      datasourceId: idSchema.optional(),
    }),
    response: z.strictObject({ version: z.string() }),
    summary:
      "Tries a connection before it is saved. Fails with `datasource-unavailable` and what to check.",
  }),
  testSaved: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/:id/test",
    access: "admin",
    params: idParamsSchema,
    response: z.strictObject({ version: z.string() }),
    summary: "Tries a saved data source's connection.",
  }),
  sync: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/:id/sync",
    access: "admin",
    params: idParamsSchema,
    response: syncRequestSchema,
    summary:
      "Queues a sync of a data source's tables and fields now, or says which sync is already waiting or running.",
  }),
  stopSync: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/:id/sync/stop",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary:
      "Stops a synced source's sync under way, within a batch: its copy stays as it was, and the next sync goes on from where this one stopped, or begins again where it had read everything.",
  }),
  startCopyOver: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/:id/copy/start-over",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary:
      "Starts a synced source's copy over, whatever state it is in: the copy and any sync under way are let go, and the next sync, queued now, reads the service from the beginning. Questions are refused until it is made.",
  }),
};

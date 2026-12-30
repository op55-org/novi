import {
  APP_KINDS,
  admissionSchema,
  attributeMappingSchema,
  cardOverridesSchema,
  cardWiringSchema,
  channelDocument,
  type DownloadCut,
  EVERYONE_GROUP_ID,
  exprSchema,
  fieldDisplaySchema,
  fieldForeignKeySchema,
  fileChoicesSchema,
  fileReadingSchema,
  fingerprintSchema,
  formValueSchema,
  groupMappingSchema,
  idSchema,
  impactSchema,
  jsonSchema,
  parameterSchema,
  publicationSchema,
  querySchema,
  ROOT_COLLECTION_ID,
  SYNC_STATUSES,
  subscriptionSpec,
  syncProgressSchema,
  syncSchemasSchema,
  userAttributesSchema,
  visualizationSchema,
} from "@novi/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  document,
  editedSchema,
  foundFieldSchema,
  foundTableSchema,
  jsonObjectSchema,
} from "./documents.ts";
import { storedColumnsSchema } from "./result-columns.ts";

/**
 * The application database: one PostgreSQL schema for both modes (PGlite in
 * embedded mode). Ids are UUIDv7 made by the server (`newId()`); times are
 * `timestamptz` written from the server's clock. JSON columns are documents
 * checked by `core`'s schemas on the way in and out (see `documents.ts`).
 *
 * Change this file, then run `pnpm --filter @novi/server db:generate` and
 * commit the migration it writes to `drizzle/`.
 */

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => at("created_at").notNull();
const updatedAt = () => at("updated_at").notNull();
/** A literal for a check constraint (DDL takes no parameters). */
const literal = (value: string) => sql.raw(`'${value.replace(/'/g, "''")}'`);
const oneOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));
/**
 * A name's sort key (`core`'s `nameSortKey`), written wherever the name is:
 * lists order and page by it, compared as bytes.
 */
const sortKey = () => text("sort_key").notNull();
/** A sort key as lists compare it and their indexes hold it: in byte order. */
export const byBytes = (column: AnyPgColumn) => sql`${column} collate "C"`;

// ---------------------------------------------------------------------------
// People and sign-in
// ---------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    /**
     * As `core`'s `normalizeEmail` keeps it. Unique among verified
     * addresses; an unverified one (a provider's claim no one vouched for)
     * belongs to no one, so it may stand beside the same address verified.
     */
    email: text("email").notNull(),
    /**
     * False when a sign-in provider gave the address without saying it is
     * verified, and its rules did not vouch for it. Such an address is a
     * label: sign-in, joining, invitations, and recovery look only at
     * verified ones. An administrator setting the address verifies it.
     */
    emailVerified: boolean("email_verified").notNull().default(true),
    /** Evidence for sending to this address, cleared on replacement. */
    deliveryConfirmed: boolean("delivery_confirmed").notNull().default(false),
    name: text("name").notNull(),
    sortKey: sortKey(),
    /** Absent for people who have not set one yet or sign in only through a provider. */
    passwordHash: text("password_hash"),
    /** What row policies read. Only administrators change them. */
    attributes: document(userAttributesSchema, "user's attributes")("attributes").notNull(),
    active: boolean("active").notNull().default(true),
    /**
     * Raised by every change to what an administrator edits on a person: name,
     * email, attributes, groups, and whether they are active. An update names
     * the revision it read and is refused over a newer one.
     */
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastSignInAt: at("last_sign_in_at"),
    deactivatedAt: at("deactivated_at"),
    /**
     * When an administrator last ended their sessions: Sign out everywhere
     * on their page, Disconnect, or turning off or deleting the provider a
     * session began through. Their tokens act again only once they sign in
     * after it (`last_sign_in_at` later).
     */
    sessionsEndedAt: at("sessions_ended_at"),
  },
  (t) => [
    index("users_name_idx").on(byBytes(t.sortKey), t.id),
    uniqueIndex("users_email_key").on(t.email).where(sql`${t.emailVerified}`),
    index("users_email_idx").on(t.email),
  ],
);

/** A sign-in provider's admission rules as stored, with the version of their shape. */
export const storedAdmissionSchema = z.strictObject({
  version: z.literal(1),
  rules: admissionSchema,
});
/** A sign-in provider's group mappings as stored. */
export const storedGroupMappingsSchema = z.strictObject({
  version: z.literal(1),
  mappings: z.array(groupMappingSchema),
});
/** A sign-in provider's attribute mappings as stored. */
export const storedAttributeMappingsSchema = z.strictObject({
  version: z.literal(1),
  mappings: z.array(attributeMappingSchema),
});

export const signInProviders = pgTable(
  "sign_in_providers",
  {
    id: uuid("id").primaryKey(),
    /** The provider implementation in the registry. */
    type: text("type").notNull(),
    name: text("name").notNull(),
    /** In the callback path: `/auth/<slug>/callback`. */
    slug: text("slug").notNull().unique("sign_in_providers_slug_key"),
    enabled: boolean("enabled").notNull().default(false),
    /** The provider type's own settings (issuer, client ID, scopes). */
    settings: document(jsonObjectSchema, "sign-in provider's settings")("settings").notNull(),
    /** The client secret, sealed by the secret box. */
    secret: text("secret"),
    /** Who may get an account by signing in through it (allowed domains, a required claim). */
    admission: document(
      storedAdmissionSchema,
      "sign-in provider's admission rules",
    )("admission").notNull(),
    /** Claim values mapped to existing groups. */
    groupMappings: document(
      storedGroupMappingsSchema,
      "sign-in provider's group mappings",
    )("group_mappings").notNull(),
    /** Claims mapped to user attributes. */
    attributeMappings: document(
      storedAttributeMappingsSchema,
      "sign-in provider's attribute mappings",
    )("attribute_mappings").notNull(),
    /**
     * How long a session begun through it lasts, in hours, before the
     * person is sent to the provider again (never longer than every
     * session's own lifetime).
     */
    sessionHours: integer("session_hours").notNull().default(168),
    /**
     * Raised by every saved change (not by enabling or disabling it). A
     * change names the revision it read; a sign-in begun at another
     * revision is refused at its callback.
     */
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("sign_in_providers_type_not_password", sql`${t.type} <> 'password'`),
    check("sign_in_providers_session_hours_check", sql`${t.sessionHours} between 1 and 8760`),
  ],
);

/** A person's subject at a sign-in provider. Never matched to an account by email. */
export const identities = pgTable(
  "identities",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => signInProviders.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    createdAt: createdAt(),
    lastSignInAt: at("last_sign_in_at"),
  },
  (t) => [
    unique("identities_provider_subject_key").on(t.providerId, t.subject),
    index("identities_user_idx").on(t.userId),
  ],
);

export const SIGN_IN_PURPOSES = ["sign-in", "trial"] as const;
export type SignInPurpose = (typeof SIGN_IN_PURPOSES)[number];

/** One redirect sign-in attempt: single use, short-lived, bound to the browser that began it. */
export const signInTransactions = pgTable(
  "sign_in_transactions",
  {
    id: uuid("id").primaryKey(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => signInProviders.id, { onDelete: "cascade" }),
    /** `sign-in`, or `trial`: an administrator's try of the provider, which signs no one in. */
    purpose: text("purpose", { enum: SIGN_IN_PURPOSES }).notNull().default("sign-in"),
    /** The administrator who began a trial; none for a sign-in. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** The provider's revision when it began; its callback is refused at any other. */
    providerRevision: integer("provider_revision").notNull(),
    /** Hash of the `state` sent to the provider. */
    stateHash: text("state_hash").notNull().unique("sign_in_transactions_state_key"),
    nonce: text("nonce").notNull(),
    /** The PKCE verifier, sealed by the secret box. */
    verifier: text("verifier").notNull(),
    /** A path in the app to return to after sign-in. */
    returnTo: text("return_to").notNull(),
    /** Hash of the cookie that binds the attempt to its browser. */
    bindingHash: text("binding_hash").notNull(),
    createdAt: createdAt(),
    expiresAt: at("expires_at").notNull(),
    /** When its callback came: from then on it is used, and a second callback is refused. */
    consumedAt: at("consumed_at"),
    /**
     * The form a trial's provider posted, sealed by the secret box, until the
     * administrator's page completes the trial, which deletes the row. Always
     * null for a sign-in, and for a provider whose answer comes in the query.
     */
    answer: text("answer"),
  },
  (t) => [
    index("sign_in_transactions_expires_idx").on(t.expiresAt),
    check("sign_in_transactions_purpose_check", sql`${t.purpose} in (${oneOf(SIGN_IN_PURPOSES)})`),
    check(
      "sign_in_transactions_trial_check",
      sql`(${t.purpose} = 'trial') = (${t.userId} is not null)`,
    ),
  ],
);

/**
 * Answers of providers that are good for one use (a signed assertion), used
 * up here so no server takes one again while it would still pass the checks.
 */
export const signInAnswers = pgTable(
  "sign_in_answers",
  {
    providerId: uuid("provider_id")
      .notNull()
      .references(() => signInProviders.id, { onDelete: "cascade" }),
    /** Hash of what the provider names the answer. */
    answerHash: text("answer_hash").notNull(),
    /** When the checks begin to refuse it anyway. The row goes an hour after. */
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "sign_in_answers_pkey", columns: [t.providerId, t.answerHash] }),
    index("sign_in_answers_expires_idx").on(t.expiresAt),
  ],
);

/**
 * Which of a person's attributes a sign-in provider gives: replaced at each
 * sign-in through it, and not changed by hand. One provider gives a name;
 * the provider whose sign-in last mapped it.
 */
export const providedAttributes = pgTable(
  "provided_attributes",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => signInProviders.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ name: "provided_attributes_pkey", columns: [t.userId, t.name] }),
    index("provided_attributes_provider_idx").on(t.providerId),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey(),
    /** SHA-256 of the cookie's token; the token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique("sessions_token_hash_key"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** How they signed in: `password`, or a provider's id. */
    method: text("method").notNull(),
    createdAt: createdAt(),
    /** Updated at most once a minute; the idle lifetime counts from it. */
    lastSeenAt: at("last_seen_at").notNull(),
    /** The absolute end of the session. */
    expiresAt: at("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

/**
 * `recovery` is a reset made by the server's recovery command, which works
 * while single sign-on is required.
 */
export const USER_TOKEN_KINDS = ["setup", "invitation", "password-reset", "recovery"] as const;
export type UserTokenKind = (typeof USER_TOKEN_KINDS)[number];

/** One-time links: the setup link, invitations, password resets, and recovery. Only hashes are kept. */
export const userTokens = pgTable(
  "user_tokens",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind", { enum: USER_TOKEN_KINDS }).notNull(),
    tokenHash: text("token_hash").notNull().unique("user_tokens_token_hash_key"),
    /** Whose invitation or reset it is; none for the setup token. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [
    check("user_tokens_kind_check", sql`${t.kind} in (${oneOf(USER_TOKEN_KINDS)})`),
    check("user_tokens_user_check", sql`(${t.kind} = 'setup') = (${t.userId} is null)`),
    index("user_tokens_user_idx").on(t.userId),
  ],
);

export const groups = pgTable(
  "groups",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    /** Raised by every change of its name or description; a change names the one it read. */
    revision: integer("revision").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("groups_name_key").on(sql`lower(${t.name})`)],
);

/** The origin of a membership an administrator gave. */
export const MANUAL_ORIGIN = "manual";

/**
 * Who is in which group, and why: one row per origin, so a person an
 * administrator added and a provider's claims also place in a group has
 * two, kept and removed apart. They are a member while any row is there.
 * Everyone has no rows: every user is in it.
 */
export const memberships = pgTable(
  "memberships",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `manual` (an administrator added them), or the id of the sign-in provider whose claims did. */
    origin: text("origin").notNull(),
    /** The person who added them, for a manual membership. */
    grantedBy: uuid("granted_by").references(() => users.id, { onDelete: "set null" }),
    /** The provider whose claims added them, when one did; its memberships go with it. */
    providerId: uuid("provider_id").references(() => signInProviders.id, {
      onDelete: "cascade",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "memberships_pkey", columns: [t.groupId, t.userId, t.origin] }),
    index("memberships_user_idx").on(t.userId),
    check("memberships_not_everyone", sql`${t.groupId} <> ${literal(EVERYONE_GROUP_ID)}`),
    check(
      "memberships_origin_check",
      sql`case when ${t.origin} = ${literal(MANUAL_ORIGIN)} then ${t.providerId} is null else ${t.origin} = ${t.providerId}::text end`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Data sources and their metadata
// ---------------------------------------------------------------------------

export const dataSources = pgTable(
  "data_sources",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    /** The driver's registry id. */
    engine: text("engine").notNull(),
    /** The connection form's value without its secrets. */
    settings: document(formValueSchema, "data source's settings")("settings").notNull(),
    /** Secret settings by key, each sealed by the secret box for this source and key. */
    secrets: document(
      z.record(z.string(), z.string()),
      "data source's secrets",
    )("secrets").notNull(),
    /** The zone values without one are read in; null for UTC. */
    timeZone: text("time_zone"),
    /** Seconds a result may be served from the cache; null when its results are not cached. */
    cacheTtlSeconds: integer("cache_ttl_seconds"),
    /**
     * How many statements the installation runs on it at once, all servers
     * together; null for its engine's default.
     */
    statementLimit: integer("statement_limit"),
    syncIntervalMinutes: integer("sync_interval_minutes").notNull().default(60),
    /**
     * For a synced source: the largest its copy may grow while a sync
     * writes it, in gigabytes; null for the default (`DEFAULT_COPY_LIMIT_GB`).
     */
    copyLimitGb: integer("copy_limit_gb"),
    /** Raised whenever the connection changes, so pools and cached results are not reused. */
    settingsVersion: integer("settings_version").notNull().default(1),
    /**
     * Raised by each change to its other properties (name, description,
     * sync interval, sampling, schemas, statement limit, result lifetime):
     * a change to one names the revision it read and is refused over a
     * newer one.
     */
    revision: integer("revision").notNull().default(1),
    /**
     * Raised by every sync or metadata edit that changes its tables or fields,
     * so cached results (of SQL too) are not served for an older shape.
     */
    metadataGeneration: integer("metadata_generation").notNull().default(1),
    /** Whether its tables are sampled for field profiles after a sync. */
    profiling: boolean("profiling").notNull().default(true),
    /** Raised whenever its data grants are replaced, or go with a group that is deleted. */
    grantsRevision: integer("grants_revision").notNull().default(0),
    /** The only schemas sync reads; null for every schema. */
    schemas: document(syncSchemasSchema, "list of schemas")("schemas"),
    syncStatus: text("sync_status", { enum: SYNC_STATUSES }).notNull().default("pending"),
    syncStartedAt: at("sync_started_at"),
    lastSyncedAt: at("last_synced_at"),
    lastSyncError: text("last_sync_error"),
    /**
     * The round of sync that may write: raised when a sync begins reading
     * the source from the start, and when that round is over (it finished,
     * or the connection or the schemas changed). Each table records the
     * round it was last read in, so a sync that takes several passes knows
     * what it has read, and a pass of a round that is over writes nothing.
     */
    syncRound: integer("sync_round").notNull().default(0),
    /** While a round is unfinished, what it has read; null once it finished. */
    syncProgress: document(syncProgressSchema.nullable(), "sync progress")("sync_progress"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("data_sources_name_key").on(sql`lower(${t.name})`),
    check("data_sources_sync_status_check", sql`${t.syncStatus} in (${oneOf(SYNC_STATUSES)})`),
  ],
);

/** Where each table's next pull starts: the mark each pull of a published copy ended with, by table. */
export const copyMarksSchema = z.strictObject({
  version: z.literal(1),
  tables: z.record(z.string(), jsonSchema),
});

/** The working copy a synced source's sync writes, until it is published. */
export const workingCopySchema = z.strictObject({
  version: z.literal(1),
  /** Its file in the source's folder. */
  file: z.string().min(1).max(200),
  /** What the copy's data depends on (`SyncedKind.scope`) when it was begun. */
  scope: jsonSchema,
  /** When its first pass began reading: the earliest the copy's data can be from. */
  startedAt: z.iso.datetime({ offset: true }),
  /**
   * When its round began, on the application database's clock: a round
   * older than a day ends unfinished. Absent for a working copy begun
   * before it was kept; its age is then counted from the next pass.
   */
  roundStartedAt: z.iso.datetime({ offset: true }).optional(),
  /**
   * What the round was begun with: a keyed digest (the server's secret key's,
   * `SecretBox.digest`) of the source's settings and secrets, but those its
   * kind declares as reading alike. A pass begun with other settings, or with
   * a secret replaced, ends the round. Without the key it tells nothing of
   * the secrets; absent for a working copy begun before it was kept, which
   * ends its round too.
   */
  settings: z.string().max(128).optional(),
  /**
   * The server whose own disk the file is on (`servers.id`), where working
   * copies are not written in the folder servers share
   * (`NOVI_SYNC_WORK_DIR`): its next pass is that server's while it is up.
   */
  server: z.string().max(400).optional(),
  /**
   * When its last pass let it go, on the application database's clock: how
   * long other servers leave the next pass to `server` counts from it.
   */
  leftAt: z.iso.datetime({ offset: true }).optional(),
  /**
   * When `server` was last known to be up, on the same clock: written as it
   * lets the copy go and every few seconds after, while it is
   * (`showWorkingCopies`). Its row in `servers` goes when it does.
   */
  seenAt: z.iso.datetime({ offset: true }).optional(),
  /** Requests its passes have sent so far. */
  requests: z.number().int().min(0),
});

/** Files of copies no longer published, kept until no question can still be reading them. */
export const supersededCopiesSchema = z.strictObject({
  version: z.literal(1),
  files: z
    .array(
      z.strictObject({ file: z.string().min(1).max(200), at: z.iso.datetime({ offset: true }) }),
    )
    .max(1000),
});

/** The last sync of a copy that ended. */
export const copyRunSchema = z.strictObject({
  version: z.literal(1),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }),
  rows: z.number().int().min(0),
  requests: z.number().int().min(0),
  outcome: z.enum(["published", "stopped", "waiting", "failed", "unfinished"]),
  /** What else the sync did that an administrator should know: it started the copy over, and why. */
  note: z.string().max(500).optional(),
});

/**
 * A synced source's copy: the generation its questions read (a DuckDB file
 * in the source's folder, with its declaration beside it), and the state of
 * the sync that writes the next. One row per synced source, made by its
 * first sync.
 */
export const syncedCopies = pgTable("synced_copies", {
  datasourceId: uuid("datasource_id")
    .primaryKey()
    .references(() => dataSources.id, { onDelete: "cascade" }),
  /** Raised by each copy published; 0 before the first. Pools are opened for one generation. */
  generation: integer("generation").notNull().default(0),
  /** The published copy's file in the source's folder; null before the first. */
  file: text("file"),
  /**
   * The id of the folder of copies the published copy was made in (its
   * marker's, `sync-folder.ts`): a server that cannot find the copy tells a
   * folder it does not share from a copy gone from the one it does. Null
   * before the first copy, and for one published before it was kept.
   */
  folder: text("folder"),
  /** When the published copy's data was taken from the service. */
  asOf: at("as_of"),
  /** The published copy's size, in bytes. */
  bytes: bigint("bytes", { mode: "number" }),
  /** What the published copy's data depends on (`SyncedKind.scope`). */
  scope: document(jsonSchema.nullable(), "copy's scope")("scope"),
  marks: document(copyMarksSchema, "copy's marks")("marks").notNull(),
  working: document(workingCopySchema.nullable(), "working copy")("working"),
  superseded: document(supersededCopiesSchema, "superseded copies")("superseded").notNull(),
  lastRun: document(copyRunSchema.nullable(), "copy's last sync")("last_run"),
  /** The sync job an administrator asked to stop; it stops within a batch, keeping what it wrote. */
  stopJobId: uuid("stop_job_id"),
  /**
   * The claim of the sync that holds the copy's state: made when a sync
   * takes its job, and the condition of every write a sync makes to this
   * row and to the source's sync state, what follows a publish included
   * (reading the copy's tables), so one that lost its job writes nothing.
   * Null once the sync that held it ended and let it go; its working copy
   * may then be gone on with by the next.
   */
  claim: text("claim"),
  /**
   * Passes in a row that took the claim and left no outcome: their server
   * died or stalled before it recorded how the pass ended (a pass is ended
   * by what it records, and by letting the claim go after what follows a
   * publish). Taking the claim counts one; recording an outcome sets it to
   * none. A pass that finds `MAX_UNENDED_PASSES` is not run: the round
   * ends, and the source is not read again until an administrator asks.
   */
  unendedPasses: integer("unended_passes").notNull().default(0),
  /** While the service has asked Novi to wait: when its sync may go on. */
  waitUntil: at("wait_until"),
  updatedAt: updatedAt(),
});

export const TABLE_KINDS = ["table", "view", "materialized-view", "external"] as const;

/** The column names of a table's partition or sort key, in order. */
const keyColumnsSchema = z.array(z.string()).max(64);

export const tables = pgTable(
  "tables",
  {
    id: uuid("id").primaryKey(),
    datasourceId: uuid("datasource_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    /** Null where the engine has no schemas. */
    schema: text("schema"),
    /** Exactly as the database reports it. */
    name: text("name").notNull(),
    displayName: text("display_name").notNull(),
    description: text("description"),
    kind: text("kind", { enum: TABLE_KINDS }).notNull(),
    visible: boolean("visible").notNull().default(true),
    /** Only for file-backed tables. A change names the revision its preview began on. */
    uploadedBy: uuid("uploaded_by"),
    uploadRevision: integer("upload_revision").notNull().default(0),
    /** False once a sync no longer finds it; true again if it returns. */
    active: boolean("active").notNull().default(true),
    rowEstimate: doublePrecision("row_estimate"),
    /** The columns the engine partitions it by, in order; what sync last found. */
    partitionKey: document(
      keyColumnsSchema,
      "partition key",
    )("partition_key")
      .notNull()
      .default([]),
    /** The columns the engine keeps it sorted by, in order; what sync last found. */
    sortKey: document(keyColumnsSchema, "sort key")("sort_key").notNull().default([]),
    /**
     * The column whose time says when a row is from: what sync last found,
     * or an administrator's choice (`mainTime` in `edited`), which may be
     * none, or a column that has left the table since.
     */
    mainTime: text("main_time"),
    /** When its fields were last profiled; profiling takes the longest unprofiled first. */
    profiledAt: at("profiled_at"),
    /** The source's sync round that last read it (see `data_sources.sync_round`). */
    seenRound: integer("seen_round"),
    /** Properties an administrator changed, which sync leaves alone. */
    edited: document(editedSchema, "list of edits")("edited").notNull(),
    /** What the last sync read from the database, to put an edit back to. */
    found: document(
      foundTableSchema,
      "what sync found",
    )("found")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("tables_datasource_schema_name_key")
      .on(t.datasourceId, t.schema, t.name)
      .nullsNotDistinct(),
    check("tables_kind_check", sql`${t.kind} in (${oneOf(TABLE_KINDS)})`),
  ],
);

export const FIELD_VISIBILITIES = ["visible", "details", "hidden"] as const;

export const fields = pgTable(
  "fields",
  {
    id: uuid("id").primaryKey(),
    tableId: uuid("table_id")
      .notNull()
      .references(() => tables.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    displayName: text("display_name").notNull(),
    description: text("description"),
    databaseType: text("database_type").notNull(),
    baseType: text("base_type").notNull(),
    semanticType: text("semantic_type"),
    temporalStorage: text("temporal_storage"),
    position: integer("position").notNull(),
    nullable: boolean("nullable").notNull(),
    /** Part of a primary key the engine enforces as unique. */
    primaryKey: boolean("primary_key").notNull(),
    /** Part of a primary key the table declares and the engine does not enforce. */
    declaredPrimaryKey: boolean("declared_primary_key").notNull().default(false),
    /** The column it refers to, whether the database or an administrator said so, and whether it is checked. */
    foreignKey: document(fieldForeignKeySchema.nullable(), "foreign key")("foreign_key"),
    visibility: text("visibility", { enum: FIELD_VISIBILITIES }).notNull().default("visible"),
    display: document(fieldDisplaySchema.nullable(), "field display")("display"),
    fingerprint: document(fingerprintSchema.nullable(), "field fingerprint")("fingerprint"),
    active: boolean("active").notNull().default(true),
    edited: document(editedSchema, "list of edits")("edited").notNull(),
    /** What the last sync read from the database, to put an edit back to. */
    found: document(
      foundFieldSchema,
      "what sync found",
    )("found")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("fields_table_name_key").on(t.tableId, t.name),
    check("fields_visibility_check", sql`${t.visibility} in (${oneOf(FIELD_VISIBILITIES)})`),
  ],
);

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

/**
 * Collections form one tree under the root (`ROOT_COLLECTION_ID`) plus one
 * tree per person under their personal collection, which has an owner and
 * no parent.
 */
export const collections = pgTable(
  "collections",
  {
    id: uuid("id").primaryKey(),
    parentId: uuid("parent_id"),
    /** Set on a personal collection only (not on collections inside it). */
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "cascade" }),
    /**
     * Whose personal tree it is in (the personal collection itself
     * included); null in the shared tree. Kept with its place, so lists
     * leave other people's personal collections out in SQL.
     */
    personalOwnerId: uuid("personal_owner_id"),
    /**
     * The collections from the top of its tree (the root, or a personal
     * collection) down to it, itself included: what a list decides access
     * on in its statement (`access/checker.ts`). Written with its place,
     * under the tree's lock; empty for one whose place reaches no top,
     * which nobody but an administrator sees.
     */
    path: uuid("path").array().notNull().default(sql`'{}'::uuid[]`),
    name: text("name").notNull(),
    sortKey: sortKey(),
    description: text("description"),
    /** Raised by every change to it: its name, description, place, and trash state. */
    revision: integer("revision").notNull().default(1),
    archivedAt: at("archived_at"),
    archivedBy: uuid("archived_by").references(() => users.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "collections_parent_fkey",
      columns: [t.parentId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    unique("collections_owner_key").on(t.ownerId),
    index("collections_parent_idx").on(t.parentId),
    // A collection's children by name and by when they changed; the trash, newest first.
    index("collections_children_name_idx")
      .on(t.parentId, byBytes(t.sortKey), t.id)
      .where(sql`${t.archivedAt} is null`),
    index("collections_children_updated_idx")
      .on(t.parentId, t.updatedAt, t.id)
      .where(sql`${t.archivedAt} is null`),
    index("collections_trash_idx").on(t.archivedAt, t.id).where(sql`${t.archivedAt} is not null`),
    index("collections_personal_owner_idx").on(t.personalOwnerId),
    index("collections_updated_idx").on(t.updatedAt, t.id).where(sql`${t.archivedAt} is null`),
    check(
      "collections_place_check",
      sql`(${t.id} = ${literal(ROOT_COLLECTION_ID)} and ${t.parentId} is null and ${t.ownerId} is null)
        or (${t.id} <> ${literal(ROOT_COLLECTION_ID)} and ((${t.parentId} is null) <> (${t.ownerId} is null)))`,
    ),
  ],
);

export const dashboards = pgTable(
  "dashboards",
  {
    id: uuid("id").primaryKey(),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    sortKey: sortKey(),
    description: text("description"),
    parameters: document(
      z.array(parameterSchema),
      "dashboard's parameters",
    )("parameters").notNull(),
    revision: integer("revision").notNull().default(1),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: at("archived_at"),
    archivedBy: uuid("archived_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("dashboards_collection_idx").on(t.collectionId),
    index("dashboards_items_name_idx")
      .on(t.collectionId, byBytes(t.sortKey), t.id)
      .where(sql`${t.archivedAt} is null`),
    index("dashboards_items_updated_idx")
      .on(t.collectionId, t.updatedAt, t.id)
      .where(sql`${t.archivedAt} is null`),
    index("dashboards_updated_idx").on(t.updatedAt, t.id).where(sql`${t.archivedAt} is null`),
    index("dashboards_trash_idx").on(t.archivedAt, t.id).where(sql`${t.archivedAt} is not null`),
  ],
);

export const QUERY_TYPES = ["structured", "native"] as const;

/**
 * Every table a question's query reads itself, by schema and name, each
 * of another data source than the question's naming it (and only those,
 * so a question of one data source is written one way).
 */
export const readTablesSchema = z.array(
  z.strictObject({
    datasourceId: idSchema.optional(),
    schema: z.string().nullable(),
    table: z.string(),
  }),
);

/**
 * What the tables a query reads through foreign keys were worked out
 * from: its data source's metadata at `generation`, and the questions it
 * is built on (directly or not) at their revisions; and whether it
 * resolved. When either has changed, what is stored may no longer be what
 * it reads (`db/question-reads.ts`).
 */
export const readsBasisSchema = z.strictObject({
  generation: z.number().int(),
  questions: z.array(z.strictObject({ id: idSchema, revision: z.number().int() })),
  resolved: z.boolean(),
});

/** A saved question: in a collection, or belonging to exactly one dashboard. */
export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey(),
    collectionId: uuid("collection_id").references(() => collections.id, {
      onDelete: "restrict",
    }),
    dashboardId: uuid("dashboard_id").references((): AnyPgColumn => dashboards.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    sortKey: sortKey(),
    description: text("description"),
    /** The query's data source, kept beside the query for lookups; null once the source is deleted. */
    datasourceId: uuid("datasource_id").references(() => dataSources.id, {
      onDelete: "set null",
    }),
    queryType: text("query_type", { enum: QUERY_TYPES }).notNull(),
    query: document(querySchema, "query")("query").notNull(),
    /**
     * Every table its query reads itself: its source, its joins' sources,
     * and the tables it reaches through foreign keys, as the query
     * pipeline resolves them (`db/question-reads.ts`); none for SQL, which
     * needs the whole source. A list decides data access in its statement
     * on it (`access/statements.ts`). Null until the server has written it.
     */
    readTables: document(readTablesSchema.nullable(), "list of tables read")("read_tables"),
    /**
     * For a query that follows foreign keys, what its `readTables` were
     * worked out from; null for one that follows none, whose tables are
     * its query's alone.
     */
    readsBasis: document(readsBasisSchema.nullable(), "basis of the tables read")("reads_basis"),
    /** The saved questions its query is built on, directly; null for none, and until written. */
    builtOn: uuid("built_on").array(),
    /**
     * The longest chain of saved questions under it, through `builtOn`: 0
     * for one built on none, at most `MAX_DEPTH + 1` (`db/question-reads.ts`),
     * whatever order a run walks them in. A run and a list's statement
     * both refuse one deeper than `MAX_DEPTH`. Null until written.
     */
    depth: integer("depth"),
    visualization: document(visualizationSchema, "visualization")("visualization").notNull(),
    resultColumns: document(
      storedColumnsSchema,
      "list of result columns",
    )("result_columns").notNull(),
    revision: integer("revision").notNull().default(1),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: at("archived_at"),
    archivedBy: uuid("archived_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("questions_collection_idx").on(t.collectionId),
    index("questions_dashboard_idx").on(t.dashboardId),
    index("questions_datasource_idx").on(t.datasourceId),
    // What is built on a question (`dependents`). Each row goes into it as it is saved. A GIN index
    // otherwise keeps rows in a list until that is full or the table is vacuumed, which nothing
    // does to an embedded database, and every lookup reads the whole list.
    index("questions_built_on_idx").using("gin", t.builtOn).with({ fastupdate: "off" }),
    // The questions whose tables read through keys may go stale, by data source.
    index("questions_reads_basis_idx").on(t.datasourceId).where(sql`${t.readsBasis} is not null`),
    index("questions_items_name_idx")
      .on(t.collectionId, byBytes(t.sortKey), t.id)
      .where(sql`${t.archivedAt} is null`),
    index("questions_items_updated_idx")
      .on(t.collectionId, t.updatedAt, t.id)
      .where(sql`${t.archivedAt} is null`),
    index("questions_updated_idx").on(t.updatedAt, t.id).where(sql`${t.archivedAt} is null`),
    index("questions_trash_idx").on(t.archivedAt, t.id).where(sql`${t.archivedAt} is not null`),
    check("questions_place_check", sql`(${t.collectionId} is null) <> (${t.dashboardId} is null)`),
    check("questions_query_type_check", sql`${t.queryType} in (${oneOf(QUERY_TYPES)})`),
  ],
);

export const dashboardTabs = pgTable(
  "dashboard_tabs",
  {
    id: uuid("id").primaryKey(),
    dashboardId: uuid("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [index("dashboard_tabs_dashboard_idx").on(t.dashboardId)],
);

export const CARD_KINDS = ["question", "text", "heading", "link"] as const;

/** What a text, heading, or link card shows; empty for a question card. */
export const cardContentSchema = z.union([
  z.strictObject({ text: z.string().max(20_000) }),
  z.strictObject({ url: z.string().max(2000), title: z.string().max(255).optional() }),
  z.strictObject({}),
]);

export const dashboardCards = pgTable(
  "dashboard_cards",
  {
    id: uuid("id").primaryKey(),
    dashboardId: uuid("dashboard_id")
      .notNull()
      .references(() => dashboards.id, { onDelete: "cascade" }),
    tabId: uuid("tab_id").references(() => dashboardTabs.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CARD_KINDS }).notNull(),
    questionId: uuid("question_id").references(() => questions.id, { onDelete: "cascade" }),
    x: integer("x").notNull(),
    y: integer("y").notNull(),
    w: integer("w").notNull(),
    h: integer("h").notNull(),
    content: document(cardContentSchema, "card")("content").notNull(),
    overrides: document(cardOverridesSchema, "card's overrides")("overrides").notNull(),
    wiring: document(z.array(cardWiringSchema), "card's wiring")("wiring").notNull(),
  },
  (t) => [
    index("dashboard_cards_dashboard_idx").on(t.dashboardId),
    index("dashboard_cards_question_idx").on(t.questionId),
    check("dashboard_cards_kind_check", sql`${t.kind} in (${oneOf(CARD_KINDS)})`),
    check(
      "dashboard_cards_question_check",
      sql`(${t.kind} = 'question') = (${t.questionId} is not null)`,
    ),
    check(
      "dashboard_cards_grid_check",
      sql`${t.x} >= 0 and ${t.w} >= 1 and ${t.x} + ${t.w} <= 24 and ${t.y} >= 0 and ${t.h} >= 1`,
    ),
  ],
);

/** What each person opened last, for "recent items". */
export const recentViews = pgTable(
  "recent_views",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    entityType: text("entity_type", { enum: ["collection", "question", "dashboard"] }).notNull(),
    entityId: uuid("entity_id").notNull(),
    viewedAt: at("viewed_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "recent_views_pkey", columns: [t.userId, t.entityType, t.entityId] }),
    index("recent_views_user_idx").on(t.userId, t.viewedAt),
  ],
);

/** A snapshot of a question or dashboard at each save. */
export const revisions = pgTable(
  "revisions",
  {
    id: uuid("id").primaryKey(),
    entityType: text("entity_type", { enum: ["question", "dashboard"] }).notNull(),
    entityId: uuid("entity_id").notNull(),
    revision: integer("revision").notNull(),
    snapshot: document(jsonSchema, "revision")("snapshot").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    /** The date of the version restored, kept even after that snapshot is pruned. */
    restoredFrom: at("restored_from"),
    /** What the change was, as an agent that published it said. */
    note: text("note"),
    /** The token of the agent that published it; null for a person's own save. */
    agentTokenId: uuid("agent_token_id"),
    /** Novi made it itself, for nobody: a card went with its question when the trash emptied. */
    automatic: boolean("automatic").notNull().default(false),
    /**
     * A newer snapshot of the same thing follows it, so the history's age
     * bound may remove it; a thing's last snapshot never is. Set when the
     * next one is written.
     */
    superseded: boolean("superseded").notNull().default(false),
  },
  (t) => [
    unique("revisions_entity_revision_key").on(t.entityType, t.entityId, t.revision),
    // The history's age bound reads what it may remove, the oldest first (`content/history.ts`).
    index("revisions_superseded_idx").on(t.createdAt, t.id).where(sql`${t.superseded}`),
  ],
);

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export const CONTENT_LEVELS = ["none", "view", "edit"] as const;
export const DATA_LEVELS = ["none", "view", "query"] as const;

export const contentGrants = pgTable(
  "content_grants",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    level: text("level", { enum: CONTENT_LEVELS }).notNull(),
  },
  (t) => [
    primaryKey({ name: "content_grants_pkey", columns: [t.groupId, t.collectionId] }),
    check("content_grants_level_check", sql`${t.level} in (${oneOf(CONTENT_LEVELS)})`),
  ],
);

export const DATA_SCOPES = ["source", "schema", "table"] as const;

export const dataGrants = pgTable(
  "data_grants",
  {
    id: uuid("id").primaryKey(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    datasourceId: uuid("datasource_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: DATA_SCOPES }).notNull(),
    /** For a `schema` grant. */
    schema: text("schema"),
    /** For a `table` grant. */
    tableId: uuid("table_id").references(() => tables.id, { onDelete: "cascade" }),
    level: text("level", { enum: DATA_LEVELS }).notNull(),
    native: boolean("native").notNull().default(false),
    rowPolicy: document(exprSchema.nullable(), "row policy")("row_policy"),
  },
  (t) => [
    unique("data_grants_scope_key")
      .on(t.groupId, t.datasourceId, t.scope, t.schema, t.tableId)
      .nullsNotDistinct(),
    index("data_grants_datasource_idx").on(t.datasourceId),
    check("data_grants_level_check", sql`${t.level} in (${oneOf(DATA_LEVELS)})`),
    check(
      "data_grants_scope_check",
      sql`(${t.scope} = 'source' and ${t.schema} is null and ${t.tableId} is null)
        or (${t.scope} = 'schema' and ${t.schema} is not null and ${t.tableId} is null)
        or (${t.scope} = 'table' and ${t.schema} is null and ${t.tableId} is not null)`,
    ),
    check(
      "data_grants_native_check",
      sql`not ${t.native} or (${t.scope} = 'source' and ${t.level} = 'query')`,
    ),
    check(
      "data_grants_policy_check",
      sql`${t.rowPolicy} is null or (${t.scope} = 'table' and ${t.level} <> 'none')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Instance settings by key; see `services/settings.ts` for the keys. */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: document(jsonSchema, "setting")("value").notNull(),
  updatedAt: updatedAt(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
});

export const JOB_STATUSES = ["queued", "running", "done", "failed"] as const;

/** Queued and scheduled work, claimed by one server at a time. */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull(),
    payload: document(jsonObjectSchema, "job's payload")("payload").notNull(),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("queued"),
    /** Not before this time. */
    runAt: at("run_at").notNull(),
    /** Claims so far, counted when each is made, so a run whose server died uses one up. */
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    /** The server process running it. */
    lockedBy: text("locked_by"),
    lockedAt: at("locked_at"),
    /**
     * Random, written by each claim: only the run holding it may renew the
     * lease or record how the job ended, so a run whose lease was lost
     * changes nothing.
     */
    claimToken: text("claim_token"),
    /** When a running job whose lease is not renewed counts as abandoned. */
    leaseExpiresAt: at("lease_expires_at"),
    finishedAt: at("finished_at"),
    lastError: text("last_error"),
    /** At most one queued or running job has a given key, so a schedule does not pile work up. */
    dedupeKey: text("dedupe_key"),
    createdAt: createdAt(),
  },
  (t) => [
    index("jobs_claim_idx").on(t.status, t.runAt),
    uniqueIndex("jobs_dedupe_key").on(t.dedupeKey).where(sql`${t.status} in ('queued', 'running')`),
    check("jobs_status_check", sql`${t.status} in (${oneOf(JOB_STATUSES)})`),
  ],
);

/** Who did what to which entity, when, and from where. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey(),
    at: at("at").notNull(),
    /** `user` or `system`. */
    actorType: text("actor_type").notNull(),
    actorId: uuid("actor_id"),
    /** `question.update`, `user.deactivate`, `session.sign-in`, ... */
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    details: document(jsonObjectSchema, "audit event's details")("details").notNull(),
    ipAddress: text("ip_address"),
    requestId: text("request_id"),
    /** The token an agent acting for the person came with; null for the person themselves. */
    agentTokenId: uuid("agent_token_id"),
    /** The client that agent named itself, and the tool it called. */
    agentClient: text("agent_client"),
    agentTool: text("agent_tool"),
  },
  (t) => [
    index("audit_events_at_idx").on(t.at),
    index("audit_events_entity_idx").on(t.entityType, t.entityId),
    // One for each way Activity is filtered (`access/activity.ts`), each in the order it is read
    // in: a kind or a person whose events are all old is found without going over newer ones.
    index("audit_events_action_at_idx").on(t.action, t.at),
    index("audit_events_actor_at_idx").on(t.actorId, t.at),
    index("audit_events_person_at_idx").on(t.entityId, t.at).where(sql`${t.entityType} = 'user'`),
    // Only what can be an id, 36 characters: an event may hold anything there, and an index
    // refuses a row whose entry is too long for it.
    index("audit_events_user_at_idx")
      .on(sql`(${t.details}->>'userId')`, t.at)
      .where(sql`length(${t.details}->>'userId') = 36`),
    index("audit_events_owner_at_idx")
      .on(sql`(${t.details}->>'owner')`, t.at)
      .where(sql`length(${t.details}->>'owner') = 36`),
  ],
);

/** A revocable address and the copy its publisher confirmed. Only the address token’s hash is kept. */
export const publicLinks = pgTable(
  "public_links",
  {
    number: serial("number").unique(),
    id: uuid("id").primaryKey(),
    digest: text("digest").notNull().unique(),
    /**
     * The token `digest` is of, sealed for its managers to copy the address
     * again: erased as the link is stopped, and null where none was kept.
     */
    sealedToken: text("sealed_token"),
    label: text("label").notNull(),
    kind: text("kind", { enum: ["dashboard", "question"] }).notNull(),
    targetId: uuid("target_id").notNull(),
    makerId: uuid("maker_id")
      .notNull()
      .references(() => users.id),
    publishedAt: at("published_at").notNull(),
    publicationId: uuid("publication_id").notNull(),
    copy: document(publicationSchema, "published copy")("copy").notNull(),
    revision: integer("revision").notNull().default(1),
    lifetime: integer("lifetime").notNull(),
    ends: text("ends"),
    lastUsed: text("last_used"),
    stoppedAt: at("stopped_at"),
  },
  (t) => [
    index("public_links_target_idx").on(t.kind, t.targetId),
    check("public_links_stopped_address", sql`${t.stoppedAt} is null or ${t.sealedToken} is null`),
  ],
);

/** One row per query run: who, what, how long, how many rows, from the cache or not. */
export const queryExecutions = pgTable(
  "query_executions",
  {
    id: uuid("id").primaryKey(),
    startedAt: at("started_at").notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    datasourceId: uuid("datasource_id").references(() => dataSources.id, {
      onDelete: "set null",
    }),
    questionId: uuid("question_id").references(() => questions.id, { onDelete: "set null" }),
    dashboardId: uuid("dashboard_id").references(() => dashboards.id, { onDelete: "set null" }),
    /** What asked: `question`, `card`, `ad-hoc`, `field-values`, `download`. */
    context: text("context").notNull(),
    /** A hash of the statement and its parameters; neither is stored. */
    queryHash: text("query_hash"),
    durationMs: integer("duration_ms"),
    rowCount: integer("row_count"),
    cacheHit: boolean("cache_hit").notNull().default(false),
    /** The code the run failed with; null for one that did not, a download that a limit cut included. */
    errorCode: text("error_code"),
    /**
     * For a download whose file ended before its answer's last row, the
     * limit that ended it. Null for every other run, and for a download
     * recorded before Novi kept this.
     */
    cut: text("cut").$type<DownloadCut>(),
    /**
     * For a window of a table's reading: the reading's id, the same for each
     * of its windows. Nothing reads by it yet, so it has no index: building
     * one on a large installation blocks the runs servers record meanwhile.
     */
    readingId: uuid("reading_id"),
    publicLinkId: uuid("public_link_id"),
    publicationId: uuid("publication_id"),
    /** What the statement read in the engine, by its account; null where it does not say, or nothing ran. */
    rowsRead: bigint("rows_read", { mode: "number" }),
    bytesRead: bigint("bytes_read", { mode: "number" }),
    /** Bytes the engine billed for, where it bills by data read. */
    bytesBilled: bigint("bytes_billed", { mode: "number" }),
    /**
     * Whether what the statement read is its totals (it had ended), rather
     * than what it had read when the run ended; null where nothing was said.
     */
    readFinal: boolean("read_final"),
    /** The token, client, and tool of an agent that ran it for the person; null for the person. */
    agentTokenId: uuid("agent_token_id"),
    agentClient: text("agent_client"),
    agentTool: text("agent_tool"),
  },
  (t) => [
    index("query_executions_started_idx").on(t.startedAt),
    // What goes after a week (`jobs/retention.ts`), found without reading all that stays for longer.
    index("query_executions_sampled_idx")
      .on(t.startedAt)
      .where(sql`${t.context} = 'profile' and ${t.errorCode} is null`),
    index("query_executions_user_idx").on(t.userId),
    // The runs that let go of a question, dashboard, or public link when it is deleted for good.
    index("query_executions_question_idx").on(t.questionId).where(sql`${t.questionId} is not null`),
    index("query_executions_dashboard_idx")
      .on(t.dashboardId)
      .where(sql`${t.dashboardId} is not null`),
    index("query_executions_link_idx").on(t.publicLinkId).where(sql`${t.publicLinkId} is not null`),
  ],
);

/**
 * Each input of a question over several data sources, of one run: the run
 * is recorded once (`query_executions`, for its person, its history, and an
 * agent's budget), and each data source it read is here with that input's
 * own numbers, so whatever counts runs by data source counts it at each.
 * Removed with its run.
 */
export const queryExecutionInputs = pgTable(
  "query_execution_inputs",
  {
    /** The id the input's statement ran under at its source (`RunOptions.runId`). */
    id: uuid("id").primaryKey(),
    executionId: uuid("execution_id")
      .notNull()
      .references(() => queryExecutions.id, { onDelete: "cascade" }),
    /** The input's place among the run's, from 1. */
    position: integer("position").notNull(),
    datasourceId: uuid("datasource_id").references(() => dataSources.id, {
      onDelete: "set null",
    }),
    startedAt: at("started_at").notNull(),
    /** A hash of its statement; neither the statement nor its values are stored. */
    queryHash: text("query_hash"),
    durationMs: integer("duration_ms"),
    rowCount: integer("row_count"),
    /** Whether its rows came from the cache or another run's execution of the same statement. */
    cacheHit: boolean("cache_hit").notNull().default(false),
    errorCode: text("error_code"),
    rowsRead: bigint("rows_read", { mode: "number" }),
    bytesRead: bigint("bytes_read", { mode: "number" }),
    bytesBilled: bigint("bytes_billed", { mode: "number" }),
    readFinal: boolean("read_final"),
  },
  (t) => [
    index("query_execution_inputs_execution_idx").on(t.executionId),
    index("query_execution_inputs_source_idx").on(t.datasourceId, t.startedAt),
  ],
);

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export const AGENT_CLIENT_KINDS = ["personal", ...APP_KINDS] as const;

/**
 * A client agents connect through. Every token belongs to one. `personal`
 * is the one built-in client every personal access token belongs to; the
 * others are apps people connect by signing in, by how each became known
 * (`core`'s `APP_KINDS`).
 */
export const agentClients = pgTable(
  "agent_clients",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind", { enum: AGENT_CLIENT_KINDS }).notNull(),
    name: text("name").notNull(),
    /** The address of the document that identifies a `document` app; null for every other kind. */
    address: text("address").unique("agent_clients_address_key"),
    /**
     * The addresses a person may be sent back to. Null for `personal`, and
     * for `document`, whose document says them each time.
     */
    redirectUris: text("redirect_uris").array(),
    /** SHA-256 of a registered app's secret, as hex; null for an app without one. */
    secretHash: text("secret_hash"),
    /** Whether it asked for refresh tokens. Null for `personal` and `document`, as above. */
    refreshes: boolean("refreshes"),
    createdAt: createdAt(),
    /** The administrator who registered it. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("agent_clients_kind_idx").on(t.kind, t.createdAt),
    check("agent_clients_kind_check", sql`${t.kind} in (${oneOf(AGENT_CLIENT_KINDS)})`),
    check(
      "agent_clients_address_check",
      sql`(${t.kind} = 'document') = (${t.address} is not null)`,
    ),
    check(
      "agent_clients_registration_check",
      sql`(${t.kind} in ('dynamic', 'registered')) = (${t.redirectUris} is not null) and (${t.redirectUris} is null) = (${t.refreshes} is null)`,
    ),
    check("agent_clients_secret_check", sql`${t.secretHash} is null or ${t.kind} = 'registered'`),
  ],
);

/**
 * A token an agent comes with: whose it is, what it may do, and what it is
 * limited to. Only its hash is kept. Nothing about the person's access is
 * copied here: each request reads the person as they are then.
 *
 * What an app holds that its person allowed is one row too, for as long as
 * it is connected. Its access token and its refresh token are replaced in
 * the row at every refresh, so there is never a second live one, and the
 * budgets, drafts, and audit events that name the row go on naming it.
 */
export const accessTokens = pgTable(
  "access_tokens",
  {
    id: uuid("id").primaryKey(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => agentClients.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** SHA-256 of the token's text, as hex. */
    tokenHash: text("token_hash").notNull().unique("access_tokens_token_hash_key"),
    /** The address of the endpoint an app's token is for, and is refused elsewhere; null for a personal one. */
    resource: text("resource"),
    /** The host an app's person was sent back to when they allowed it; null for a personal one. */
    sentTo: text("sent_to"),
    /**
     * When the access token whose hash this is ends, for an app that
     * refreshes it; the row's own end is `expiresAt`. Null when it lives as
     * long as the row.
     */
    secretExpiresAt: at("secret_expires_at"),
    /** SHA-256 of the part of an app's refresh token that stays the same, which finds the row. */
    refreshFamilyHash: text("refresh_family_hash").unique("access_tokens_refresh_family_hash_key"),
    /** SHA-256 of the part that changes at every use: any other, with the same family, is spent. */
    refreshHash: text("refresh_hash"),
    /** `core`'s agent scopes, in their order. */
    scopes: text("scopes").array().notNull(),
    /** The data sources it may read; null for every one the person may. Never empty. */
    datasourceIds: uuid("datasource_ids").array(),
    /** The collections it may read and write; null for every one the person may. Never empty. */
    collectionIds: uuid("collection_ids").array(),
    createdAt: createdAt(),
    expiresAt: at("expires_at").notNull(),
    /** Written at most once a minute. */
    lastUsedAt: at("last_used_at"),
    /** The client it was last used from, as that client named itself. */
    lastClient: text("last_client"),
    revokedAt: at("revoked_at"),
    revokedBy: uuid("revoked_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("access_tokens_user_idx").on(t.userId, t.createdAt),
    index("access_tokens_created_idx").on(t.createdAt, t.id),
    index("access_tokens_client_idx").on(t.clientId),
    check("access_tokens_app_check", sql`(${t.resource} is null) = (${t.sentTo} is null)`),
    check(
      "access_tokens_refresh_check",
      sql`(${t.refreshFamilyHash} is null) = (${t.refreshHash} is null) and (${t.refreshHash} is null) = (${t.secretExpiresAt} is null) and (${t.refreshHash} is null or ${t.resource} is not null)`,
    ),
    check(
      "access_tokens_limits_check",
      sql`coalesce(cardinality(${t.datasourceIds}), 1) > 0 and coalesce(cardinality(${t.collectionIds}), 1) > 0`,
    ),
  ],
);

/**
 * An authorization code: what an app is handed when a person allows it, to
 * trade for its token. Bound to everything the person answered, single use,
 * and gone in a minute; kept for a day after, so a second use of one is
 * known and an answer cannot be given twice. Timed on the database's clock.
 */
export const agentCodes = pgTable(
  "agent_codes",
  {
    id: uuid("id").primaryKey(),
    /** SHA-256 of the code's text, as hex. */
    codeHash: text("code_hash").notNull().unique("agent_codes_code_hash_key"),
    /** The question the person answered: one question is allowed once. */
    questionId: uuid("question_id").notNull().unique("agent_codes_question_id_key"),
    clientId: uuid("client_id")
      .notNull()
      .references(() => agentClients.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** What the app called itself on the page the person answered. */
    name: text("name").notNull(),
    /** The address the code was sent to, exactly. */
    redirectUri: text("redirect_uri").notNull(),
    /** The PKCE challenge (S256). */
    challenge: text("challenge").notNull(),
    resource: text("resource").notNull(),
    scopes: text("scopes").array().notNull(),
    datasourceIds: uuid("datasource_ids").array(),
    collectionIds: uuid("collection_ids").array(),
    /** How long the app stays connected, in days, from when the code is traded. */
    days: integer("days").notNull(),
    /** Whether the app is given a refresh token. */
    refreshes: boolean("refreshes").notNull(),
    createdAt: createdAt(),
    expiresAt: at("expires_at").notNull(),
    /** When it was traded, or its person allowed the same app again before it was. */
    redeemedAt: at("redeemed_at"),
    /** What it was traded for; null for one that never was. */
    tokenId: uuid("token_id").references(() => accessTokens.id, { onDelete: "set null" }),
  },
  (t) => [
    index("agent_codes_user_idx").on(t.userId),
    index("agent_codes_client_idx").on(t.clientId),
    index("agent_codes_created_idx").on(t.createdAt),
    index("agent_codes_token_idx").on(t.tokenId),
  ],
);

export const DRAFT_KINDS = ["question", "dashboard"] as const;

/**
 * A question or dashboard an agent proposes: its owner's alone, shown on no
 * list and to no one else, opened from its link as unsaved changes, and
 * gone after its expiry. Not content.
 */
export const drafts = pgTable(
  "drafts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: DRAFT_KINDS }).notNull(),
    /** The draft as the tool took it, with the version of its shape (`db/draft-documents.ts`). */
    document: document(jsonObjectSchema, "draft")("document").notNull(),
    /**
     * The saved questions it shows or is built on (`db/draft-documents.ts`,
     * `draftUses`), so a question deleted for good finds the drafts that go
     * with it without reading their documents. Null for a draft nobody
     * worked them out for, which this release cannot read.
     */
    uses: uuid("uses").array(),
    /** The question or dashboard it would replace, and the revision it was made from. */
    replacesId: uuid("replaces_id"),
    replacesRevision: integer("replaces_revision"),
    /** Where a new item would go; null for the person's own collection. */
    collectionId: uuid("collection_id"),
    /**
     * The token that made it, or the one its app was given for it since
     * (`authorization/codes.ts`); and the client and tool that made it.
     */
    tokenId: uuid("token_id").references(() => accessTokens.id, { onDelete: "set null" }),
    client: text("client"),
    tool: text("tool").notNull(),
    createdAt: createdAt(),
    /** Thirty days after it was made or last opened (`agents/drafts.ts`). */
    expiresAt: at("expires_at").notNull(),
    /** When its person last opened it; null until they do. */
    openedAt: at("opened_at"),
    /** Set by the publish that saved it, in that save's transaction. */
    publishedAt: at("published_at"),
    /** What publishing made or replaced: set first for a dashboard it makes. */
    publishedId: uuid("published_id"),
    publishedRevision: integer("published_revision"),
  },
  (t) => [
    index("drafts_user_idx").on(t.userId),
    index("drafts_expires_idx").on(t.expiresAt),
    index("drafts_uses_idx").using("gin", t.uses),
    check("drafts_kind_check", sql`${t.kind} in (${oneOf(DRAFT_KINDS)})`),
    check(
      "drafts_replaces_check",
      sql`(${t.replacesId} is null) = (${t.replacesRevision} is null)`,
    ),
  ],
);

/**
 * What agents used in the current day, per token and per person, so every
 * server counts the same: each row a fixed window, started by its first
 * call, as rate limits are kept.
 */
export const agentUsage = pgTable(
  "agent_usage",
  {
    /** `token:<id>` or `person:<id>`. */
    key: text("key").primaryKey(),
    windowStart: at("window_start").notNull(),
    calls: integer("calls").notNull().default(0),
    statements: integer("statements").notNull().default(0),
    rows: bigint("rows", { mode: "number" }).notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    bytesRead: bigint("bytes_read", { mode: "number" }).notNull().default(0),
  },
  (t) => [index("agent_usage_window_idx").on(t.windowStart)],
);

/** Fixed-window counters for rate limits, kept here so every server shares them. */
export const rateLimits = pgTable(
  "rate_limits",
  {
    key: text("key").primaryKey(),
    windowStart: at("window_start").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [index("rate_limits_window_idx").on(t.windowStart)],
);

// ---------------------------------------------------------------------------
// Servers, and what they share of query runs
// ---------------------------------------------------------------------------

/** Binary data, as `bytea`. */
const bytes = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value)),
});

/**
 * The servers up in PostgreSQL mode, one row each, renewed by its heartbeat.
 * A server that stops deletes its row; one whose row has expired is gone,
 * and so is everything it held here (its shares, its waiters).
 */
export const servers = pgTable(
  "servers",
  {
    /** Made by the server when it starts: its host, process, and a random part. */
    id: text("id").primaryKey(),
    release: text("release").notNull(),
    startedAt: at("started_at").notNull(),
    seenAt: at("seen_at").notNull(),
    /** The database's time past which the server counts as gone unless it renews. */
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [index("servers_expires_idx").on(t.expiresAt)],
);

export const WORK_CLASSES = ["question", "download", "maintenance"] as const;

/**
 * The part of a data source's statement limit each server holds, by class
 * of work. The parts of the servers that are up add up to at most the
 * limit; a server changes only its own rows, under a lock on the source.
 */
export const sourceShares = pgTable(
  "source_shares",
  {
    datasourceId: uuid("datasource_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    workClass: text("class", { enum: WORK_CLASSES }).notNull(),
    /** Statements it may run at once. */
    held: integer("held").notNull(),
    /** Statements it runs and has waiting. */
    wanted: integer("wanted").notNull(),
    /** When its longest-waiting run began to wait; null when none waits. */
    waitingSince: at("waiting_since"),
  },
  (t) => [
    primaryKey({ columns: [t.datasourceId, t.serverId, t.workClass] }),
    check("source_shares_class_check", sql`${t.workClass} in (${oneOf(WORK_CLASSES)})`),
    check("source_shares_counts_check", sql`${t.held} >= 0 and ${t.wanted} >= 0`),
  ],
);

export const SHARED_EXECUTION_STATUSES = [
  "waiting",
  "running",
  "done",
  "failed",
  "abandoned",
] as const;

/**
 * Statements claimed by one server for every server: a run whose statement
 * is claimed waits for its outcome instead of running it again. The key is
 * a keyed digest of the run's cache key, so it reveals nothing of the
 * statement. A claim is held while its server is up and its lease lasts.
 * One given up without an outcome is deleted, unless its runs learned
 * something the next to claim the statement needs: that one is kept as
 * `abandoned`, which any server may claim.
 */
export const sharedExecutions = pgTable(
  "shared_executions",
  {
    key: text("key").primaryKey(),
    datasourceId: uuid("datasource_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    serverId: text("server_id").notNull(),
    /** Random, written by each claim: only that claim may renew or end it. */
    claimToken: text("claim_token").notNull(),
    status: text("status", { enum: SHARED_EXECUTION_STATUSES }).notNull(),
    /** Renewed by its server while it runs; never past the run's own deadline. */
    leaseExpiresAt: at("lease_expires_at").notNull(),
    /** The run's deadline: the lease is not renewed past it. */
    deadlineAt: at("deadline_at").notNull(),
    /** Once done: the stored result its waiters read. */
    entryId: uuid("entry_id"),
    /** Once failed: the error, sealed by the secret box (it may hold the database's own words). */
    error: text("error"),
    /**
     * That a run of the statement could not have its room once it had
     * started: whoever claims it next reserves its whole limit first. It
     * stays with the key until a claim ends with an outcome.
     */
    reserved: boolean("reserved").notNull().default(false),
    finishedAt: at("finished_at"),
  },
  (t) => [
    index("shared_executions_server_idx").on(t.serverId),
    check(
      "shared_executions_status_check",
      sql`${t.status} in (${oneOf(SHARED_EXECUTION_STATUSES)})`,
    ),
  ],
);

/** Which servers have runs waiting on a claimed statement, so its runner knows whether to go on. */
export const executionWaiters = pgTable(
  "execution_waiters",
  {
    key: text("key").notNull(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    since: at("since").notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.serverId] })],
);

export const STORED_RESULT_KINDS = ["cache", "handover"] as const;

/**
 * Results every server can read: cached results of sources that allow it,
 * and results handed to runs waiting on another server. Each is sealed by
 * the secret box and kept in chunks. The key is a keyed digest of the run's
 * cache key; nothing here holds a statement or its values.
 */
export const storedResults = pgTable(
  "stored_results",
  {
    /** Changes whenever a key's result is replaced, so a copy kept in memory knows it is old. */
    id: uuid("id").primaryKey(),
    key: text("key").notNull(),
    kind: text("kind", { enum: STORED_RESULT_KINDS }).notNull(),
    datasourceId: uuid("datasource_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    /**
     * The saved question whose run it was kept for, whose results go with it
     * when it is deleted for good; null for a run of no saved question.
     */
    questionId: uuid("question_id").references(() => questions.id, { onDelete: "cascade" }),
    settingsVersion: integer("settings_version").notNull(),
    metadataGeneration: integer("metadata_generation").notNull(),
    /** Bytes of its result as sent (what holding it in memory is counted as). */
    resultBytes: bigint("result_bytes", { mode: "number" }).notNull(),
    /** Bytes stored, in all its chunks. */
    storedBytes: bigint("stored_bytes", { mode: "number" }).notNull(),
    chunks: integer("chunks").notNull(),
    computedAt: at("computed_at").notNull(),
    expiresAt: at("expires_at").notNull(),
    usedAt: at("used_at").notNull(),
  },
  (t) => [
    uniqueIndex("stored_results_cache_key").on(t.key).where(sql`${t.kind} = 'cache'`),
    index("stored_results_key_idx").on(t.key),
    index("stored_results_datasource_idx").on(t.datasourceId),
    index("stored_results_question_idx").on(t.questionId).where(sql`${t.questionId} is not null`),
    index("stored_results_expires_idx").on(t.expiresAt),
    index("stored_results_used_idx").on(t.usedAt),
    check("stored_results_kind_check", sql`${t.kind} in (${oneOf(STORED_RESULT_KINDS)})`),
  ],
);

/** The sealed bytes of stored results, in order. */
export const storedResultChunks = pgTable(
  "stored_result_chunks",
  {
    resultId: uuid("result_id")
      .notNull()
      .references(() => storedResults.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    data: bytes("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.resultId, t.seq] })],
);

/** The single row serializes reservations and changes to the groups allowed to upload. */
export const uploadSettings = pgTable("upload_settings", {
  id: integer("id").primaryKey(),
  revision: integer("revision").notNull().default(0),
  source: uuid("source").references(() => dataSources.id, { onDelete: "set null" }),
});
/** No row means no capability, including for an installation being upgraded. */
export const uploadGrants = pgTable("upload_grants", {
  groupId: uuid("group_id")
    .primaryKey()
    .references(() => groups.id, { onDelete: "cascade" }),
});
const uploadPlan = z.strictObject({
  folder: z.string().optional(),
  hashes: z.record(z.string(), z.string()).optional(),
  timeZone: z.string().optional(),
  version: z.literal(1),
  choices: fileChoicesSchema,
  reading: fileReadingSchema.optional(),
  /** Destination order when the file's own positions differ. */
  columnOrder: z.array(z.string().max(255)).min(1).max(2000).optional(),
  rowsRead: z.int().nonnegative().optional(),
  token: z.uuid().optional(),
  groups: z.array(z.string()).optional(),
  impact: impactSchema.optional(),
  receiptRevision: z.string().optional(),
  canQuery: z.boolean().optional(),
  problem: z.string().nullable().optional(),
});
/** A reservation, a pending change or an immutable input of the published copy. */
export const uploads = pgTable(
  "uploads",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    source: uuid("source")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    parts: integer("parts").array().notNull().default([]),
    stage: text("stage", {
      enum: ["sending", "ready", "reading", "published", "done", "failed", "retired"],
    }).notNull(),
    mode: text("mode", { enum: ["create", "append", "replace", "remove"] }).notNull(),
    tableId: uuid("table_id").notNull(),
    revision: integer("revision").notNull(),
    physical: text("physical").notNull(),
    name: text("name").notNull(),
    plan: document(uploadPlan, "file reading")("plan").notNull(),
    generation: integer("generation"),
    error: text("error"),
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [
    index("uploads_stage_idx").on(t.stage, t.expiresAt),
    index("uploads_table_idx").on(t.tableId),
  ],
);

/** Only tested channel configurations are kept. */
export const channelConfigs = pgTable("channel_configs", {
  id: text("id").primaryKey(),
  revision: integer("revision").notNull(),
  settings: document(channelDocument, "delivery settings")("settings").notNull(),
});

/** The item reference survives removal so the owner can see why sending stopped. */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id),
    revision: integer("revision").notNull().default(1),
    spec: document(subscriptionSpec, "subscription")("spec").notNull(),
    zone: text("zone").notNull(),
    /**
     * Every time promised up to here was sent or recorded, and none up to
     * here is sent again. It never moves back, whatever the calendar does.
     */
    settledAt: at("settled_at").notNull(),
    /** The first time after `settledAt` by the row's schedule and zone. */
    nextAt: at("next_at").notNull(),
    paused: boolean("paused").notNull().default(false),
    failures: integer("failures").notNull().default(0),
    lastAt: at("last_at"),
    result: text("result"),
    ownerResult: text("owner_result"),
    jobId: uuid("job_id"),
  },
  (t) => [
    index("subscriptions_due").on(t.nextAt),
    index("subscriptions_owner").on(t.ownerId),
    index("subscriptions_people").using("gin", sql`(${t.spec}->'people')`),
    index("subscriptions_groups").using("gin", sql`(${t.spec}->'groups')`),
    index("subscriptions_item").on(sql`lower(${t.spec}->'item'->>'id')`),
  ],
);

/** A recipient can opt out even when a group keeps including them. */
export const subscriptionStops = pgTable(
  "subscription_stops",
  {
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => subscriptions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.subscriptionId, t.userId] })],
);

/** Until Activity records the outcome, this survives even deletion of the schedule. */
export const sendings = pgTable("sendings", {
  jobId: uuid("job_id").primaryKey(),
  subscriptionId: uuid("subscription_id").notNull(),
  revision: integer("revision").notNull(),
  requestedBy: uuid("requested_by").notNull(),
  itemId: uuid("item_id").notNull(),
  itemKind: text("item_kind").notNull(),
  dueAt: at("due_at").notNull(),
  startedAt: at("started_at"),
  recipients: integer("recipients").notNull().default(0),
});

/** A job has one durable delivery per person, shared by all its attempts. */
export const deliveries = pgTable(
  "deliveries",
  {
    id: uuid("id").primaryKey(),
    jobId: uuid("job_id").notNull(),
    subscriptionId: uuid("subscription_id").notNull(),
    /**
     * What the sender saw. Final beside `finishedAt`. Before that, `failed`
     * says the copy was not taken and `unknown` that the answer never came,
     * and either gives leave for one more handoff. An open receipt that says
     * nothing may be of a copy the channel accepted.
     */
    outcome: text("outcome").$type<"sent" | "failed" | "unknown">(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    /** Written before the single retry. A replacement key may produce a different link. */
    retryTokenHash: text("retry_token_hash").unique(),
    startedAt: at("started_at").notNull(),
    finishedAt: at("finished_at"),
  },
  (t) => [
    unique("deliveries_once").on(t.jobId, t.userId),
    index("deliveries_subscription").on(t.subscriptionId, t.userId, t.startedAt.desc()),
  ],
);

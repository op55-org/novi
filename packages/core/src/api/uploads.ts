import { z } from "zod";
import { idSchema } from "../ids.ts";
import { heldAsName } from "../names.ts";
import { defineRoute } from "../route.ts";
import { groupSummarySchema } from "./auth.ts";
import { entityNameSchema, idParamsSchema, okSchema } from "./common.ts";

/** The request limit also applies to each binary part. */
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024;
/** A file is refused before the first part leaves the browser. */
export function fileProblem(name: string, bytes: number, limit: number): string | null {
  if (/\.(xlsx?|ods)$/i.test(name)) return "Save the sheet as CSV and upload that.";
  if (!bytes) return "This file is empty. Choose a file with rows to read.";
  if (bytes > limit)
    return `A file can be at most ${uploadSize(limit)}. Ask the operator to raise the file limit.`;
  return null;
}
/** Writes a limit in the units the operator sets it in. */
export function uploadSize(bytes: number): string {
  if (bytes % 1024 ** 3 === 0) return `${bytes / 1024 ** 3} GB`;
  if (bytes % 1024 ** 2 === 0) return `${bytes / 1024 ** 2} MB`;
  return `${bytes.toLocaleString("en-US")} bytes`;
}

/** The slash dates are two explicit readings of the same text. */
export const fileTypes = [
  "text",
  "integer",
  "decimal",
  "boolean",
  "date",
  "day-first",
  "month-first",
  "local",
  "instant",
] as const;
/** How the reader interprets a nonempty value. */
export type FileType = (typeof fileTypes)[number];
const columnName = heldAsName(z.string().max(255), "A column name");
const choice = z.strictObject({
  name: columnName.optional(),
  type: z.enum(fileTypes).optional(),
  omit: z.boolean().optional(),
  emptyInvalid: z.boolean().optional(),
});
/** Corrections by position, including columns to leave out. */
export const fileChoicesSchema = z.strictObject({
  header: z.boolean().optional(),
  columns: z.array(choice).max(2000).optional(),
});
/** A request to read an immutable file. */
export type FileChoices = z.infer<typeof fileChoicesSchema>;
const column = z.strictObject({
  name: columnName,
  type: z.enum(fileTypes),
  scale: z.int().min(0).max(38),
  omit: z.boolean(),
  emptyInvalid: z.boolean(),
});
/** Everything needed to reproduce the reading, including the columns left out. */
export const fileReadingSchema = z.strictObject({
  version: z.literal(1),
  delimiter: z.enum([",", ";", "\t", "|"]),
  header: z.boolean(),
  columns: z.array(column).min(1).max(2000),
  rows: z.int().nonnegative(),
});
/** The reader's choices for one file. */
export type FileReading = z.infer<typeof fileReadingSchema>;
/** Counts cover the whole file. Only the examples and first rows are bounded samples. */
export const fileSampleSchema = z.strictObject({
  reading: fileReadingSchema,
  values: z.array(z.array(z.string().nullable())),
  problems: z.array(
    z.strictObject({ count: z.int(), examples: z.array(z.string()), ambiguous: z.boolean() }),
  ),
});
/** What the writer saw before any table exists. */
export type FileSample = z.infer<typeof fileSampleSchema>;

const addresses = z.strictObject({ count: z.int().nonnegative(), references: z.array(z.string()) });
const uses = z.strictObject({ names: z.array(z.string()), others: z.int().nonnegative() });
/** Affected uses grouped by what a person will need to fix. */
export const impactSchema = z.strictObject({
  links: addresses
    .extend({
      broken: addresses,
      filters: addresses,
      uncertain: addresses,
      fewer: addresses.optional(),
      /** Every way a field reaches a link's outputs, one entry for each thing calculated from it. */
      exposures: z
        .array(
          z.strictObject({
            reference: z.string(),
            field: z.string(),
            outputs: z.array(z.string()),
            /** Whether the outputs are calculated from the field, and what they calculate, in words. */
            calculated: z.boolean().optional(),
            calculation: z.string().optional(),
            /** Whether they only use the field: none of its values can be read from them. */
            used: z.boolean().optional(),
          }),
        )
        .optional(),
      losses: z
        .array(z.strictObject({ reference: z.string(), columns: z.array(z.string()) }))
        .optional(),
      atRisk: addresses.optional(),
      collisions: addresses.optional(),
      missingSql: addresses.optional(),
      mayRead: z.boolean().optional(),
      direct: addresses.optional(),
      columns: z
        .strictObject({
          shown: z.array(z.string()),
          used: z.array(z.string()).optional(),
          choices: z.array(z.string()).optional(),
          private: z.array(z.string()),
          gone: z.array(z.string()),
          possible: z.array(z.string()).optional(),
          possibleGone: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  readers: uses.optional(),
  possibleSql: uses.optional(),
  sqlAtRisk: z.boolean().optional(),
  filters: z.array(z.string()),
  policies: z.array(z.string()),
  metadata: z.array(z.string()),
  signature: z.string(),
  names: z.array(z.string()),
  others: z.int(),
  columns: z.array(z.string()),
});
/** Saved questions and dashboard uses affected by a table change. */
export type UploadImpact = z.infer<typeof impactSchema>;
const review = fileSampleSchema.extend({
  token: idSchema,
  timeZone: z.string(),
  groups: z.array(z.string()),
  canQuery: z.boolean(),
  impact: impactSchema,
  problem: z.string().nullable(),
});
/** The account of a file and who can see it, tied to a confirmation token. */
export type UploadReview = z.infer<typeof review>;
const target = z.strictObject({
  id: idSchema,
  revision: z.int(),
  mode: z.enum(["replace", "append"]),
});
const status = z.strictObject({
  id: idSchema,
  fileName: z.string(),
  size: z.int(),
  received: z.int(),
  parts: z.array(z.int()),
  hashes: z.record(z.string(), z.string()).optional(),
  rows: z.int(),
  stage: z.enum(["sending", "ready", "reading", "done", "failed"]),
  error: z.string().nullable(),
  impact: impactSchema.optional(),
  table: z.strictObject({ source: idSchema, name: z.string() }).nullable(),
  target: target.nullable(),
  name: z.string(),
  choices: fileChoicesSchema,
});
/** Progress kept across reloads on every server. */
export type UploadStatus = z.infer<typeof status>;
const management = z.strictObject({
  id: idSchema,
  revision: z.int(),
  name: z.string(),
  impact: impactSchema,
});
/** A table the person may change. */
export type UploadedTable = z.infer<typeof management>;
const permissions = z.strictObject({
  source: idSchema.nullable(),
  revision: z.int(),
  groups: z.array(groupSummarySchema),
  allowed: z.array(idSchema),
});
const revision = z.int().nonnegative();
/** Binary parts have no JSON body. The handler counts and writes the request stream. */
export const uploadRoutes = {
  options: defineRoute({
    summary: "Limits for this installation and whether the person may upload.",
    method: "GET",
    path: "/api/v1/uploads",
    response: z.strictObject({
      allowed: z.boolean(),
      fileBytes: z.int(),
      columns: z.int(),
      totalBytes: z.int(),
    }),
  }),
  begin: defineRoute({
    summary: "Reserve a file and the table revision it will change.",
    method: "POST",
    path: "/api/v1/uploads",
    body: z.strictObject({
      fileName: heldAsName(z.string().min(1).max(512), "The file name"),
      size: z.int().nonnegative(),
      target: target.optional(),
    }),
    response: status,
  }),
  part: defineRoute({
    summary: "Store one numbered part once.",
    method: "PUT",
    path: "/api/v1/uploads/:id/parts/:part",
    params: z.strictObject({ id: idSchema, part: z.coerce.number().int().nonnegative() }),
    response: z.strictObject({ received: z.int() }),
  }),
  finish: defineRoute({
    summary: "Assemble a file after all its parts have arrived.",
    method: "POST",
    path: "/api/v1/uploads/:id/finish",
    params: idParamsSchema,
    response: status,
  }),
  status: defineRoute({
    summary: "Show the sender how much of a file has arrived or been read.",
    method: "GET",
    path: "/api/v1/uploads/:id",
    params: idParamsSchema,
    response: status,
  }),
  discard: defineRoute({
    summary: "Abandon an unconfirmed file.",
    method: "DELETE",
    path: "/api/v1/uploads/:id",
    params: idParamsSchema,
    response: okSchema,
  }),
  preview: defineRoute({
    summary: "Read the file with corrections and report affected questions.",
    method: "POST",
    path: "/api/v1/uploads/:id/preview",
    params: idParamsSchema,
    body: fileChoicesSchema,
    response: review,
  }),
  confirm: defineRoute({
    summary: "Queue the reading the person confirmed.",
    method: "POST",
    path: "/api/v1/uploads/:id/confirm",
    params: idParamsSchema,
    body: z.strictObject({ name: entityNameSchema, token: idSchema }),
    response: status,
  }),
  mine: defineRoute({
    summary: "The sender's own table names, including tables they cannot query.",
    method: "GET",
    path: "/api/v1/uploaded-tables",
    query: z.strictObject({ after: idSchema.optional() }),
    response: z.strictObject({
      tables: z.array(z.strictObject({ id: idSchema, name: z.string(), canQuery: z.boolean() })),
      next: idSchema.nullable(),
    }),
  }),
  manage: defineRoute({
    summary: "A table this person may manage, with its uses.",
    method: "GET",
    path: "/api/v1/uploaded-tables/:id",
    params: idParamsSchema,
    response: management.nullable(),
  }),
  rename: defineRoute({
    summary: "Rename the uploaded table at the given revision.",
    method: "PATCH",
    path: "/api/v1/uploaded-tables/:id",
    params: idParamsSchema,
    body: z.strictObject({ name: entityNameSchema, revision }),
    response: okSchema,
  }),
  remove: defineRoute({
    summary: "Remove the table after checking its uses.",
    method: "DELETE",
    path: "/api/v1/uploaded-tables/:id",
    params: idParamsSchema,
    body: z.strictObject({ revision, impact: impactSchema }),
    response: status,
  }),
  permissions: defineRoute({
    summary: "Groups administrators may allow to upload files.",
    method: "GET",
    path: "/api/v1/permissions/uploads",
    access: "admin",
    response: permissions,
  }),
  grant: defineRoute({
    summary: "Set one group’s permission to upload files.",
    method: "PUT",
    path: "/api/v1/permissions/uploads",
    access: "admin",
    body: z.strictObject({ revision, groupId: idSchema, allowed: z.boolean() }),
    response: permissions,
  }),
};

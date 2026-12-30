import { z } from "zod";
import { idSchema } from "../ids.ts";
import { heldAsName } from "../names.ts";
import { parameterSchema, parameterValuesSchema } from "../query.ts";
import { runEventSchema } from "../result.ts";
import { defineRoute } from "../route.ts";
import { textUse } from "../storable.ts";
import { idParamsSchema, instantSchema } from "./common.ts";
import { cardInputSchema, dashboardSnapshotSchema, tabSchema } from "./dashboards.ts";
import { historyEntrySchema, historyTargetSchema } from "./history.ts";
import { questionSnapshotSchema, visualizationSchema } from "./questions.ts";
import { filterValuesSchema } from "./runs.ts";

/** The only message a visitor sees for a link that cannot be opened. */
export const CLOSED_LINK = "This link does not work. Ask whoever sent it for a new one.";
/** The minimum time between fresh answers, in seconds. */
export const PUBLIC_LIFETIMES = [60, 300, 900, 3600] as const;
const lifetime = z.literal(PUBLIC_LIFETIMES);
const revision = z.int().positive();
const origin = z
  .string()
  .max(255)
  .refine((text) => {
    try {
      const url = new URL(text);
      return (
        /^https?:$/.test(url.protocol) &&
        url.origin === text &&
        /^[a-zA-Z0-9.:[\]-]+$/.test(url.hostname)
      );
    } catch {
      return false;
    }
  }, "Enter a site like https://example.org, without a path or a wildcard.");

/** The installation's public page policy. Frame sites go directly into a response header. */
export const publicSettingsSchema = z.strictObject({
  version: z.literal(1),
  revision: z.int().nonnegative(),
  enabled: z.boolean(),
  origins: z.array(origin).max(20),
});
/** A revision protects changes to either part of the policy. */
export type PublicSettings = z.infer<typeof publicSettingsSchema>;

/** Server only. The graph includes questions used as sources, even when no card shows them. */
const originalPublication = z.strictObject({
  version: z.literal(1),
  target: historyTargetSchema,
  revision,
  dashboard: dashboardSnapshotSchema.options[1].nullable(),
  /** Hash of the choices the publisher approves, independent of names in metadata and run results. */
  contentHash: z.string().length(64),
  /** For a question shown on its own, derived from its language at publication. */
  questionParameters: z.array(parameterSchema),
  omitted: z.array(z.string()),
  questions: z.array(
    z.strictObject({
      id: idSchema,
      revision,
      snapshot: questionSnapshotSchema,
      /** Builder sentence or tag descriptions with authorized names. SQL is in the snapshot. */
      sentence: z.string().nullable(),
    }),
  ),
  tables: z.array(z.strictObject({ id: idSchema, datasourceId: idSchema })),
  nativeSources: z.array(idSchema),
});
/** An address without a confirmed output list cannot grant access to live columns. */
export const publicationSchema = z.discriminatedUnion("version", [
  originalPublication,
  originalPublication.extend({
    version: z.literal(2),
    remembered: z.record(idSchema, z.string()),
    outputs: z.record(idSchema, z.array(z.string())),
    inputs: z.record(idSchema, z.array(z.strictObject({ name: z.string(), visible: z.boolean() }))),
  }),
]);
/** A complete copy, checked on both sides of storage. */
export type Publication = z.infer<typeof publicationSchema>;

const [question, text, heading, link] = cardInputSchema.options;
/** The visitor's projection excludes queries, wiring targets, locations, people and permissions. */
export const publicPageSchema = z.strictObject({
  publicationId: idSchema,
  timeZone: z.string(),
  kind: historyTargetSchema.shape.kind,
  name: z.string(),
  tabs: z.array(tabSchema),
  parameters: z.array(parameterSchema),
  cards: z.array(
    z.discriminatedUnion("kind", [
      question.omit({ questionId: true, overrides: true, wiring: true }).extend({
        title: z.string(),
        visualization: visualizationSchema,
        filters: z.array(z.string()),
        /**
         * The values its answer cannot do without, each by the filters that
         * give it and whether it has one while they are left alone. Nothing
         * is said of what the filters reach, nor of a value none of them gives.
         */
        needs: z
          .array(z.strictObject({ filters: z.array(z.string()).min(1), hasDefault: z.boolean() }))
          .optional(),
      }),
      text,
      heading,
      link,
    ]),
  ),
});
/** Everything needed to draw the page before its answers arrive. */
export type PublicPage = z.infer<typeof publicPageSchema>;

/** A fixed-width mark for the unique positive integer assigned to an address. */
export function linkReference(number: number) {
  return `L${number.toString(36).toUpperCase().padStart(7, "0")}`;
}
const reference = z.string().regex(/^L[0-9A-Z]{7}$/);
const linkOptions = z.strictObject({
  label: heldAsName(
    z
      .string()
      .max(255)
      .refine((label) => !!label.trim(), "A label is needed."),
    "A label",
  ),
  ends: z.iso.date().nullable(),
  lifetime,
});
/** A link as a list gives it: never its address, nor what that is made from. */
export const publicLinkSchema = linkOptions.extend({
  reference,
  id: idSchema,
  revision,
  target: historyTargetSchema,
  name: z.string(),
  maker: z.string(),
  makerId: idSchema,
  publishedAt: instantSchema,
  lastUsed: z.iso.date().nullable(),
  state: z.enum(["works", "stopped", "ended", "deactivated", "demoted", "trash", "unavailable"]),
  changed: z.boolean(),
  needsReview: z.boolean().optional(),
  hasSql: z.boolean().optional(),
  /** Set where the link works and Novi keeps its address, which `address` then gives. */
  hasAddress: z.literal(true).optional(),
});
/** A link as its managers see it. */
export type PublicLink = z.infer<typeof publicLinkSchema>;
/** Values an administrator must choose before SQL can be reviewed, by question. */
export const publicReviewInputsSchema = z.array(
  z.strictObject({
    id: idSchema,
    name: z.string(),
    parameters: z.array(parameterSchema),
  }),
);
/** Values the SQL is read with to review it: bound at its data source, and kept nowhere. */
const reviewValues = textUse("unsaved", z.record(idSchema, parameterValuesSchema)).optional();
const confirmation = z.strictObject({
  reviewValues,
  target: historyTargetSchema,
  revision,
  seal: z.string().length(64),
});
/**
 * Words that name a card of a dashboard under review: its title, and after it what a filter lands
 * on. `place` is where the card stands on the dashboard, counted from 1, and comes only where the
 * words alone could be another card's. It stays apart from the words wherever it is shown, so no
 * title can be written to pass for it.
 */
const reviewedCard = z.strictObject({ text: z.string(), place: z.int().positive().optional() });
/**
 * What changed, in words, with the output columns the words are about. Every name of a review is
 * an entry of its own, here as in `contents` and `tables`, and is shown as one: a name can hold
 * any mark that could be put between two.
 */
const reviewedChange = z.union([
  z.string(),
  z.strictObject({ text: z.string(), names: z.array(z.string()) }),
]);
const preview = confirmation.extend({
  name: z.string(),
  cards: z.int().nonnegative(),
  contents: z.strictObject({
    controls: z.array(
      z.strictObject({
        parameter: parameterSchema,
        cards: z.array(
          reviewedCard.extend({
            /**
             * Set where a visitor who clears the filter leaves the card without an answer: its
             * SQL cannot do without the value. Elsewhere clearing takes the condition away.
             */
            needsValue: z.literal(true).optional(),
          }),
        ),
        /** What its choices come from, with the card where only that tells two apart. */
        fields: z.array(reviewedCard),
      }),
    ),
    cards: z.array(reviewedCard.extend({ questionId: idSchema.optional() })),
    questions: z.array(
      z.strictObject({
        id: idSchema,
        name: z.string(),
        text: z.string(),
        native: z.boolean(),
        outputs: z.array(z.string()),
      }),
    ),
  }),
  tables: z.array(z.string()),
  /** The cards left out, each with why in words, and what to do where that is known. */
  omitted: z.array(reviewedCard.extend({ why: z.string() })),
  /** What changed since the link was published; nothing for one that is not yet. */
  changes: z.array(reviewedChange),
  /** What to look at before anyone can open it, by the cards it is about. */
  care: z.strictObject({
    /** Whether the dashboard itself is where not everyone who uses Novi can open it. */
    closed: z.boolean(),
    /** Questions, or data they read, that not everyone who uses Novi can see all of. */
    restricted: z.array(reviewedCard),
    /** Single rows of a table, or a question built on one, as opposed to a summary. */
    rows: z.array(reviewedCard),
    /** SQL, in the question or in one it is built on, which may read any table there. */
    sql: z.array(reviewedCard),
    /** Questions that will not answer as they are, and the columns that is about. */
    broken: z.array(reviewedChange),
  }),
  link: publicLinkSchema
    .pick({
      id: true,
      revision: true,
      label: true,
      reference: true,
      maker: true,
      publishedAt: true,
      ends: true,
      lifetime: true,
    })
    .nullable(),
  queries: z.array(
    historyEntrySchema.shape.query.unwrap().extend({
      id: idSchema,
      name: z.string(),
      before: z.string().nullable(),
    }),
  ),
});
/** The target revision identifies the reading. The seal protects what the publisher approved. */
export type PublicPreview = z.infer<typeof preview>;
const path = "/api/v1/public-links";
const changed = z.strictObject({ ok: z.literal(true) });
const existing = z.strictObject({ linkRevision: revision });

/** Signed-in management. The switch itself is accessible even when sharing is off. */
export const publicLinkRoutes = {
  settings: defineRoute({
    summary: "Read the installation’s public sharing and frame settings.",
    method: "GET",
    path: `${path}/settings`,
    access: "admin",
    response: publicSettingsSchema,
  }),
  configure: defineRoute({
    summary: "Change public sharing and the sites allowed to frame public pages.",
    method: "PUT",
    path: `${path}/settings`,
    access: "admin",
    body: publicSettingsSchema,
    response: publicSettingsSchema,
  }),
  allowed: defineRoute({
    summary: "Whether this person may make a public link.",
    method: "GET",
    path: `${path}/allowed`,
    response: z.strictObject({ allowed: z.boolean() }),
  }),
  list: defineRoute({
    summary:
      "List public links, optionally for one question or dashboard. Addresses are never listed.",
    method: "GET",
    path,
    access: "admin",
    query: z.union([historyTargetSchema, z.strictObject({})]),
    response: z.strictObject({ links: z.array(publicLinkSchema) }),
  }),
  preview: defineRoute({
    summary: "Review a copy, including omitted cards and changes since publication.",
    method: "POST",
    path: `${path}/preview`,
    access: "admin",
    body: historyTargetSchema.extend({ linkId: idSchema.optional(), reviewValues }),
    response: preview,
  }),
  make: defineRoute({
    summary: "Publish the reviewed version at a new address.",
    method: "POST",
    path,
    access: "admin",
    body: confirmation.extend(linkOptions.shape),
    response: z.strictObject({ id: idSchema, reference }),
  }),
  /** The one answer that holds a stored secret: what a visitor's `X-Novi-Link` carries. */
  address: defineRoute({
    summary: "Give the secret address of one link that works, to copy it, and record who asked.",
    method: "POST",
    path: `${path}/:id/address`,
    access: "admin",
    params: idParamsSchema,
    response: z.strictObject({ token: z.string() }),
  }),
  publish: defineRoute({
    summary: "Replace the published copy at this address with the reviewed version.",
    method: "POST",
    path: `${path}/:id/publish`,
    access: "admin",
    params: idParamsSchema,
    body: confirmation.extend(existing.shape),
    response: changed,
  }),
  takeOver: defineRoute({
    summary: "Publish the reviewed version as this administrator at the same address.",
    method: "POST",
    path: `${path}/:id/take-over`,
    access: "admin",
    params: idParamsSchema,
    body: confirmation.extend(existing.shape),
    response: changed,
  }),
  stop: defineRoute({
    summary: "Permanently revoke one address.",
    method: "POST",
    path: `${path}/:id/stop`,
    access: "admin",
    params: idParamsSchema,
    body: existing,
    response: changed,
  }),
};

const visit = z.strictObject({ publicationId: idSchema, parameters: parameterValuesSchema });
/** A publication id prevents an open page from mixing its layout with a later publication's answers. */
export const visitorRoutes = {
  page: defineRoute({
    summary: "Read the published layout with X-Novi-Link and no session.",
    method: "GET",
    path: "/api/v1/public/page",
    access: "public",
    response: publicPageSchema,
  }),
  run: defineRoute({
    summary: "Run one published card with the supplied filter values and X-Novi-Link.",
    method: "POST",
    path: "/api/v1/public/run",
    access: "public",
    stream: "ndjson",
    body: textUse("unsaved", visit.extend({ cardId: idSchema })),
    response: runEventSchema,
  }),
  values: defineRoute({
    summary: "List choices for one published filter with X-Novi-Link.",
    method: "POST",
    path: "/api/v1/public/values",
    access: "public",
    body: textUse(
      "unsaved",
      visit.extend({
        limit: z.int().min(1).max(1000).optional(),
        filterId: z.string().min(1).max(64),
        search: textUse("source", z.string().max(256)).optional(),
      }),
    ),
    response: filterValuesSchema,
  }),
};

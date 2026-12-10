import { z } from "zod";
import { agentScopeSchema, agentSettingsSchema } from "../agents.ts";
import { idSchema } from "../ids.ts";
import { parameterSchema, structuredQuerySchema } from "../query.ts";
import { defineRoute } from "../route.ts";
import {
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  partQueryShape,
  partShape,
  personSummarySchema,
} from "./common.ts";
import { cardSchema, ownedQuestionSchema, tabSchema } from "./dashboards.ts";
import { visualizationSchema } from "./questions.ts";

/**
 * Agents as people and administrators manage them: personal access tokens,
 * the administrator's settings, and the drafts agents leave for people to
 * open. The tools themselves are served at `/mcp` (`agent-tools.ts` has
 * their contracts), never under `/api/`.
 */

/** Something a token is limited to, named as the person may still see it (null when not). */
const limitSchema = z.strictObject({ id: idSchema, name: z.string().nullable() });

/** A personal access token as its owner and administrators see it. Its text is never sent again. */
export const accessTokenSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  scopes: z.array(agentScopeSchema),
  /** The data sources it may read; null for every one the person may. */
  dataSources: z.array(limitSchema).nullable(),
  /** The collections it may read and write; null for every one the person may. */
  collections: z.array(limitSchema).nullable(),
  createdAt: instantSchema,
  expiresAt: instantSchema,
  lastUsedAt: instantSchema.nullable(),
  /** The client it was last used from, as that client names itself. */
  lastClient: z.string().nullable(),
  revokedAt: instantSchema.nullable(),
  /** Whose it is; sent to administrators. */
  owner: personSummarySchema.optional(),
});
export type AccessToken = z.infer<typeof accessTokenSchema>;

/** The most tokens one person may hold that are neither revoked nor expired. */
export const MAX_TOKENS_PER_PERSON = 50;

/** What a person's token page needs to know of the administrator's choices. */
export const tokenPolicySchema = z.strictObject({
  enabled: z.boolean(),
  results: z.enum(["metadata", "rows"]),
  tokenDefaultDays: z.number().int(),
  tokenMaxDays: z.number().int(),
});
export type TokenPolicy = z.infer<typeof tokenPolicySchema>;

export const tokenRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/me/tokens",
    response: z.strictObject({ policy: tokenPolicySchema, tokens: z.array(accessTokenSchema) }),
    summary: "The person's personal access tokens, newest first, and what they may choose.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/me/tokens",
    body: z.strictObject({
      name: entityNameSchema,
      /** `content:read` is always added, and each scope needs those it builds on. */
      scopes: z.array(agentScopeSchema).max(10),
      dataSourceIds: z.array(idSchema).min(1).max(100).nullable().optional(),
      collectionIds: z.array(idSchema).min(1).max(100).nullable().optional(),
      /** Days until it expires; the administrator's usual lifetime when left out. */
      expiresInDays: z.number().int().min(1).max(365).optional(),
    }),
    response: z.strictObject({
      token: accessTokenSchema,
      /** The token's text, shown once: only its hash is kept. */
      secret: z.string(),
    }),
    summary:
      "Makes a personal access token. Refused while agents are turned off. Its text is in this answer and nowhere else.",
  }),
  revoke: defineRoute({
    method: "POST",
    path: "/api/v1/me/tokens/:id/revoke",
    params: idParamsSchema,
    response: accessTokenSchema,
    summary: "Revokes one of the person's tokens: its next request is refused.",
  }),
};

/** The administrator's settings for agents, with the revision a change names. */
export const agentSettingsReadSchema = z.strictObject({
  settings: agentSettingsSchema,
  revision: z.number().int().min(0),
});
export type AgentSettingsRead = z.infer<typeof agentSettingsReadSchema>;

export const agentAdminRoutes = {
  settings: defineRoute({
    method: "GET",
    path: "/api/v1/agents/settings",
    access: "admin",
    response: agentSettingsReadSchema,
    summary:
      "Whether agents may connect, what their results may hold, budgets, and token lifetimes.",
  }),
  updateSettings: defineRoute({
    method: "PUT",
    path: "/api/v1/agents/settings",
    access: "admin",
    body: z.strictObject({ revision: z.number().int().min(0), settings: agentSettingsSchema }),
    response: agentSettingsReadSchema,
    summary:
      "Replaces the settings. Refused with `conflict` when someone changed them since `revision`.",
  }),
  tokens: defineRoute({
    method: "GET",
    path: "/api/v1/agents/tokens",
    access: "admin",
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ tokens: z.array(accessTokenSchema), ...partShape }),
    summary:
      "Everyone's tokens that are neither revoked nor expired, newest first, a part at a time.",
  }),
  revoke: defineRoute({
    method: "POST",
    path: "/api/v1/agents/tokens/:id/revoke",
    access: "admin",
    params: idParamsSchema,
    response: accessTokenSchema,
    summary: "Revokes anyone's token.",
  }),
};

/** What a draft proposes to replace. */
const replacesSchema = z.strictObject({ id: idSchema, revision: z.number().int().min(1) });

/**
 * A draft an agent saved, as its owner's page opens it: a question, or a
 * dashboard with the questions that belong to it. It is the person's alone
 * and is shown nowhere but the page its link opens.
 */
export const draftSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("question"),
    id: idSchema,
    name: z.string(),
    description: z.string().nullable(),
    query: structuredQuerySchema,
    visualization: visualizationSchema,
    replaces: replacesSchema.nullable(),
    collectionId: idSchema.nullable(),
    expiresAt: instantSchema,
  }),
  z.strictObject({
    kind: z.literal("dashboard"),
    id: idSchema,
    name: z.string(),
    description: z.string().nullable(),
    parameters: z.array(parameterSchema),
    tabs: z.array(tabSchema),
    /** Each question card with its question as the dashboard's page shows it to the person. */
    cards: z.array(cardSchema),
    questions: z.array(ownedQuestionSchema),
    replaces: replacesSchema.nullable(),
    collectionId: idSchema.nullable(),
    expiresAt: instantSchema,
  }),
]);
export type Draft = z.infer<typeof draftSchema>;

export const draftRoutes = {
  get: defineRoute({
    method: "GET",
    path: "/api/v1/drafts/:id",
    params: idParamsSchema,
    response: draftSchema,
    summary:
      "A draft an agent saved for the person, to open as unsaved changes. Anyone else's, or one past its expiry, does not exist.",
  }),
};

/** The address in the web app that opens a draft. */
export const draftPath = (id: string) => `/drafts/${id}`;

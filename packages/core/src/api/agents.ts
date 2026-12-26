import { z } from "zod";
import {
  type AgentSettings,
  agentScopeSchema,
  agentSettingsSchema,
  appKindSchema,
} from "../agents.ts";
import { idSchema } from "../ids.ts";
import { parameterSchema, querySchema } from "../query.ts";
import { defineRoute } from "../route.ts";
import {
  entityNameSchema,
  givenPasswordSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
  partQueryShape,
  partShape,
  personSummarySchema,
} from "./common.ts";
import { cardSchema, ownedQuestionSchema, tabSchema } from "./dashboards.ts";
import { visualizationSchema } from "./questions.ts";
import { settingChangeSchemaOf } from "./settings.ts";

/**
 * Agents as people and administrators manage them: personal access tokens,
 * the administrator's settings, and the drafts agents leave for people to
 * open. The tools themselves are served at `/mcp` (`agent-tools.ts` has
 * their contracts), never under `/api/`.
 */

/** Something a token is limited to, named as the person may still see it (null when not). */
const limitSchema = z.strictObject({ id: idSchema, name: z.string().nullable() });

/**
 * A token as its owner and administrators see it: a personal access token,
 * or the one an app holds that its person allowed. Its text is never sent
 * again (an app's is sent to the app alone).
 */
export const accessTokenSchema = z.strictObject({
  id: idSchema,
  /** What its person called it; an app's is the app's name, as the app gave it. */
  name: z.string(),
  /** The app that holds it; null for a personal access token. */
  app: z
    .strictObject({
      kind: appKindSchema,
      /** The address that identifies it (a `document` app's); null for the others. */
      address: z.string().nullable(),
      /** The host its person was sent back to when they allowed it. */
      sentTo: z.string(),
    })
    .nullable(),
  scopes: z.array(agentScopeSchema),
  /** The data sources it may read; null for every one the person may. */
  dataSources: z.array(limitSchema).nullable(),
  /** The collections it may read and write, those inside them too; null for all the person may. */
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

/**
 * How recent a sign-in must be for someone without a password they may use
 * to make a token: proof that whoever asks is the person, not someone
 * holding a session they took.
 */
export const RECENT_SIGN_IN_MS = 10 * 60_000;

/**
 * Why making a token was refused when the person must sign in again first:
 * `details.reason` of the `forbidden` refusal.
 */
export const SIGN_IN_AGAIN = "sign-in-again";

/** The most tokens one person may hold that are neither revoked nor expired. */
export const MAX_TOKENS_PER_PERSON = 50;

/** What a person's token page needs to know of the administrator's choices. */
export const tokenPolicySchema = z.strictObject({
  enabled: z.boolean(),
  results: z.enum(["metadata", "rows"]),
  tokenDefaultDays: z.number().int(),
  tokenMaxDays: z.number().int(),
  /** Whether an app can connect by its person signing in, given the endpoint's address alone. */
  signingIn: z.boolean(),
});
export type TokenPolicy = z.infer<typeof tokenPolicySchema>;

export const tokenRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/me/tokens",
    response: z.strictObject({ policy: tokenPolicySchema, tokens: z.array(accessTokenSchema) }),
    summary:
      "The person's tokens, newest first (personal access tokens, and the apps they allowed), and what they may choose.",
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
      /**
       * The person's password, again: needed from someone who may sign in
       * with one. Anyone else must have signed in within the last ten
       * minutes (`RECENT_SIGN_IN_MS`).
       */
      password: givenPasswordSchema.optional(),
    }),
    response: z.strictObject({
      token: accessTokenSchema,
      /** The token's text, shown once: only its hash is kept. */
      secret: z.string(),
    }),
    summary:
      "Makes a personal access token, after the person shows it is them (their password, or a sign-in in the last ten minutes). Refused while agents are turned off. Its text is in this answer and nowhere else.",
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
/**
 * Whether each of the agents' settings holds a secret, as
 * `INSTANCE_SETTING_SECRETS` declares the instance's: the audit trail
 * records a secret one as changed and never its value. Every setting is
 * named here, so one added is declared one or the other.
 */
export const AGENT_SETTING_SECRETS: { readonly [K in keyof AgentSettings]: boolean } = {
  enabled: false,
  results: false,
  rowsPerCall: false,
  tokenBudget: false,
  personBudget: false,
  requestsPerMinute: false,
  apps: false,
  tokenDefaultDays: false,
  tokenMaxDays: false,
};

/** One of the agents' settings an update changed (the `changed` of an `agents.settings` event). */
export const agentSettingChangeSchema = settingChangeSchemaOf(
  Object.keys(AGENT_SETTING_SECRETS) as [keyof AgentSettings, ...(keyof AgentSettings)[]],
);
export type AgentSettingChange = z.infer<typeof agentSettingChangeSchema>;

export const agentSettingsReadSchema = z.strictObject({
  settings: agentSettingsSchema,
  revision: z.number().int().min(0),
  /**
   * Whether apps can connect by signing in at the address people open Novi
   * at: it is `https`, or this computer's own (`NOVI_SITE_URL`).
   */
  signingIn: z.boolean(),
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
 * dashboard with the questions that belong to it. It is the person's alone,
 * listed to them alone (`draftRoutes.list`), and opened by its link.
 */
export const draftSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("question"),
    id: idSchema,
    name: z.string(),
    description: z.string().nullable(),
    query: querySchema,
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

/**
 * A draft as its person's list shows it: what it is, what it would replace
 * (named as the person may still see it, null when not), and when it was
 * made and expires.
 */
export const draftSummarySchema = z.strictObject({
  id: idSchema,
  kind: z.enum(["question", "dashboard"]),
  name: z.string(),
  /** Null for a new question or dashboard. */
  replaces: z.strictObject({ id: idSchema, name: z.string().nullable() }).nullable(),
  createdAt: instantSchema,
  expiresAt: instantSchema,
});
export type DraftSummary = z.infer<typeof draftSummarySchema>;

export const draftRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/drafts",
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ drafts: z.array(draftSummarySchema), ...partShape }),
    summary:
      "The person's own drafts from agents that are neither saved nor expired, newest first, a part at a time. Nobody, an administrator included, lists another person's.",
  }),
  discard: defineRoute({
    method: "DELETE",
    path: "/api/v1/drafts/:id",
    params: idParamsSchema,
    response: okSchema,
    summary:
      "Discards one of the person's drafts. Anyone else's, one past its expiry, and one already saved do not exist.",
  }),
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

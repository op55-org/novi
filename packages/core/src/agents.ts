import { z } from "zod";

/**
 * Agents: software that acts for one person through tools (an outside
 * client over the Model Context Protocol now, an assistant in the app
 * later). These are the parts the server, the web app, and the tools'
 * contracts share: the scopes a person grants an agent, the settings an
 * administrator chooses, and the form of a personal access token.
 */

/**
 * What a person lets an agent do, least first. Each scope gives nothing
 * the person does not hold themselves: a scope narrows, never widens.
 *
 * | Scope | Lets an agent |
 * | --- | --- |
 * | `content:read` | Find and read questions, dashboards, and collections; list data sources and tables; describe a table; check a query. Every token has it. |
 * | `data:read` | Run queries and see rows. |
 * | `data:sql` | Send queries written in SQL, where the person may write SQL. Off unless chosen. |
 * | `drafts:write` | Save drafts of questions and dashboards for the person to open. |
 * | `content:publish` | Save its own drafts as questions and dashboards. |
 */
export const AGENT_SCOPES = [
  "content:read",
  "data:read",
  "data:sql",
  "drafts:write",
  "content:publish",
] as const;
export const agentScopeSchema = z.enum(AGENT_SCOPES);
export type AgentScope = z.infer<typeof agentScopeSchema>;

/** The scopes each scope needs beside it: one without them could do nothing useful. */
export const SCOPE_NEEDS: Readonly<Record<AgentScope, readonly AgentScope[]>> = {
  "content:read": [],
  "data:read": ["content:read"],
  "data:sql": ["data:read"],
  "drafts:write": ["content:read"],
  "content:publish": ["drafts:write"],
};

/**
 * A set of scopes as a token holds it: `content:read` always, and every
 * scope a chosen one needs. Returns the scopes in their order, or the first
 * scope whose need is missing.
 */
export function completeScopes(
  chosen: readonly AgentScope[],
): { ok: true; scopes: AgentScope[] } | { ok: false; scope: AgentScope; needs: AgentScope } {
  const held = new Set<AgentScope>(["content:read", ...chosen]);
  for (const scope of held) {
    for (const need of SCOPE_NEEDS[scope]) {
      if (!held.has(need)) return { ok: false, scope, needs: need };
    }
  }
  return { ok: true, scopes: AGENT_SCOPES.filter((scope) => held.has(scope)) };
}

/**
 * What a personal access token's text starts with, so that a leaked one is
 * recognised (by people, and by secret scanners) as Novi's.
 */
export const PERSONAL_TOKEN_PREFIX = "novi_pat_";

/**
 * A personal access token's whole text: the prefix, 43 characters of
 * base62 (256 random bits), and a 6-character base62 checksum of them, so
 * a scanner can tell a token from a string that only looks like one.
 */
export const personalTokenPattern = /^novi_pat_[0-9A-Za-z]{43}[0-9A-Za-z]{6}$/;

/** The longest a personal token's text is, for bounding what is read before it is checked. */
export const PERSONAL_TOKEN_LENGTH = PERSONAL_TOKEN_PREFIX.length + 43 + 6;

/** How much an agent may use in a day: tool calls, statements, and what results hold. */
export const agentBudgetSchema = z.strictObject({
  /** Tool calls. */
  calls: z.number().int().min(1).max(1_000_000),
  /** Statements run at data sources. */
  statements: z.number().int().min(0).max(1_000_000),
  /** Rows returned in results. */
  rows: z.number().int().min(0).max(100_000_000),
  /** Bytes returned in results, as JSON. */
  bytes: z.number().int().min(0).max(100_000_000_000),
  /** Bytes the data sources read for its statements, where they say; null for no limit. */
  bytesRead: z.number().int().min(0).max(1e18).nullable(),
});
export type AgentBudget = z.infer<typeof agentBudgetSchema>;

/**
 * Requests to the endpoint a minute, whatever they ask, for each token and
 * for each person across their tokens: counted before any other work is
 * done, as the first line in front of the budgets.
 */
export const agentRequestLimitSchema = z.strictObject({
  /** For each token. */
  token: z.number().int().min(1).max(100_000),
  /** For each person, their tokens together. */
  person: z.number().int().min(1).max(1_000_000),
});
export type AgentRequestLimit = z.infer<typeof agentRequestLimitSchema>;

/**
 * What tool results for outside clients may hold. `metadata`: names,
 * types, keys, and the shape of things; no rows, sample values, value
 * lists, stored SQL, descriptions, or database error text. `rows`: rows as
 * well, within `rowsPerCall` and the budgets.
 */
export const AGENT_RESULT_KINDS = ["metadata", "rows"] as const;
export const agentResultKindSchema = z.enum(AGENT_RESULT_KINDS);
export type AgentResultKind = z.infer<typeof agentResultKindSchema>;

/** The administrator's choices about agents. */
export const agentSettingsSchema = z
  .strictObject({
    /** Whether agents may connect: the endpoint answers and people may make tokens. */
    enabled: z.boolean(),
    /** What results for outside clients may hold. */
    results: agentResultKindSchema,
    /** The most rows one result holds. */
    rowsPerCall: z.number().int().min(1).max(2_000),
    /** Each token's budget per day. */
    tokenBudget: agentBudgetSchema,
    /** Each person's budget per day, their tokens together. */
    personBudget: agentBudgetSchema,
    /** Requests to the endpoint a minute, for each token and each person. */
    requestsPerMinute: agentRequestLimitSchema,
    /** How long a new token lives when its maker does not say, in days. */
    tokenDefaultDays: z.number().int().min(1).max(365),
    /** The longest a token may live, in days. */
    tokenMaxDays: z.number().int().min(1).max(365),
  })
  .refine((settings) => settings.tokenDefaultDays <= settings.tokenMaxDays, {
    message: "A token's usual lifetime cannot be longer than the longest one.",
    path: ["tokenDefaultDays"],
  });
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

/** A new installation's choices: agents off, metadata only. */
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  enabled: false,
  results: "metadata",
  rowsPerCall: 100,
  tokenBudget: {
    calls: 1_000,
    statements: 200,
    rows: 20_000,
    bytes: 20_000_000,
    bytesRead: null,
  },
  personBudget: {
    calls: 5_000,
    statements: 1_000,
    rows: 100_000,
    bytes: 100_000_000,
    bytesRead: null,
  },
  // An agent waits on its model between calls: a few a second at its busiest.
  requestsPerMinute: { token: 300, person: 600 },
  tokenDefaultDays: 30,
  tokenMaxDays: 90,
};

/** The protocol revisions of the Model Context Protocol the endpoint speaks, newest first. */
export const MCP_PROTOCOL_REVISIONS = ["2026-07-28", "2025-11-25", "2025-06-18"] as const;

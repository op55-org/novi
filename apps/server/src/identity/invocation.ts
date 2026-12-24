import type { AgentScope } from "@novi/core";
import type { AGENT_CLIENT_KINDS } from "../db/schema.ts";

/**
 * An agent acting for a person: the identity it has under that person's
 * ceiling. It travels with the person's subject (`UserSubject.invocation`),
 * and the access checker narrows every decision it makes for the person by
 * it (`access/checker.ts`); nothing else tests a scope or a limit.
 *
 * Nothing about the person's access is held here: the subject it travels
 * with is read anew for every request, so a person deactivated, or whose
 * groups shrink, takes their agents with them at the next call.
 */
export interface Invocation {
  /** The token the agent came with. */
  tokenId: string;
  /** The client the token belongs to; `name` is what the client last called itself, if anything. */
  client: { id: string; kind: (typeof AGENT_CLIENT_KINDS)[number]; name: string | null };
  /** What the person allowed it, `content:read` always among them. */
  scopes: ReadonlySet<AgentScope>;
  /** The data sources it may read; null for every one the person may. */
  dataSourceIds: ReadonlySet<string> | null;
  /** The collections it may read and write, with everything in them; null for every one. */
  collectionIds: ReadonlySet<string> | null;
  /** The tool being called; null between calls (listing the tools). */
  tool: string | null;
}

/** The invocation for a call of one tool. */
export function callingTool(invocation: Invocation, tool: string): Invocation {
  return { ...invocation, tool };
}

/** What an audit event and a query execution record of an invocation. */
export function invocationRecord(invocation: Invocation | null | undefined): {
  agentTokenId: string | null;
  agentClient: string | null;
  agentTool: string | null;
} {
  if (!invocation) return { agentTokenId: null, agentClient: null, agentTool: null };
  return {
    agentTokenId: invocation.tokenId,
    agentClient: invocation.client.name ?? invocation.client.kind,
    agentTool: invocation.tool,
  };
}

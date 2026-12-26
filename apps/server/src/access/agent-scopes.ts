import { AGENT_SCOPES, type AgentResultKind, type AgentScope, type Query } from "@novi/core";
import { requiredMetadata } from "@novi/query";
import type { Invocation } from "../identity/invocation.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { type AccessChecker, accessFor } from "./checker.ts";
import { canChangeQuery, queryAccess } from "./query-access.ts";

/**
 * The scopes an app that asks to connect may be offered for a person, in
 * their order: those that could let it do anything, by what results may
 * hold here and what data the person reaches. Rows only where results may
 * hold them and the person may see some; SQL only where they may write it
 * on some data source. What an agent then does is decided at each call, as
 * for every token: this keeps the question to choices that mean something.
 */
export async function scopesToOffer(
  services: Services,
  subject: UserSubject,
  results: AgentResultKind,
): Promise<AgentScope[]> {
  const checker = accessFor(services, subject);
  const seen = await checker.dataReach("view");
  const rows = results === "rows" && (seen.kind === "every" || seen.reachable.length > 0);
  const written = rows ? await checker.dataReach("query") : null;
  const sql = written !== null && (written.kind === "every" || written.native.length > 0);
  return AGENT_SCOPES.filter((scope) =>
    scope === "data:read" ? rows : scope === "data:sql" ? sql : true,
  );
}

/**
 * Whether `data:sql` is all an agent lacks to compose one of the queries
 * `composed` answers, given the agent's checker: one is written by hand, or
 * is built on a question that is, and its person may write it, within what
 * the agent is kept to. The call itself is decided by the checker as ever;
 * this tells an app what to ask its person for.
 */
export async function lacksOnlySql(
  services: Services,
  subject: UserSubject & { invocation: Invocation },
  composed: (checker: AccessChecker) => readonly Query[] | Promise<readonly Query[]>,
): Promise<boolean> {
  const { invocation } = subject;
  if (invocation.scopes.has("data:sql")) return false;
  const queries = await composed(accessFor(services, subject));
  const scopes = new Set<AgentScope>([...invocation.scopes, "data:sql"]);
  const withSql = accessFor(services, { ...subject, invocation: { ...invocation, scopes } });
  for (const query of queries) {
    // One that reads tables alone holds nothing written by hand, and loads nothing here.
    if (query.type !== "native" && requiredMetadata(query).questions.length === 0) continue;
    const access = await queryAccess(services, withSql, query);
    if (access.readsNative && canChangeQuery(access)) return true;
  }
  return false;
}

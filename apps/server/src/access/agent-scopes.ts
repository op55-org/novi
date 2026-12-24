import { AGENT_SCOPES, type AgentResultKind, type AgentScope } from "@novi/core";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { accessFor } from "./checker.ts";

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

import { type AuditAction, type Json, newId } from "@novi/core";
import type { Executor } from "../db/database.ts";
import { auditEvents } from "../db/schema.ts";
import { type Invocation, invocationRecord } from "../identity/invocation.ts";
import type { RequestInfo, Services } from "../services.ts";

/**
 * Audit events: who did what to which entity, when, and from where. Every
 * change writes one, in the same transaction as the change, so the log
 * never claims what did not happen. Details never hold secrets, passwords,
 * tokens, or data from a data source.
 */
export interface AuditEntry {
  /**
   * What happened, as `<entity>.<verb>`: `question.update`,
   * `user.deactivate`. One of core's `AUDIT_ACTIONS`, each of which the
   * Activity page has a sentence for: a new kind is added there.
   */
  action: AuditAction;
  entityType: string;
  entityId: string | null;
  details?: Record<string, Json>;
}

/**
 * Who acted, as an audit event records it: any `Actor` will do. An agent's
 * invocation (its token, client, and tool) is recorded beside its person.
 */
export interface AuditActor {
  subject:
    | { type: "user"; userId: string; invocation?: Invocation | null | undefined }
    | { type: "system" };
  request: RequestInfo | null;
}

export async function audit(
  services: Pick<Services, "clock">,
  executor: Executor,
  actor: AuditActor,
  entry: AuditEntry,
): Promise<void> {
  await auditAll(services, executor, actor, [entry]);
}

/** Events written by one statement. */
const AUDIT_BATCH = 500;

/** Writes an event for each entry, in their order, for one change to many things. */
export async function auditAll(
  services: Pick<Services, "clock">,
  executor: Executor,
  actor: AuditActor,
  entries: readonly AuditEntry[],
): Promise<void> {
  const at = services.clock.now();
  const by = {
    at,
    actorType: actor.subject.type,
    actorId: actor.subject.type === "user" ? actor.subject.userId : null,
    ipAddress: actor.request?.ipAddress ?? null,
    requestId: actor.request?.requestId ?? null,
    ...invocationRecord(actor.subject.type === "user" ? actor.subject.invocation : null),
  };
  for (let from = 0; from < entries.length; from += AUDIT_BATCH) {
    await executor.insert(auditEvents).values(
      entries.slice(from, from + AUDIT_BATCH).map((entry) => ({
        id: newId(at.getTime()),
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        details: entry.details ?? {},
        ...by,
      })),
    );
  }
}

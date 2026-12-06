import type { ContentGrant, ContentLevel, DataGrant, DataLevel, DataScope } from "@novi/core";

/**
 * Grants being changed on a permissions screen: what was read, what the
 * screen holds now, what differs, and how to put those differences on top
 * of what someone else saved meanwhile. Nothing here decides access; the
 * combining rules are `@novi/core`'s, which the screens use to explain.
 */

/** A value as JSON with its objects' keys sorted, so equal values are equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}

/** Whether two grants say the same, whatever order their properties were written in. */
export function sameGrant(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** A set of grants by key: one grant per group and thing. */
export type GrantMap<G> = ReadonlyMap<string, G>;

/** One difference between the grants read and the grants held. */
export interface GrantChange<G> {
  key: string;
  /** The grant as read; absent when the change adds it. */
  before: G | undefined;
  /** The grant as held; absent when the change removes it. */
  after: G | undefined;
}

/** Grants by key, as a map. */
export function grantMap<G>(grants: readonly G[], key: (grant: G) => string): Map<string, G> {
  return new Map(grants.map((grant) => [key(grant), grant]));
}

/** What differs between two sets of grants, in the order of `after` and then removals. */
export function changesBetween<G>(before: GrantMap<G>, after: GrantMap<G>): GrantChange<G>[] {
  const changes: GrantChange<G>[] = [];
  for (const [key, grant] of after) {
    const old = before.get(key);
    if (!old || !sameGrant(old, grant)) changes.push({ key, before: old, after: grant });
  }
  for (const [key, grant] of before) {
    if (!after.has(key)) changes.push({ key, before: grant, after: undefined });
  }
  return changes;
}

/**
 * Someone else's grants with these changes on top: each changed grant is
 * set as it is held here, and each removed one removed, whatever the other
 * save did to it. Grants nobody here touched stay as they saved them.
 */
export function rebase<G>(theirs: GrantMap<G>, changes: readonly GrantChange<G>[]): Map<string, G> {
  const next = new Map(theirs);
  for (const change of changes) {
    if (change.after) next.set(change.key, change.after);
    else next.delete(change.key);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Data grants
// ---------------------------------------------------------------------------

/** Where in a source a grant is: the source, a schema, or a table, as one string. */
export function scopeKey(scope: DataScope): string {
  if (scope.kind === "source") return "source";
  if (scope.kind === "schema") return `schema:${scope.schema}`;
  return `table:${scope.tableId}`;
}

/** A data grant's key: its group and where in the source it is. */
export function dataKey(grant: Pick<DataGrant, "groupId" | "scope">): string {
  return `${grant.groupId}|${scopeKey(grant.scope)}`;
}

/** What a group may do on a whole source: a level, and for `query` whether it may write SQL. */
export type SourceChoice = DataLevel | "native";

/** The choice a source grant stands for. */
export function sourceChoiceOf(grant: DataGrant | undefined): SourceChoice {
  if (!grant) return "none";
  return grant.level === "query" && grant.native === true ? "native" : grant.level;
}

/**
 * Sets a group's grant on a whole source. `none` with nothing narrower
 * removes the grant (no grant gives nothing); otherwise it is kept, so
 * the narrower grants under it still read as exceptions to it.
 */
export function withSourceChoice(
  grants: GrantMap<DataGrant>,
  groupId: string,
  datasourceId: string,
  choice: SourceChoice,
): Map<string, DataGrant> {
  const next = new Map(grants);
  const key = dataKey({ groupId, scope: { kind: "source" } });
  if (choice === "none") {
    next.delete(key);
    return next;
  }
  const grant: DataGrant = {
    groupId,
    datasourceId,
    scope: { kind: "source" },
    level: choice === "native" ? "query" : choice,
  };
  if (choice === "native") grant.native = true;
  next.set(key, grant);
  return next;
}

/**
 * Sets a group's grant on a schema or table. A row policy stays with a
 * table grant that still lets the group see the table, and is dropped with
 * one that does not.
 */
export function withScopeLevel(
  grants: GrantMap<DataGrant>,
  groupId: string,
  datasourceId: string,
  scope: Exclude<DataScope, { kind: "source" }>,
  level: DataLevel,
): Map<string, DataGrant> {
  const next = new Map(grants);
  const key = dataKey({ groupId, scope });
  const current = next.get(key);
  const grant: DataGrant = { groupId, datasourceId, scope, level };
  if (current?.rowPolicy !== undefined && level !== "none") grant.rowPolicy = current.rowPolicy;
  next.set(key, grant);
  return next;
}

/** Removes a group's grant on a schema or table, so it follows the wider one again. */
export function withoutScope(
  grants: GrantMap<DataGrant>,
  groupId: string,
  scope: DataScope,
): Map<string, DataGrant> {
  const next = new Map(grants);
  next.delete(dataKey({ groupId, scope }));
  return next;
}

/** Sets or removes the row policy of a group's grant on a table. */
export function withRowPolicy(
  grants: GrantMap<DataGrant>,
  groupId: string,
  tableId: string,
  rowPolicy: DataGrant["rowPolicy"],
): Map<string, DataGrant> {
  const next = new Map(grants);
  const key = dataKey({ groupId, scope: { kind: "table", tableId } });
  const current = next.get(key);
  if (!current) return next;
  const grant: DataGrant = { ...current };
  if (rowPolicy === undefined) delete grant.rowPolicy;
  else grant.rowPolicy = rowPolicy;
  next.set(key, grant);
  return next;
}

/** A table as the permissions screens place it: its id and schema. */
export interface TablePlace {
  tableId: string;
  schema: string | null;
}

/**
 * The level a group's grants give a table or schema from wider grants only:
 * the schema's for a table, else the source's.
 */
export function inheritedLevel(
  grants: GrantMap<DataGrant>,
  groupId: string,
  scope: Exclude<DataScope, { kind: "source" }>,
  schemaOf: (tableId: string) => string | null,
): DataLevel {
  if (scope.kind === "table") {
    const schema = schemaOf(scope.tableId);
    if (schema !== null) {
      const schemaGrant = grants.get(dataKey({ groupId, scope: { kind: "schema", schema } }));
      if (schemaGrant) return schemaGrant.level;
    }
  }
  return grants.get(dataKey({ groupId, scope: { kind: "source" } }))?.level ?? "none";
}

// ---------------------------------------------------------------------------
// Content grants
// ---------------------------------------------------------------------------

/** A content grant's key: its group and collection. */
export function contentKey(grant: Pick<ContentGrant, "groupId" | "collectionId">): string {
  return `${grant.groupId}|${grant.collectionId}`;
}

/** Sets a group's grant on a collection; `null` removes it, so it follows its parent again. */
export function withContentLevel(
  grants: GrantMap<ContentGrant>,
  groupId: string,
  collectionId: string,
  level: ContentLevel | null,
): Map<string, ContentGrant> {
  const next = new Map(grants);
  const key = contentKey({ groupId, collectionId });
  if (level === null) next.delete(key);
  else next.set(key, { groupId, collectionId, level });
  return next;
}

/**
 * The level a group has on a collection from its ancestors' grants only:
 * the nearest ancestor's with a grant, else none. `ancestors` is nearest first.
 */
export function inheritedContentLevel(
  grants: GrantMap<ContentGrant>,
  groupId: string,
  ancestors: readonly string[],
): ContentLevel {
  for (const id of ancestors) {
    const grant = grants.get(contentKey({ groupId, collectionId: id }));
    if (grant) return grant.level;
  }
  return "none";
}

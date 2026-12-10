import { NoviError } from "@novi/core";
import { scanXml } from "../../xml.ts";
import type {
  SyncedColumn,
  SyncedRelation,
  SyncedRow,
  SyncedTable,
  SyncedType,
  SyncedValue,
} from "../../types.ts";

/**
 * The tables Novi copies from Azure DevOps Analytics, and how each column
 * is read from the feed's entities.
 *
 * Analytics says in its metadata (`$metadata`, CSDL) which properties each
 * entity has: the fields of the organization's processes, custom fields
 * among them, and what this version of the feed adds. Work items and their
 * revisions take every field the metadata lists, common ones under the
 * names people know them by and the rest under their display names; other
 * tables take the properties Novi names below that the metadata has.
 *
 * Times are instants with the offset of the organization's time zone, as
 * Analytics gives them; dates (an iteration's start and end, a board's day)
 * are the day in the organization's time zone.
 */

/** A property of an entity in the feed's metadata. */
export interface EntityProperty {
  name: string;
  /** The type as the metadata writes it (`Edm.String`, an enumeration's name). */
  type: string;
  displayName: string | null;
  /** The work item field's reference name (`System.Title`, `Custom.Risk`), for fields. */
  referenceName: string | null;
  description: string | null;
}

/** An entity type of the feed: its properties, and the names of its navigation properties. */
export interface EntityType {
  properties: ReadonlyMap<string, EntityProperty>;
  navigation: ReadonlySet<string>;
}

/** The feed's entity types, by name. */
export type EntityTypes = ReadonlyMap<string, EntityType>;

/** The most characters Analytics' metadata document may have: see `METADATA_BYTES` in `odata.ts`. */
const METADATA_LENGTH = 32 * 1024 * 1024;

/**
 * Reads the entity types and their properties from the feed's metadata,
 * with the linear scanner (`xml.ts`): no regular expression reads the
 * document, and its time is bounded by its length.
 */
export function parseMetadata(xml: string): EntityTypes {
  const types = new Map<string, EntityType>();
  let current: {
    name: string;
    properties: Map<string, EntityProperty>;
    navigation: Set<string>;
  } | null = null;
  let property: EntityProperty | null = null;
  scanXml(xml, "Azure DevOps Analytics' description of its data", {
    maxLength: METADATA_LENGTH,
    maxDepth: 32,
    onStart(start) {
      const attribute = (name: string) => start.attributes.get(name) ?? null;
      switch (start.name) {
        case "EntityType": {
          const name = attribute("Name");
          current = name === null ? null : { name, properties: new Map(), navigation: new Set() };
          break;
        }
        case "Property": {
          const name = attribute("Name");
          const type = attribute("Type");
          property =
            current === null || name === null || type === null
              ? null
              : { name, type, displayName: null, referenceName: null, description: null };
          if (property !== null) current?.properties.set(property.name, property);
          break;
        }
        case "NavigationProperty": {
          const name = attribute("Name");
          if (name !== null) current?.navigation.add(name);
          break;
        }
        case "Annotation": {
          if (property === null) break;
          const value = attribute("String");
          switch (attribute("Term")) {
            case "Display.DisplayName":
              property.displayName = value;
              break;
            case "Ref.ReferenceName":
              property.referenceName = value;
              break;
            case "Display.Description":
              property.description = value;
              break;
          }
          break;
        }
      }
    },
    onEnd(name) {
      if (name === "Property") property = null;
      if (name === "EntityType" && current !== null) {
        types.set(current.name, { properties: current.properties, navigation: current.navigation });
        current = null;
      }
    },
  });
  if (!types.has("WorkItem")) {
    throw new NoviError(
      "datasource-unavailable",
      "Azure DevOps Analytics did not describe its work items. Check the address, and that the account may read Analytics.",
    );
  }
  return types;
}

/** The copy's type for a property's type in the metadata. */
function typeOf(edm: string): SyncedType {
  switch (edm) {
    case "Edm.Int16":
    case "Edm.Int32":
    case "Edm.Int64":
    case "Edm.Byte":
    case "Edm.SByte":
      return "integer";
    case "Edm.Double":
    case "Edm.Single":
    case "Edm.Decimal":
      return "number";
    case "Edm.Boolean":
      return "boolean";
    case "Edm.DateTimeOffset":
      return "instant";
    case "Edm.Date":
      return "date";
    default:
      // Text, identifiers (Edm.Guid), and Analytics' enumerations, by their names.
      return edm.startsWith("Collection(") ? "json" : "text";
  }
}

/** A name for the copy from words people read: `Risk Opportunity` is `risk_opportunity`. */
export function columnName(words: string): string {
  const name = words
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 56);
  return name === "" ? "field" : /^[0-9]/.test(name) ? `f_${name}` : name;
}

/** How one column is read from an entity. */
export interface ColumnSource {
  column: SyncedColumn;
  /** The property it holds, or the path through a navigation (`Team/TeamSK`). */
  property: string;
  /** How the value is made from what the feed sent. */
  read?: ((value: unknown) => SyncedValue) | undefined;
}

/** A table, and how its rows are made from the entities of the feed. */
export interface TableSource {
  table: SyncedTable;
  columns: ColumnSource[];
}

/** A day (`YYYY-MM-DD`) from an instant as Analytics writes it, in the organization's time zone. */
export const dayOf = (value: unknown): SyncedValue =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;

/** A day (`YYYY-MM-DD`) from a date key (`20261210`). */
export const dayOfKey = (value: unknown): SyncedValue => {
  const text = String(value ?? "");
  return /^\d{8}$/.test(text)
    ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`
    : null;
};

/** The value at a property path of an entity (`Team/TeamSK`). */
export function valueAt(entity: Record<string, unknown>, path: string): unknown {
  let current: unknown = entity;
  for (const part of path.split("/")) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string, unknown>)[part];
  }
  return current ?? null;
}

/** A row of a table from an entity of the feed. */
export function rowOf(source: TableSource, entity: Record<string, unknown>): SyncedRow {
  const row: Record<string, SyncedValue> = {};
  for (const each of source.columns) {
    // A lookup is the store's to fill.
    if (each.column.lookup) continue;
    const value = valueAt(entity, each.property);
    row[each.column.name] = each.read ? each.read(value) : (value as SyncedValue);
  }
  return row;
}

/** The properties a table's columns read, for `$select` (navigation paths and lookups left out). */
export function selected(source: TableSource, more: readonly string[] = []): string[] {
  return [
    ...new Set([
      ...source.columns
        .filter((each) => !each.column.lookup && !each.property.includes("/"))
        .map((each) => each.property),
      ...more,
    ]),
  ];
}

/**
 * The fields of work items and revisions people know by name, as Analytics
 * calls them and as the copy does. Each is taken where the metadata has it.
 */
const WORK_ITEM_FIELDS: readonly (readonly [string, string])[] = [
  ["Title", "title"],
  ["WorkItemType", "work_item_type"],
  ["State", "state"],
  ["StateCategory", "state_category"],
  ["Reason", "reason"],
  ["Priority", "priority"],
  ["Severity", "severity"],
  ["ValueArea", "value_area"],
  ["Activity", "activity"],
  ["Risk", "risk"],
  ["Blocked", "blocked"],
  ["StoryPoints", "story_points"],
  ["Effort", "effort"],
  ["Size", "size"],
  ["OriginalEstimate", "original_estimate"],
  ["RemainingWork", "remaining_work"],
  ["CompletedWork", "completed_work"],
  ["BusinessValue", "business_value"],
  ["TimeCriticality", "time_criticality"],
  ["StackRank", "stack_rank"],
  ["BacklogPriority", "backlog_priority"],
  ["TagNames", "tags"],
  ["CreatedDate", "created_date"],
  ["ChangedDate", "changed_date"],
  ["ActivatedDate", "activated_date"],
  ["ResolvedDate", "resolved_date"],
  ["ClosedDate", "closed_date"],
  ["StateChangeDate", "state_change_date"],
  ["InProgressDate", "in_progress_date"],
  ["CompletedDate", "completed_date"],
  ["StartDate", "start_date"],
  ["TargetDate", "target_date"],
  ["DueDate", "due_date"],
  ["FinishDate", "finish_date"],
  ["CycleTimeDays", "cycle_time_days"],
  ["LeadTimeDays", "lead_time_days"],
  ["Revision", "revision"],
  ["CommentCount", "comment_count"],
];

/** Keys of other tables on work items and revisions, with the name each one's lookup gets. */
const WORK_ITEM_KEYS: readonly {
  property: string;
  column: string;
  table: string;
  references: string;
  lookup?: { column: string; from: string } | undefined;
}[] = [
  {
    property: "ProjectSK",
    column: "project_key",
    table: "projects",
    references: "project_key",
    lookup: { column: "project", from: "name" },
  },
  {
    property: "AreaSK",
    column: "area_key",
    table: "areas",
    references: "area_key",
    lookup: { column: "area_path", from: "path" },
  },
  {
    property: "IterationSK",
    column: "iteration_key",
    table: "iterations",
    references: "iteration_key",
    lookup: { column: "iteration_path", from: "path" },
  },
  {
    property: "AssignedToUserSK",
    column: "assigned_to_key",
    table: "users",
    references: "user_key",
    lookup: { column: "assigned_to", from: "name" },
  },
  {
    property: "CreatedByUserSK",
    column: "created_by_key",
    table: "users",
    references: "user_key",
    lookup: { column: "created_by", from: "name" },
  },
  {
    property: "ChangedByUserSK",
    column: "changed_by_key",
    table: "users",
    references: "user_key",
    lookup: { column: "changed_by", from: "name" },
  },
  {
    property: "ClosedByUserSK",
    column: "closed_by_key",
    table: "users",
    references: "user_key",
    lookup: { column: "closed_by", from: "name" },
  },
  {
    property: "ActivatedByUserSK",
    column: "activated_by_key",
    table: "users",
    references: "user_key",
  },
  {
    property: "ResolvedByUserSK",
    column: "resolved_by_key",
    table: "users",
    references: "user_key",
  },
];

/** What a lookup column's type is: the related table's column's. */
const LOOKUP_TYPES: Record<string, SyncedType> = { name: "text", path: "text" };

/**
 * The columns of work items or revisions from an entity type's
 * properties: the identifier, the fields people know, the keys of other
 * tables with the names looked up through them, and every other field of
 * the organization's processes (custom ones too) under its display name.
 */
function workItemColumns(
  properties: ReadonlyMap<string, EntityProperty>,
  first: readonly ColumnSource[],
): { columns: ColumnSource[]; relations: SyncedRelation[] } {
  const columns: ColumnSource[] = [...first];
  const relations: SyncedRelation[] = [];
  const taken = new Set(columns.map((each) => each.column.name));
  const used = new Set(columns.map((each) => each.property));
  const add = (property: EntityProperty, name: string) => {
    columns.push({
      column: {
        name,
        type: typeOf(property.type),
        description: property.description ?? property.referenceName,
      },
      property: property.name,
    });
    taken.add(name);
    used.add(property.name);
  };
  for (const [property, name] of WORK_ITEM_FIELDS) {
    const found = properties.get(property);
    if (found && !taken.has(name)) add(found, name);
  }
  for (const key of WORK_ITEM_KEYS) {
    const found = properties.get(key.property);
    if (!found) continue;
    columns.push({
      column: { name: key.column, type: typeOf(found.type) },
      property: key.property,
    });
    taken.add(key.column);
    used.add(key.property);
    relations.push({ column: key.column, table: key.table, references: key.references });
    if (key.lookup) {
      columns.push({
        column: {
          name: key.lookup.column,
          type: LOOKUP_TYPES[key.lookup.from] ?? "text",
          lookup: { via: key.column, column: key.lookup.from },
        },
        property: key.property,
      });
      taken.add(key.lookup.column);
    }
  }
  if (properties.has("ParentWorkItemId")) {
    columns.push({ column: { name: "parent_id", type: "integer" }, property: "ParentWorkItemId" });
    taken.add("parent_id");
    used.add("ParentWorkItemId");
    relations.push({ column: "parent_id", table: "work_items", references: "id" });
  }
  // Every other field: custom ones and those of the organization's processes, by their display
  // names. A field is known by its reference name; custom fields also by their prefix, should the
  // metadata not annotate them.
  const others = [...properties.values()]
    .filter(
      (property) =>
        (property.referenceName !== null || property.name.startsWith("Custom_")) &&
        !used.has(property.name),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const property of others) {
    let name = columnName(property.displayName ?? property.name.replace(/^Custom_/, ""));
    if (taken.has(name)) name = `${name}_field`;
    for (let n = 2; taken.has(name); n++) name = `${name.replace(/_\d+$/, "")}_${n}`;
    add(property, name);
  }
  return { columns, relations };
}

/** A column read from a property as it is. */
const plain = (
  name: string,
  type: SyncedType,
  property: string,
  description?: string,
): ColumnSource => ({
  column: { name, type, ...(description ? { description } : {}) },
  property,
});

/** The entity type a table Novi copies reads; refused plainly when the feed has none. */
function need(types: EntityTypes, name: string): EntityType {
  const type = types.get(name);
  if (!type) {
    throw new NoviError(
      "datasource-unavailable",
      `Azure DevOps Analytics has no ${name} entities here. Novi needs Azure DevOps Services, or Azure DevOps Server 2020 or later.`,
    );
  }
  return type;
}

/**
 * Only the columns the entity type has: a property it lists, or a path
 * through a navigation property it lists (`Team/TeamSK`).
 */
function present(type: EntityType, columns: readonly ColumnSource[]): ColumnSource[] {
  return columns.filter((each) => {
    const [first = "", ...rest] = each.property.split("/");
    return rest.length === 0 ? type.properties.has(first) : type.navigation.has(first);
  });
}

/** A table whose declared columns are those it reads. */
function table(declaration: Omit<SyncedTable, "columns">, columns: ColumnSource[]): TableSource {
  return { table: { ...declaration, columns: columns.map((each) => each.column) }, columns };
}

/** What a board snapshot must have for the cumulative flow to be copied. */
const BOARD_PROPERTIES = ["DateSK", "BoardId", "ColumnName", "LaneName", "IsDone", "WorkItemType"];

/**
 * Every table Novi copies, as the feed's metadata describes it now, in the
 * order a sync reads them: what work items refer to first.
 */
export function tableSources(types: EntityTypes): Map<string, TableSource> {
  const out = new Map<string, TableSource>();
  const put = (source: TableSource) => out.set(source.table.name, source);
  const toProject: SyncedRelation = {
    column: "project_key",
    table: "projects",
    references: "project_key",
  };

  put(
    table(
      { name: "projects", key: ["project_key"] },
      present(need(types, "Project"), [
        plain("project_key", "text", "ProjectSK"),
        plain("project_id", "text", "ProjectId"),
        plain("name", "text", "ProjectName"),
        plain("visibility", "text", "ProjectVisibility"),
      ]),
    ),
  );

  put(
    table(
      {
        name: "users",
        description: "People and services that work items name.",
        key: ["user_key"],
      },
      present(need(types, "User"), [
        plain("user_key", "text", "UserSK"),
        plain("user_id", "text", "UserId"),
        plain("name", "text", "UserName"),
        plain("email", "text", "UserEmail"),
        plain("user_type", "text", "UserType"),
      ]),
    ),
  );

  put(
    table(
      { name: "teams", key: ["team_key"], relations: [toProject] },
      present(need(types, "Team"), [
        plain("team_key", "text", "TeamSK"),
        plain("team_id", "text", "TeamId"),
        plain("name", "text", "TeamName"),
        plain("project_key", "text", "ProjectSK"),
      ]),
    ),
  );

  const area = need(types, "Area");
  put(
    table(
      { name: "areas", description: "Area paths.", key: ["area_key"], relations: [toProject] },
      present(area, [
        plain("area_key", "text", "AreaSK"),
        plain("area_id", "text", "AreaId"),
        plain("name", "text", "AreaName"),
        plain("path", "text", "AreaPath"),
        plain("depth", "integer", "Depth"),
        plain("project_key", "text", "ProjectSK"),
      ]),
    ),
  );

  if (area.navigation.has("Teams")) {
    put(
      table(
        {
          name: "team_areas",
          description: "Which teams own each area path.",
          key: ["team_key", "area_key"],
          relations: [
            { column: "team_key", table: "teams", references: "team_key" },
            { column: "area_key", table: "areas", references: "area_key" },
          ],
        },
        [plain("team_key", "text", "Teams/TeamSK"), plain("area_key", "text", "AreaSK")],
      ),
    );
  }

  put(
    table(
      {
        name: "iterations",
        description: "Iteration paths (sprints). Their days are in the organization's time zone.",
        key: ["iteration_key"],
        relations: [toProject],
      },
      present(need(types, "Iteration"), [
        plain("iteration_key", "text", "IterationSK"),
        plain("iteration_id", "text", "IterationId"),
        plain("name", "text", "IterationName"),
        plain("path", "text", "IterationPath"),
        { column: { name: "start_date", type: "date" }, property: "StartDate", read: dayOf },
        { column: { name: "end_date", type: "date" }, property: "EndDate", read: dayOf },
        plain("is_ended", "boolean", "IsEnded"),
        plain("depth", "integer", "Depth"),
        plain("project_key", "text", "ProjectSK"),
      ]),
    ),
  );

  put(
    table(
      { name: "tags", key: ["tag_key"], relations: [toProject] },
      present(need(types, "Tag"), [
        plain("tag_key", "text", "TagSK"),
        plain("tag_id", "text", "TagId"),
        plain("name", "text", "TagName"),
        plain("project_key", "text", "ProjectSK"),
      ]),
    ),
  );

  const items = workItemColumns(need(types, "WorkItem").properties, [
    plain("id", "integer", "WorkItemId", "The work item's ID."),
  ]);
  put(
    table(
      {
        name: "work_items",
        description: "Work items as they are now.",
        key: ["id"],
        relations: items.relations,
      },
      items.columns,
    ),
  );

  const revision = need(types, "WorkItemRevision");
  const revisions = workItemColumns(revision.properties, [
    plain("work_item_id", "integer", "WorkItemId"),
    plain("revision", "integer", "Revision"),
    plain("revised_date", "instant", "RevisedDate", "When the next revision replaced this one."),
    plain("is_current", "boolean", "IsCurrent"),
  ]);
  put(
    table(
      {
        name: "work_item_revisions",
        description: "Every revision of every work item: who changed what, and when.",
        key: ["work_item_id", "revision"],
        relations: [
          { column: "work_item_id", table: "work_items", references: "id", owner: true },
          ...revisions.relations.filter((relation) => relation.column !== "parent_id"),
        ],
      },
      present(
        revision,
        revisions.columns.filter((each) => each.column.name !== "parent_id"),
      ),
    ),
  );

  put(
    table(
      {
        name: "work_item_links",
        description: "Links between work items, as they are now.",
        key: ["link_key"],
        relations: [
          { column: "source_id", table: "work_items", references: "id", owner: true },
          // A link goes with either of its work items.
          { column: "target_id", table: "work_items", references: "id", owner: true },
          toProject,
        ],
      },
      present(need(types, "WorkItemLink"), [
        plain("link_key", "integer", "WorkItemLinkSK"),
        plain("source_id", "integer", "SourceWorkItemId"),
        plain("target_id", "integer", "TargetWorkItemId"),
        plain("link_type", "text", "LinkTypeName"),
        plain("link_type_reference", "text", "LinkTypeReferenceName"),
        plain("created_date", "instant", "CreatedDate"),
        plain("comment", "text", "Comment"),
        plain("project_key", "text", "ProjectSK"),
      ]),
    ),
  );

  const snapshot = types.get("WorkItemBoardSnapshot");
  if (snapshot && BOARD_PROPERTIES.every((property) => snapshot.properties.has(property))) {
    put(
      table(
        {
          name: "board_days",
          description:
            "How many work items were in each column of each board at the end of each day: a cumulative flow. Days are in the organization's time zone.",
          key: ["day", "board_id", "column", "lane", "done", "work_item_type"],
          relations: [{ column: "team_key", table: "teams", references: "team_key" }, toProject],
        },
        present(snapshot, [
          { column: { name: "day", type: "date" }, property: "DateSK", read: dayOfKey },
          plain("project_key", "text", "ProjectSK"),
          plain("team_key", "text", "Team/TeamSK"),
          plain("board_id", "text", "BoardId"),
          plain("board", "text", "BoardName"),
          plain("board_category", "text", "BoardCategoryReferenceName"),
          { column: { name: "column", type: "text" }, property: "ColumnName", read: blank },
          plain("column_order", "integer", "ColumnOrder"),
          { column: { name: "lane", type: "text" }, property: "LaneName", read: blank },
          {
            column: { name: "done", type: "boolean" },
            property: "IsDone",
            read: (value) => value === true,
          },
          {
            column: { name: "work_item_type", type: "text" },
            property: "WorkItemType",
            read: blank,
          },
        ]).concat([
          // The alias of the count Novi asks for: not a property of the entity.
          plain("work_items", "integer", "Count", "How many work items."),
        ]),
      ),
    );
  }

  return out;
}

/** Text a key column holds: the default lane has no name, and is the empty text. */
const blank = (value: unknown): SyncedValue => (typeof value === "string" ? value : "");

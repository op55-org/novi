import { type Json, NoviError } from "@novi/core";
import type {
  PullBatch,
  PullEnd,
  PullRequest,
  Replaces,
  SyncedKey,
  SyncedRow,
} from "../../types.ts";
import type { EntityTypes, TableSource } from "./model.ts";
import { rowOf, selected, valueAt } from "./model.ts";
import { literal, type ODataClient, PAGE_ROWS, pageRows } from "./odata.ts";

/**
 * How each table is read from Analytics.
 *
 * | Table | A pull |
 * | --- | --- |
 * | `projects`, `users` | The organization's feed, in full. |
 * | `teams`, `areas`, `team_areas`, `iterations`, `tags` | Each project's feed, in full. |
 * | `work_items` | Each project's items changed since the mark (by `AnalyticsUpdatedDate`), and the IDs of every item it still has: an item Analytics no longer has (deleted, or moved to a project not copied) is gone. |
 * | `work_item_revisions` | Each project's revisions changed since the mark. Revisions of an item that is gone go with it. |
 * | `work_item_links` | Each project's links created or deleted since the mark; a deleted link is gone. Links of an item that is gone go with it. |
 * | `board_days` | Each project's board snapshots, counted by day, board, column, lane, and work item type, from the day before the last day read; in months. |
 *
 * The three read by changes are read in full on their first pull, when
 * their columns change, and once a week, so whatever a change feed can
 * miss is put right within a week. Changes are asked for from five minutes
 * before the latest change already copied: Analytics takes in changes in a
 * few minutes and not always in order, and the overlap rereads what arrived
 * late. A pull goes project by project, page by page, and every batch says
 * the page to go on from.
 */

/** How long a table read by changes goes before it is read in full again. */
const FULL_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

/** How far before the latest change copied the next pull asks from. */
const OVERLAP_MS = 5 * 60 * 1000;

/** Days of board snapshots asked for at once. */
const BOARD_CHUNK_DAYS = 31;

/** One query of a pull: an entity set of the organization's feed (`project` null) or a project's. */
interface Step {
  project: string | null;
  set: string;
  query: Record<string, string>;
  /** What its entities give: rows of the table, or keys it still has (for a sweep). */
  gives: "rows" | "keys";
}

/** How a pull of one table goes. */
interface Plan {
  replaces: Replaces;
  steps: Step[];
  /** When an entity last changed (epoch milliseconds), for the mark. */
  changedAt?: ((entity: Record<string, unknown>) => number | null) | undefined;
  /** Whether an entity is a row that is gone (a deleted link), for a pull that replaces rows. */
  gone?: ((entity: Record<string, unknown>) => boolean) | undefined;
  /** The mark the pull ends with, from the latest change seen in each project. */
  mark(latest: Readonly<Record<string, number>>): Json | null;
}

/**
 * Where a pull goes on from: the step, the page Analytics linked to next
 * (null to start the step), the latest change seen so far in each project,
 * and what the pull's steps were made from, so a pull that goes on asks
 * the same queries though the projects or the day changed meanwhile.
 */
interface Position {
  step: number;
  /** The next page to read; null to begin the step. */
  link: string | null;
  /**
   * Part way through a page (more entities than one batch of rows): the
   * link that read it (null for a step's first page) and how many of its
   * entities were written. A pull that goes on reads that page again and
   * skips them.
   */
  page?: string | null | undefined;
  skip?: number | undefined;
  latest: Record<string, number>;
  projects: string[];
  from: string | null;
}

/** A mark of a table read by changes: the latest change in each project, and when it was last read in full. */
interface ChangesMark {
  since: Record<string, number>;
  fullAt: number;
}

/** What a connection gives the pulls. */
export interface PullScope {
  client: ODataClient;
  types: EntityTypes;
  /** The projects to read, by name, in the order read. */
  projects: string[];
  /** The projects the administrator chose, or null for every project the account can read. */
  chosen: string[] | null;
  /** How many days of board snapshots a first pull reads. */
  boardDays: number;
  now(): number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numbers = (value: unknown): Record<string, number> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, number] => typeof entry[1] === "number",
        ),
      )
    : {};

function changesMark(mark: Json | null): ChangesMark | null {
  if (!isRecord(mark) || typeof mark.fullAt !== "number") return null;
  return { since: numbers(mark.since), fullAt: mark.fullAt };
}

function position(resume: Json | null): Position | null {
  if (!isRecord(resume) || typeof resume.step !== "number" || !Array.isArray(resume.projects)) {
    return null;
  }
  return {
    step: resume.step,
    link: typeof resume.link === "string" ? resume.link : null,
    page: typeof resume.page === "string" ? resume.page : null,
    skip: typeof resume.skip === "number" && resume.skip > 0 ? Math.floor(resume.skip) : 0,
    latest: numbers(resume.latest),
    projects: resume.projects.filter((each): each is string => typeof each === "string"),
    from: typeof resume.from === "string" ? resume.from : null,
  };
}

/** An instant as an OData literal, in UTC. */
const instant = (ms: number) => new Date(ms).toISOString();

/** Epoch milliseconds of an instant Analytics sent, or null. */
const msOf = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

/** A day (`YYYY-MM-DD`) `days` after another. */
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const dateKey = (day: string) => day.replaceAll("-", "");

/** The project filter of an organization-wide query of the chosen projects. */
const projectFilter = (chosen: readonly string[]) =>
  chosen.map((name) => `ProjectName eq ${literal(name)}`).join(" or ");

/** The plan of a table read in full: one query of the organization's feed, or one per project. */
function whole(
  source: TableSource,
  set: string,
  projects: readonly (string | null)[],
  more: Record<string, string> = {},
): Plan {
  return {
    replaces: { kind: "table" },
    steps: projects.map((project) => ({
      project,
      set,
      query: { $select: selected(source).join(","), ...more },
      gives: "rows",
    })),
    mark: () => null,
  };
}

/**
 * The plan of a table read by changes (`work_items`, `work_item_revisions`,
 * `work_item_links`): in full when it must be, the changes since the mark
 * otherwise. `changed` says how to ask for what changed since an instant,
 * and when an entity changed.
 */
function byChanges(
  source: TableSource,
  set: string,
  scope: PullScope,
  request: PullRequest,
  projects: readonly string[],
  options: {
    changed: {
      filter(since: string): string;
      properties: string[];
      at(entity: Record<string, unknown>): number | null;
    };
    /** A filter for a full read: only what is there now. */
    current?: string | undefined;
    /** For a sweep: the properties of the key, to list every key still there. */
    sweep?: string[] | undefined;
    gone?: ((entity: Record<string, unknown>) => boolean) | undefined;
    goneProperties?: string[] | undefined;
  },
): Plan {
  const mark = changesMark(request.mark);
  const now = scope.now();
  const full =
    request.resumes !== null
      ? request.resumes.kind === "table"
      : mark === null || now - mark.fullAt >= FULL_EVERY_MS;
  const select = selected(source, [
    ...options.changed.properties,
    ...(options.goneProperties ?? []),
  ]).join(",");
  const steps: Step[] = [];
  for (const project of projects) {
    const since = full ? undefined : mark?.since[project];
    const filter =
      since === undefined
        ? full
          ? options.current
          : undefined
        : options.changed.filter(instant(since - OVERLAP_MS));
    steps.push({
      project,
      set,
      query: { $select: select, ...(filter ? { $filter: filter } : {}) },
      gives: "rows",
    });
    if (!full && options.sweep) {
      steps.push({ project, set, query: { $select: options.sweep.join(",") }, gives: "keys" });
    }
  }
  return {
    replaces: full
      ? { kind: "table" }
      : { kind: "rows", ...(options.sweep ? { sweep: true } : {}) },
    steps,
    changedAt: options.changed.at,
    gone: full ? undefined : options.gone,
    mark: (latest) => ({
      since: Object.fromEntries(
        projects.flatMap((project) => {
          const at = latest[project] ?? (full ? undefined : mark?.since[project]);
          return at === undefined ? [] : [[project, at]];
        }),
      ),
      fullAt: full ? now : (mark?.fullAt ?? now),
    }),
  };
}

/** How to ask a work item entity set for what changed: by when Analytics last updated it, where it says. */
function changedBy(
  scope: PullScope,
  entityType: string,
  fallback: { filter(since: string): string; properties: string[] },
) {
  if (scope.types.get(entityType)?.properties.has("AnalyticsUpdatedDate")) {
    return {
      filter: (since: string) => `AnalyticsUpdatedDate ge ${since}`,
      properties: ["AnalyticsUpdatedDate"],
      at: (entity: Record<string, unknown>) => msOf(entity.AnalyticsUpdatedDate),
    };
  }
  return {
    ...fallback,
    at: (entity: Record<string, unknown>) => {
      const times = fallback.properties
        .map((property) => msOf(entity[property]))
        .filter((ms): ms is number => ms !== null && ms < Date.parse("9999-01-01T00:00:00Z"));
      return times.length === 0 ? null : Math.max(...times);
    },
  };
}

/** The plan of `board_days`: the snapshots counted by day, from a day on, a month at a time. */
function boardDays(
  source: TableSource,
  scope: PullScope,
  request: PullRequest,
  projects: readonly string[],
  resumedFrom: string | null,
): Plan & { from: string } {
  const today = new Date(scope.now()).toISOString().slice(0, 10);
  // A mark made for another length of history is read again in full, with the history asked for now.
  const last =
    isRecord(request.mark) &&
    typeof request.mark.day === "string" &&
    request.mark.days === scope.boardDays
      ? request.mark.day
      : null;
  const resumes = request.resumes;
  let replaces: Replaces;
  let from: string;
  if (resumes !== null) {
    replaces = resumes;
    from =
      resumedFrom ??
      (resumes.kind === "from" ? String(resumes.value) : addDays(today, -scope.boardDays));
  } else if (last === null) {
    from = addDays(today, -scope.boardDays);
    replaces = { kind: "table" };
  } else {
    // The last day read may have been read before it ended.
    from = addDays(last, -1);
    replaces = { kind: "from", column: "day", value: from };
  }
  const groups = source.columns
    .filter((each) => each.property !== "Count")
    .map((each) => each.property)
    .join(",");
  const steps: Step[] = [];
  for (const project of projects) {
    for (let start = from; start <= today; start = addDays(start, BOARD_CHUNK_DAYS)) {
      const end = addDays(start, BOARD_CHUNK_DAYS - 1);
      // The last month has no end: what Analytics has for today, in the organization's zone, is read too.
      const until = end >= today ? "" : ` and DateSK le ${dateKey(end)}`;
      steps.push({
        project,
        set: "WorkItemBoardSnapshot",
        query: {
          $apply: `filter(DateSK ge ${dateKey(start)}${until})/groupby((${groups}),aggregate($count as Count))`,
        },
        gives: "rows",
      });
    }
  }
  return {
    replaces,
    steps,
    from,
    changedAt: (entity) => {
      const key = String(entity.DateSK ?? "");
      return /^\d{8}$/.test(key)
        ? Date.parse(`${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}T00:00:00Z`)
        : null;
    },
    mark: (latest) => {
      const days = Object.values(latest);
      if (days.length === 0) return last === null ? null : { day: last, days: scope.boardDays };
      return { day: new Date(Math.max(...days)).toISOString().slice(0, 10), days: scope.boardDays };
    },
  };
}

/** The plan of a pull of one table. */
function planFor(
  source: TableSource,
  scope: PullScope,
  request: PullRequest,
  projects: readonly string[],
  from: string | null,
): Plan & { from?: string } {
  switch (source.table.name) {
    case "projects":
      return whole(
        source,
        "Projects",
        [null],
        scope.chosen === null ? {} : { $filter: projectFilter(scope.chosen) },
      );
    case "users":
      return whole(source, "Users", [null]);
    case "teams":
      return whole(source, "Teams", projects);
    case "areas":
      return whole(source, "Areas", projects);
    case "team_areas":
      return {
        ...whole(source, "Areas", projects),
        steps: projects.map((project) => ({
          project,
          set: "Areas",
          query: { $select: "AreaSK", $expand: "Teams($select=TeamSK)" },
          gives: "rows",
        })),
      };
    case "iterations":
      return whole(source, "Iterations", projects);
    case "tags":
      return whole(source, "Tags", projects);
    case "work_items":
      return byChanges(source, "WorkItems", scope, request, projects, {
        changed: changedBy(scope, "WorkItem", {
          filter: (since) => `ChangedDate ge ${since}`,
          properties: ["ChangedDate"],
        }),
        sweep: ["WorkItemId"],
      });
    case "work_item_revisions":
      return byChanges(source, "WorkItemRevisions", scope, request, projects, {
        // A new revision changes the one before it (when it was revised, whether it is current).
        changed: changedBy(scope, "WorkItemRevision", {
          filter: (since) =>
            `ChangedDate ge ${since} or (RevisedDate ge ${since} and RevisedDate lt 9999-01-01T00:00:00Z)`,
          properties: ["ChangedDate", "RevisedDate"],
        }),
      });
    case "work_item_links": {
      const deletable = scope.types.get("WorkItemLink")?.properties.has("DeletedDate") === true;
      return byChanges(source, "WorkItemLinks", scope, request, projects, {
        changed: changedBy(scope, "WorkItemLink", {
          filter: (since) =>
            deletable
              ? `CreatedDate ge ${since} or DeletedDate ge ${since}`
              : `CreatedDate ge ${since}`,
          properties: deletable ? ["CreatedDate", "DeletedDate"] : ["CreatedDate"],
        }),
        current: deletable ? "DeletedDate eq null" : undefined,
        gone: deletable
          ? (entity) => entity.DeletedDate !== null && entity.DeletedDate !== undefined
          : undefined,
        goneProperties: deletable ? ["DeletedDate"] : [],
      });
    }
    case "board_days":
      return boardDays(source, scope, request, projects, from);
    default:
      throw new NoviError(
        "not-found",
        `Azure DevOps Boards has no table named ${source.table.name}.`,
      );
  }
}

/** The values of a table's key in a row. */
function keyOf(source: TableSource, row: SyncedRow): SyncedKey {
  return Object.fromEntries(source.table.key.map((column) => [column, row[column] ?? null]));
}

/** The rows an entity gives: one, or one for each team that owns an area (`team_areas`). */
function rowsOf(source: TableSource, entity: Record<string, unknown>): SyncedRow[] {
  if (source.table.name !== "team_areas") return [rowOf(source, entity)];
  const teams = valueAt(entity, "Teams");
  return (Array.isArray(teams) ? teams : []).filter(isRecord).map((team) => ({
    team_key: valueAt(team, "TeamSK") as string,
    area_key: valueAt(entity, "AreaSK") as string,
  }));
}

/**
 * Starts a pull of one table: what it replaces, and its batches, a page of
 * Analytics each.
 */
export async function pullTable(
  source: TableSource,
  scope: PullScope,
  request: PullRequest,
): Promise<{ replaces: Replaces; batches: AsyncGenerator<PullBatch, PullEnd> }> {
  const resumed = position(request.resume);
  const projects = resumed?.projects ?? scope.projects;
  const plan = planFor(source, scope, request, projects, resumed?.from ?? null);
  const from = plan.from ?? null;
  const start: Position = resumed ?? { step: 0, link: null, latest: {}, projects, from };

  // Pages as large as the table is narrow; a page's entities go to the store PAGE_ROWS at a time.
  const rowsPerPage = pageRows(source.table.columns.length);

  async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
    const latest = { ...start.latest };
    let link = start.link;
    let skip = start.skip ?? 0;
    let page: string | null = start.page ?? null;
    for (let index = start.step; index < plan.steps.length; index++) {
      const step = plan.steps[index] as Step;
      do {
        if (request.signal.aborted) throw request.signal.reason;
        // Part way through a page: read it again, and go on after what was written.
        const reading = skip > 0 ? page : link;
        const got =
          reading === null
            ? await scope.client.get(
                step.project,
                step.set,
                step.query,
                request.signal,
                rowsPerPage,
              )
            : await scope.client.next(reading, step.project, request.signal, rowsPerPage);
        link = got.nextLink;
        page = reading;
        let offset = Math.min(skip, got.value.length);
        skip = 0;
        do {
          const slice = got.value.slice(offset, offset + PAGE_ROWS);
          offset += slice.length;
          const rows: SyncedRow[] = [];
          const deletes: SyncedKey[] = [];
          const keys: SyncedKey[] = [];
          for (const entity of slice) {
            if (step.gives === "keys") {
              keys.push(keyOf(source, rowOf(source, entity)));
              continue;
            }
            const at = plan.changedAt?.(entity) ?? null;
            const project = step.project ?? "";
            if (at !== null && at > (latest[project] ?? Number.NEGATIVE_INFINITY))
              latest[project] = at;
            if (plan.gone?.(entity)) deletes.push(keyOf(source, rowOf(source, entity)));
            else rows.push(...rowsOf(source, entity));
          }
          const whole = offset >= got.value.length;
          const resume: Position = whole
            ? {
                step: link === null ? index + 1 : index,
                link,
                latest: { ...latest },
                projects: [...projects],
                from,
              }
            : {
                step: index,
                link: null,
                page: reading,
                skip: offset,
                latest: { ...latest },
                projects: [...projects],
                from,
              };
          yield {
            rows,
            ...(deletes.length > 0 ? { deletes } : {}),
            ...(keys.length > 0 ? { keys } : {}),
            resume: resume as unknown as Json,
          };
          if (whole) break;
        } while (offset < got.value.length);
      } while (link !== null);
      link = null;
      page = null;
    }
    return { mark: plan.mark(latest) };
  }

  return { replaces: plan.replaces, batches: batches() };
}

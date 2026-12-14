import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NoviError } from "@novi/core";
import type { SyncedContext } from "../../src/synced/types.ts";

/**
 * A stand-in for Azure DevOps Analytics (OData v2.0) and Microsoft Entra's
 * token endpoint, serving a generated organization in the shapes the
 * documentation shows. Nothing here has been checked against the real
 * service; what only the real service can settle is listed in
 * `docs/running.md` and the Azure DevOps kind's report.
 *
 * It serves what the Azure DevOps kind asks, and refuses the rest as
 * Analytics does (400 with an `error.message`):
 *
 * - `$metadata` (CSDL), with `Ref.ReferenceName` and `Display.DisplayName`
 *   annotations on work item fields, custom fields among them.
 * - Entity sets of the organization's feed and of a project's
 *   (`/{org}/_odata/v2.0/Set`, `/{org}/{project}/_odata/v2.0/Set`), or of an
 *   Azure DevOps Server collection (`/tfs/DefaultCollection/...`).
 * - `$select`, `$filter` (comparisons, `and`, `or`, parentheses; instants,
 *   strings, numbers, `null`), `$expand=Nav($select=...)`, `$top`, and
 *   `$apply=filter(...)/groupby((...),aggregate($count as Count))`.
 * - Server-driven paging with `@odata.nextLink` and `$skiptoken`.
 * - A GET longer than 3,000 characters answered 404, as documented.
 * - Basic sign-in with a personal access token, and Bearer tokens it
 *   issued at `/login/{tenant}/oauth2/v2.0/token` for the client
 *   credentials and scope of the Azure DevOps resource.
 * - An organization-wide query by an account that cannot read every
 *   project refused with VS403496 unless it filters on the projects.
 * - `429` with `Retry-After`, when a test asks.
 *
 * The cumulative flow is held counted already (rows with a weight that
 * `$count` adds up), not as one snapshot per work item per day.
 */

const RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";

/** A seeded random number generator (mulberry32), so a dataset is the same every time. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A GUID made from numbers, so keys are stable. */
const guid = (kind: number, n: number) =>
  `${kind.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const DAY = 86_400_000;
const FOREVER = "9999-01-01T00:00:00Z";

export interface DatasetOptions {
  projects: number;
  itemsPerProject: number;
  /** Revisions an item has on average (each has 1 to twice this, less one). */
  revisionsPerItem: number;
  users: number;
  /** When the organization's history begins, and the day the dataset is as of. */
  start: number;
  now: number;
  /** Days of board history held (counted). */
  boardDays: number;
  /** Custom fields beyond the three every dataset has, to make `$select` long. */
  extraFields?: number;
  seed?: number;
}

interface Revision {
  changed: number;
  updated: number;
  state: number;
  assigned: number | null;
  changedBy: number;
  points: number | null;
  remaining: number | null;
  risk: string | null;
  customer: string | null;
  estimate: number | null;
  title: string;
}

interface Item {
  id: number;
  project: number;
  type: string;
  area: number;
  iteration: number;
  tags: string | null;
  parent: number | null;
  createdBy: number;
  priority: number;
  revisions: Revision[];
}

interface Link {
  WorkItemLinkSK: number;
  SourceWorkItemId: number;
  TargetWorkItemId: number;
  LinkTypeName: string;
  LinkTypeReferenceName: string;
  CreatedDate: number;
  DeletedDate: number | null;
  Comment: string | null;
  project: number;
}

interface BoardRow {
  DateSK: number;
  project: number;
  team: number;
  ColumnName: string;
  ColumnOrder: number;
  LaneName: string | null;
  IsDone: boolean;
  WorkItemType: string;
  State: string;
  weight: number;
}

const STATES = ["New", "Active", "Resolved", "Closed"];
const CATEGORIES = ["Proposed", "InProgress", "Resolved", "Completed"];
const RISKS = ["1 - High", "2 - Medium", "3 - Low"];
const CUSTOMERS = ["Contoso", "Fabrikam", "Zürich AG", "Northwind Traders", "Tailspin"];

/** A property of an entity type, as the metadata lists it. */
interface PropertyDef {
  name: string;
  type: string;
  reference?: string;
  display?: string;
}

/** An organization in Analytics: its projects, people, and work, with ways for a test to change it. */
export class Organization {
  readonly options: Required<DatasetOptions>;
  /** The clock: when a change a test makes happens. */
  now: number;
  readonly projects: { name: string; sk: string }[] = [];
  readonly users: { sk: string; name: string; email: string }[] = [];
  readonly items = new Map<number, Item>();
  readonly links: Link[] = [];
  readonly board: BoardRow[] = [];
  /** Custom fields of work items, by property name; a test may add or remove some. */
  readonly customFields = new Map<string, PropertyDef>();
  /** Properties a test has taken out of an entity type, as `Type.Property`. */
  readonly without = new Set<string>();
  /** Whether the metadata annotates fields with their reference and display names. */
  annotated = true;
  #nextId = 1;
  #nextLink = 1;
  readonly #rng: () => number;

  constructor(options: DatasetOptions) {
    this.options = { extraFields: 0, seed: 7, ...options };
    this.now = options.now;
    this.#rng = random(this.options.seed);
    for (const [name, display, type] of [
      ["Custom_RiskLevel", "Risk Level", "Edm.String"],
      ["Custom_Customer", "Customer", "Edm.String"],
      ["Custom_EstimateDays", "Estimate (days)", "Edm.Double"],
    ] as const) {
      this.customFields.set(name, { name, type, reference: name.replace("_", "."), display });
    }
    for (let n = 1; n <= this.options.extraFields; n++) {
      const name = `Custom_ExtraFieldWithALongName${n}`;
      this.customFields.set(name, {
        name,
        type: "Edm.String",
        reference: `Custom.ExtraFieldWithALongName${n}`,
        display: `Extra field with a long name ${n}`,
      });
    }
    this.#generate();
  }

  #pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.#rng() * list.length)] as T;
  }

  #generate(): void {
    const { projects, itemsPerProject, revisionsPerItem, users, start, now } = this.options;
    for (let u = 0; u < users; u++) {
      const name = u === 0 ? "Ana Müller" : `Person ${u}`;
      this.users.push({ sk: guid(1, u), name, email: `person${u}@example.com` });
    }
    for (let p = 0; p < projects; p++) {
      this.projects.push({ name: p === 0 ? "Fabrikam Fiber" : `Project ${p}`, sk: guid(2, p) });
    }
    const span = now - start;
    for (let p = 0; p < projects; p++) {
      const stories: number[] = [];
      for (let n = 0; n < itemsPerProject; n++) {
        const id = this.#nextId++;
        const type = n % 10 < 6 ? "User Story" : n % 10 < 8 ? "Bug" : "Task";
        const created = start + Math.floor(this.#rng() * span * 0.9);
        const count = 1 + Math.floor(this.#rng() * (2 * revisionsPerItem - 1));
        const finalState = Math.min(3, Math.floor(this.#rng() * 5));
        const revisions: Revision[] = [];
        let at = created;
        const createdBy = Math.floor(this.#rng() * users);
        for (let r = 0; r < count; r++) {
          if (r > 0) at += 1 + Math.floor(this.#rng() * Math.max(1, (now - at) / (count - r + 1)));
          revisions.push({
            changed: Math.min(at, now - 1),
            updated: 0,
            state: count === 1 ? 0 : Math.round((finalState * r) / (count - 1)),
            assigned: r === 0 ? null : Math.floor(this.#rng() * users),
            changedBy: r === 0 ? createdBy : Math.floor(this.#rng() * users),
            points: type === "User Story" ? this.#pick([1, 2, 3, 5, 8]) : null,
            remaining: type === "Task" ? Math.round(this.#rng() * 16) : null,
            risk: this.#rng() < 0.7 ? this.#pick(RISKS) : null,
            customer: this.#rng() < 0.5 ? this.#pick(CUSTOMERS) : null,
            estimate: this.#rng() < 0.4 ? Math.round(this.#rng() * 100) / 4 : null,
            title: `${type} ${id}`,
          });
        }
        this.#settle(revisions);
        const parent = type !== "User Story" && stories.length > 0 ? this.#pick(stories) : null;
        const item: Item = {
          id,
          project: p,
          type,
          area: Math.floor(this.#rng() * 3),
          iteration: Math.floor((created - start) / (14 * DAY)),
          tags: this.#rng() < 0.3 ? this.#pick(["Customer; UX", "Security", "Tech debt"]) : null,
          parent,
          createdBy,
          priority: 1 + Math.floor(this.#rng() * 4),
          revisions,
        };
        this.items.set(id, item);
        if (type === "User Story") stories.push(id);
        if (parent !== null) this.#linkParent(parent, id, p, created);
      }
      for (let team = 0; team < 2; team++) this.#boardHistory(p, team);
    }
  }

  /** When Analytics last updated each revision: when it, or the one after it, arrived (a minute later). */
  #settle(revisions: Revision[]): void {
    for (let r = 0; r < revisions.length; r++) {
      const next = revisions[r + 1];
      (revisions[r] as Revision).updated = (next ?? (revisions[r] as Revision)).changed + 60_000;
    }
  }

  #linkParent(parent: number, child: number, project: number, at: number): void {
    for (const [source, target, name, reference] of [
      [parent, child, "Child", "System.LinkTypes.Hierarchy-Forward"],
      [child, parent, "Parent", "System.LinkTypes.Hierarchy-Reverse"],
    ] as const) {
      this.links.push({
        WorkItemLinkSK: this.#nextLink++,
        SourceWorkItemId: source,
        TargetWorkItemId: target,
        LinkTypeName: name,
        LinkTypeReferenceName: reference,
        CreatedDate: at,
        DeletedDate: null,
        Comment: null,
        project,
      });
    }
  }

  /** Each day of a board's history, counted by column, lane, and type. */
  #boardHistory(project: number, team: number): void {
    const today = Math.floor(this.options.now / DAY);
    for (let d = today - this.options.boardDays + 1; d <= today; d++)
      this.#boardDay(project, team, d);
  }

  #boardDay(project: number, team: number, day: number): void {
    const date = new Date(day * DAY).toISOString().slice(0, 10).replaceAll("-", "");
    for (const [order, column] of ["New", "Active", "Resolved", "Closed"].entries()) {
      for (const lane of [null, "Expedite"]) {
        for (const type of ["User Story", "Bug"]) {
          const weight =
            1 + ((day * 7 + order * 13 + project * 3 + team * 5 + (lane ? 11 : 0)) % 17);
          this.board.push({
            DateSK: Number(date),
            project,
            team,
            ColumnName: column,
            ColumnOrder: order,
            LaneName: lane,
            IsDone: column === "Closed",
            WorkItemType: type,
            State: column,
            weight: lane ? Math.ceil(weight / 4) : weight,
          });
        }
      }
    }
  }

  // ---- Changes a test makes ----

  /** A new revision of an item, at the clock: a state further on, and someone else assigned. */
  change(id: number, fields: { title?: string; state?: number } = {}): void {
    const item = this.items.get(id);
    if (!item) throw new Error(`No work item ${id}`);
    const last = item.revisions.at(-1) as Revision;
    const at = this.now;
    item.revisions.push({
      ...last,
      changed: at,
      updated: at + 60_000,
      state: fields.state ?? Math.min(3, last.state + 1),
      assigned: ((last.assigned ?? 0) + 1) % this.options.users,
      title: fields.title ?? last.title,
    });
    last.updated = at + 60_000;
  }

  /** A new work item, at the clock. */
  add(project: number, title: string): number {
    const id = this.#nextId++;
    const at = this.now;
    this.items.set(id, {
      id,
      project,
      type: "Bug",
      area: 0,
      iteration: 0,
      tags: null,
      parent: null,
      createdBy: 0,
      priority: 2,
      revisions: [
        {
          changed: at,
          updated: at + 60_000,
          state: 0,
          assigned: null,
          changedBy: 0,
          points: null,
          remaining: null,
          risk: null,
          customer: "Contoso",
          estimate: null,
          title,
        },
      ],
    });
    return id;
  }

  /** A deleted work item: Analytics no longer has it, its revisions, or its links. */
  delete(id: number): void {
    this.items.delete(id);
    for (let n = this.links.length - 1; n >= 0; n--) {
      const link = this.links[n] as Link;
      if (link.SourceWorkItemId === id || link.TargetWorkItemId === id) this.links.splice(n, 1);
    }
  }

  /** A link between two items, at the clock. */
  relate(source: number, target: number): number {
    const sk = this.#nextLink++;
    const item = this.items.get(source);
    this.links.push({
      WorkItemLinkSK: sk,
      SourceWorkItemId: source,
      TargetWorkItemId: target,
      LinkTypeName: "Related",
      LinkTypeReferenceName: "System.LinkTypes.Related",
      CreatedDate: this.now,
      DeletedDate: null,
      Comment: "See also",
      project: item?.project ?? 0,
    });
    return sk;
  }

  /** A link removed at the clock: Analytics keeps it, with when it was deleted. */
  unrelate(sk: number): void {
    const link = this.links.find((each) => each.WorkItemLinkSK === sk);
    if (link) link.DeletedDate = this.now;
  }

  /** Moves the clock on, with the boards' days that passed. */
  advance(ms: number): void {
    const before = Math.floor(this.now / DAY);
    this.now += ms;
    const after = Math.floor(this.now / DAY);
    for (let day = before + 1; day <= after; day++) {
      for (let p = 0; p < this.projects.length; p++) {
        for (let team = 0; team < 2; team++) this.#boardDay(p, team, day);
      }
    }
  }

  // ---- What the feed serves ----

  /** An instant as Analytics writes it: in the organization's time zone, with its offset. */
  instant(ms: number | null, offsetMinutes: number): string | null {
    if (ms === null) return null;
    const local = new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 23);
    const sign = offsetMinutes < 0 ? "-" : "+";
    const abs = Math.abs(offsetMinutes);
    return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  }

  /** The entity types, as the metadata lists them. */
  schema(): Map<
    string,
    { set: string; key: string[]; properties: PropertyDef[]; navigation: string[] }
  > {
    const field = (
      name: string,
      type: string,
      reference?: string,
      display?: string,
    ): PropertyDef => ({
      name,
      type,
      ...(reference ? { reference } : {}),
      ...(display ? { display } : {}),
    });
    const workItemFields: PropertyDef[] = [
      field("WorkItemId", "Edm.Int32", "System.Id", "ID"),
      field("Revision", "Edm.Int32", "System.Rev", "Rev"),
      field("Title", "Edm.String", "System.Title", "Title"),
      field("WorkItemType", "Edm.String", "System.WorkItemType", "Work Item Type"),
      field("State", "Edm.String", "System.State", "State"),
      field("StateCategory", "Edm.String"),
      field("Reason", "Edm.String", "System.Reason", "Reason"),
      field("Priority", "Edm.Int64", "Microsoft.VSTS.Common.Priority", "Priority"),
      field("StoryPoints", "Edm.Double", "Microsoft.VSTS.Scheduling.StoryPoints", "Story Points"),
      field(
        "RemainingWork",
        "Edm.Double",
        "Microsoft.VSTS.Scheduling.RemainingWork",
        "Remaining Work",
      ),
      field("TagNames", "Edm.String", "System.Tags", "Tags"),
      field("CreatedDate", "Edm.DateTimeOffset", "System.CreatedDate", "Created Date"),
      field("ChangedDate", "Edm.DateTimeOffset", "System.ChangedDate", "Changed Date"),
      field("ClosedDate", "Edm.DateTimeOffset", "Microsoft.VSTS.Common.ClosedDate", "Closed Date"),
      field(
        "StateChangeDate",
        "Edm.DateTimeOffset",
        "Microsoft.VSTS.Common.StateChangeDate",
        "State Change Date",
      ),
      field("CycleTimeDays", "Edm.Double"),
      field("LeadTimeDays", "Edm.Double"),
      field("CommentCount", "Edm.Int32", "System.CommentCount", "Comment Count"),
      field("ParentWorkItemId", "Edm.Int32", "System.Parent", "Parent"),
      field("AnalyticsUpdatedDate", "Edm.DateTimeOffset"),
      field("ProjectSK", "Edm.Guid"),
      field("AreaSK", "Edm.Guid"),
      field("IterationSK", "Edm.Guid"),
      field("AssignedToUserSK", "Edm.Guid"),
      field("CreatedByUserSK", "Edm.Guid"),
      field("ChangedByUserSK", "Edm.Guid"),
      field("ClosedByUserSK", "Edm.Guid"),
      ...this.customFields.values(),
    ];
    const types = new Map([
      [
        "Project",
        {
          set: "Projects",
          key: ["ProjectSK"],
          properties: [
            field("ProjectSK", "Edm.Guid"),
            field("ProjectId", "Edm.Guid"),
            field("ProjectName", "Edm.String"),
            field(
              "ProjectVisibility",
              "Microsoft.VisualStudio.Services.Analytics.Model.ProjectVisibility",
            ),
          ],
          navigation: [],
        },
      ],
      [
        "User",
        {
          set: "Users",
          key: ["UserSK"],
          properties: [
            field("UserSK", "Edm.Guid"),
            field("UserId", "Edm.Guid"),
            field("UserName", "Edm.String"),
            field("UserEmail", "Edm.String"),
            field("UserType", "Microsoft.VisualStudio.Services.Analytics.Model.UserType"),
          ],
          navigation: [],
        },
      ],
      [
        "Team",
        {
          set: "Teams",
          key: ["TeamSK"],
          properties: [
            field("TeamSK", "Edm.Guid"),
            field("TeamId", "Edm.Guid"),
            field("TeamName", "Edm.String"),
            field("ProjectSK", "Edm.Guid"),
          ],
          navigation: ["Projects", "Areas", "Iterations"],
        },
      ],
      [
        "Area",
        {
          set: "Areas",
          key: ["AreaSK"],
          properties: [
            field("ProjectSK", "Edm.Guid"),
            field("AreaSK", "Edm.Guid"),
            field("AreaId", "Edm.Guid"),
            field("AreaName", "Edm.String"),
            field("AreaPath", "Edm.String"),
            field("Depth", "Edm.Int32"),
          ],
          navigation: ["Project", "Teams"],
        },
      ],
      [
        "Iteration",
        {
          set: "Iterations",
          key: ["IterationSK"],
          properties: [
            field("ProjectSK", "Edm.Guid"),
            field("IterationSK", "Edm.Guid"),
            field("IterationId", "Edm.Guid"),
            field("IterationName", "Edm.String"),
            field("IterationPath", "Edm.String"),
            field("StartDate", "Edm.DateTimeOffset"),
            field("EndDate", "Edm.DateTimeOffset"),
            field("IsEnded", "Edm.Boolean"),
            field("Depth", "Edm.Int32"),
          ],
          navigation: ["Project", "Teams"],
        },
      ],
      [
        "Tag",
        {
          set: "Tags",
          key: ["TagSK"],
          properties: [
            field("ProjectSK", "Edm.Guid"),
            field("TagSK", "Edm.Guid"),
            field("TagId", "Edm.Guid"),
            field("TagName", "Edm.String"),
          ],
          navigation: ["Project"],
        },
      ],
      [
        "WorkItem",
        {
          set: "WorkItems",
          key: ["WorkItemId"],
          properties: workItemFields,
          navigation: ["Project", "Area", "Iteration", "AssignedTo", "Parent", "Children", "Teams"],
        },
      ],
      [
        "WorkItemRevision",
        {
          set: "WorkItemRevisions",
          key: ["WorkItemId", "Revision"],
          properties: [
            ...workItemFields,
            field("RevisedDate", "Edm.DateTimeOffset", "System.RevisedDate", "Revised Date"),
            field("IsCurrent", "Edm.Boolean"),
          ],
          navigation: ["Project", "Area", "Iteration", "AssignedTo"],
        },
      ],
      [
        "WorkItemLink",
        {
          set: "WorkItemLinks",
          key: ["WorkItemLinkSK"],
          properties: [
            field("WorkItemLinkSK", "Edm.Int32"),
            field("SourceWorkItemId", "Edm.Int32"),
            field("TargetWorkItemId", "Edm.Int32"),
            field("CreatedDate", "Edm.DateTimeOffset"),
            field("DeletedDate", "Edm.DateTimeOffset"),
            field("Comment", "Edm.String"),
            field("LinkTypeName", "Edm.String"),
            field("LinkTypeReferenceName", "Edm.String"),
            field("ProjectSK", "Edm.Guid"),
          ],
          navigation: ["Project", "SourceWorkItem", "TargetWorkItem"],
        },
      ],
      [
        "WorkItemBoardSnapshot",
        {
          set: "WorkItemBoardSnapshot",
          key: ["WorkItemId", "DateSK", "BoardLocationSK"],
          properties: [
            field("DateSK", "Edm.Int32"),
            field("DateValue", "Edm.DateTimeOffset"),
            field("ProjectSK", "Edm.Guid"),
            field("BoardId", "Edm.Guid"),
            field("BoardName", "Edm.String"),
            field("BoardCategoryReferenceName", "Edm.String"),
            field("ColumnName", "Edm.String"),
            field("ColumnOrder", "Edm.Int32"),
            field("LaneName", "Edm.String"),
            field("IsDone", "Edm.Boolean"),
            field("WorkItemType", "Edm.String"),
            field("State", "Edm.String"),
          ],
          navigation: ["Project", "Team", "Area", "AssignedTo"],
        },
      ],
    ]);
    for (const [name, type] of types) {
      type.properties = type.properties.filter(
        (property) => !this.without.has(`${name}.${property.name}`),
      );
    }
    return types;
  }

  /** The metadata document (CSDL). */
  metadata(): string {
    const xml = (text: string) =>
      text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    const lines = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">',
      "<edmx:DataServices>",
      '<Schema Namespace="Microsoft.VisualStudio.Services.Analytics.Model" xmlns="http://docs.oasis-open.org/odata/ns/edm">',
    ];
    const schema = this.schema();
    for (const [name, type] of schema) {
      lines.push(`<EntityType Name="${name}">`);
      lines.push(`<Key>${type.key.map((key) => `<PropertyRef Name="${key}"/>`).join("")}</Key>`);
      for (const property of type.properties) {
        const annotations = [
          !this.annotated
            ? ""
            : property.reference
              ? `<Annotation Term="Ref.ReferenceName" String="${xml(property.reference)}"/>`
              : "",
          this.annotated && property.display
            ? `<Annotation Term="Display.DisplayName" String="${xml(property.display)}"/>`
            : "",
        ].join("");
        lines.push(
          annotations === ""
            ? `<Property Name="${property.name}" Type="${property.type}"/>`
            : `<Property Name="${property.name}" Type="${property.type}">${annotations}</Property>`,
        );
      }
      for (const navigation of type.navigation) {
        lines.push(
          `<NavigationProperty Name="${navigation}" Type="Microsoft.VisualStudio.Services.Analytics.Model.${navigation}"/>`,
        );
      }
      lines.push("</EntityType>");
    }
    lines.push('<EntityContainer Name="Container">');
    for (const [name, type] of schema) {
      lines.push(
        `<EntitySet Name="${type.set}" EntityType="Microsoft.VisualStudio.Services.Analytics.Model.${name}"/>`,
      );
    }
    lines.push("</EntityContainer></Schema></edmx:DataServices></edmx:Edmx>");
    return lines.join("\n");
  }

  /** The entities of a set, in one project (by index) or all, as the feed writes them. */
  *entities(
    set: string,
    project: number | null,
    offset: number,
  ): Generator<Record<string, unknown>> {
    const inProject = (p: number) => project === null || p === project;
    const at = (ms: number | null) => this.instant(ms, offset);
    switch (set) {
      case "Projects":
        for (const [p, each] of this.projects.entries()) {
          if (!inProject(p)) continue;
          yield {
            ProjectSK: each.sk,
            ProjectId: each.sk,
            ProjectName: each.name,
            ProjectVisibility: "Private",
          };
        }
        return;
      case "Users":
        for (const each of this.users) {
          yield {
            UserSK: each.sk,
            UserId: each.sk,
            UserName: each.name,
            UserEmail: each.email,
            UserType: "User",
          };
        }
        return;
      case "Teams":
        for (const [p, each] of this.projects.entries()) {
          if (!inProject(p)) continue;
          for (let team = 0; team < 2; team++) {
            yield {
              TeamSK: guid(3, p * 10 + team),
              TeamId: guid(3, p * 10 + team),
              TeamName: `${each.name} Team${team === 0 ? "" : ` ${team + 1}`}`,
              ProjectSK: each.sk,
            };
          }
        }
        return;
      case "Areas":
        for (const [p, each] of this.projects.entries()) {
          if (!inProject(p)) continue;
          for (let area = 0; area < 3; area++) {
            yield {
              ProjectSK: each.sk,
              AreaSK: guid(4, p * 10 + area),
              AreaId: guid(4, p * 10 + area),
              AreaName: area === 0 ? each.name : `Area ${area}`,
              AreaPath: area === 0 ? each.name : `${each.name}\\Area ${area}`,
              Depth: area === 0 ? 0 : 1,
              // Area 0 belongs to both teams; area n to team n - 1.
              Teams: (area === 0 ? [0, 1] : [area - 1]).map((team) => ({
                TeamSK: guid(3, p * 10 + team),
                TeamName: `team ${team}`,
              })),
            };
          }
        }
        return;
      case "Iterations": {
        const count = Math.ceil((this.now - this.options.start) / (14 * DAY)) + 1;
        for (const [p, each] of this.projects.entries()) {
          if (!inProject(p)) continue;
          for (let n = 0; n < count; n++) {
            // An iteration's days are midnights in the organization's zone.
            const startDay = Math.floor(this.options.start / DAY) + n * 14;
            const midnight = (day: number) => day * DAY - offset * 60_000;
            yield {
              ProjectSK: each.sk,
              IterationSK: guid(5, p * 10_000 + n),
              IterationId: guid(5, p * 10_000 + n),
              IterationName: `Sprint ${n + 1}`,
              IterationPath: `${each.name}\\Sprint ${n + 1}`,
              StartDate: at(midnight(startDay)),
              EndDate: at(midnight(startDay + 13)),
              IsEnded: (startDay + 14) * DAY <= this.now,
              Depth: 1,
            };
          }
        }
        return;
      }
      case "Tags":
        for (const [p, each] of this.projects.entries()) {
          if (!inProject(p)) continue;
          for (const [n, name] of ["Customer", "UX", "Security", "Tech debt"].entries()) {
            yield {
              ProjectSK: each.sk,
              TagSK: guid(6, p * 10 + n),
              TagId: guid(6, p * 10 + n),
              TagName: name,
            };
          }
        }
        return;
      case "WorkItems":
        for (const item of this.items.values()) {
          if (inProject(item.project))
            yield this.#workItem(item, item.revisions.length - 1, offset, false);
        }
        return;
      case "WorkItemRevisions":
        for (const item of this.items.values()) {
          if (!inProject(item.project)) continue;
          for (let r = 0; r < item.revisions.length; r++)
            yield this.#workItem(item, r, offset, true);
        }
        return;
      case "WorkItemLinks":
        for (const link of this.links) {
          if (!inProject(link.project)) continue;
          yield {
            WorkItemLinkSK: link.WorkItemLinkSK,
            SourceWorkItemId: link.SourceWorkItemId,
            TargetWorkItemId: link.TargetWorkItemId,
            CreatedDate: at(link.CreatedDate),
            DeletedDate: at(link.DeletedDate),
            Comment: link.Comment,
            LinkTypeName: link.LinkTypeName,
            LinkTypeReferenceName: link.LinkTypeReferenceName,
            ProjectSK: (this.projects[link.project] as { sk: string }).sk,
          };
        }
        return;
      case "WorkItemBoardSnapshot":
        for (const row of this.board) {
          if (!inProject(row.project)) continue;
          const sk = (this.projects[row.project] as { sk: string }).sk;
          const text = String(row.DateSK);
          yield {
            DateSK: row.DateSK,
            DateValue: `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T00:00:00${at(0)?.slice(23)}`,
            ProjectSK: sk,
            BoardId: guid(7, row.project * 10 + row.team),
            BoardName: "Stories",
            BoardCategoryReferenceName: "Microsoft.RequirementCategory",
            ColumnName: row.ColumnName,
            ColumnOrder: row.ColumnOrder,
            LaneName: row.LaneName,
            IsDone: row.IsDone,
            WorkItemType: row.WorkItemType,
            State: row.State,
            Team: { TeamSK: guid(3, row.project * 10 + row.team), TeamName: `team ${row.team}` },
            "@weight": row.weight,
          };
        }
        return;
      default:
        throw new Error(`No entity set ${set}`);
    }
  }

  #workItem(item: Item, r: number, offset: number, revision: boolean): Record<string, unknown> {
    const at = (ms: number | null) => this.instant(ms, offset);
    const revisions = item.revisions;
    const current = revisions[r] as Revision;
    const first = revisions[0] as Revision;
    const closedAt = revisions.slice(0, r + 1).find((each) => each.state === 3)?.changed ?? null;
    const activeAt = revisions.slice(0, r + 1).find((each) => each.state >= 1)?.changed ?? null;
    const stateChange =
      [...revisions.slice(0, r + 1)]
        .reverse()
        .find((each, n, list) => (list[n + 1]?.state ?? -1) !== each.state)?.changed ??
      first.changed;
    const project = this.projects[item.project] as { sk: string; name: string };
    const user = (n: number | null) => (n === null ? null : (this.users[n] as { sk: string }).sk);
    const entity: Record<string, unknown> = {
      WorkItemId: item.id,
      Revision: r + 1,
      Title: current.title,
      WorkItemType: item.type,
      State: STATES[current.state],
      StateCategory: CATEGORIES[current.state],
      Reason: current.state === 0 ? "New" : "Moved forward",
      Priority: item.priority,
      StoryPoints: current.points,
      RemainingWork: current.remaining,
      TagNames: item.tags,
      CreatedDate: at(first.changed),
      ChangedDate: at(current.changed),
      ClosedDate: at(closedAt),
      StateChangeDate: at(stateChange),
      CycleTimeDays: closedAt !== null && activeAt !== null ? (closedAt - activeAt) / DAY : null,
      LeadTimeDays: closedAt !== null ? (closedAt - first.changed) / DAY : null,
      CommentCount: r,
      ParentWorkItemId: item.parent,
      AnalyticsUpdatedDate: at(revision ? current.updated : current.changed + 60_000),
      ProjectSK: project.sk,
      AreaSK: guid(4, item.project * 10 + item.area),
      IterationSK: guid(5, item.project * 10_000 + item.iteration),
      AssignedToUserSK: user(current.assigned),
      CreatedByUserSK: user(item.createdBy),
      ChangedByUserSK: user(current.changedBy),
      ClosedByUserSK: closedAt === null ? null : user(current.changedBy),
      Custom_RiskLevel: current.risk,
      Custom_Customer: current.customer,
      Custom_EstimateDays: current.estimate,
    };
    for (const name of this.customFields.keys()) {
      if (name.startsWith("Custom_ExtraFieldWithALongName"))
        entity[name] = `${name.slice(-2)}-${item.id}`;
    }
    if (revision) {
      const next = revisions[r + 1];
      // The current revision is revised at the end of time.
      entity.RevisedDate = next ? at(next.changed) : FOREVER;
      entity.IsCurrent = next === undefined;
    }
    return entity;
  }
}

// ---- The query language the stand-in understands ----

type Value = string | number | boolean | null;
type Expression =
  | { kind: "and" | "or"; left: Expression; right: Expression }
  | { kind: "compare"; path: string; op: string; value: Value; instant: boolean };

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const bad = (message: string) =>
  new Refusal(400, `VS403437: The query specified in the URI is not valid. ${message}`);

function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const pattern =
    /\s*('(?:[^']|'')*'|\(|\)|[A-Za-z_][\w/]*|-?\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:\d\d)|-?\d+(?:\.\d+)?)/y;
  let index = 0;
  while (index < text.length) {
    if (/^\s*$/.test(text.slice(index))) break;
    pattern.lastIndex = index;
    const found = pattern.exec(text);
    if (!found) throw bad(`Syntax error at position ${index} in '${text}'.`);
    tokens.push(found[1] as string);
    index = pattern.lastIndex;
  }
  return tokens;
}

function parseFilter(text: string): Expression {
  const contains = /^contains\(ProjectName,'((?:[^']|'')*)'\)$/.exec(text);
  if (contains)
    return {
      kind: "compare",
      path: "ProjectName",
      op: "contains",
      value: (contains[1] ?? "").replaceAll("''", "'"),
      instant: false,
    };
  const tokens = tokenize(text);
  let at = 0;
  const peek = () => tokens[at];
  const take = () => {
    const token = tokens[at++];
    if (token === undefined) throw bad(`Unexpected end of '${text}'.`);
    return token;
  };
  const primary = (): Expression => {
    if (peek() === "(") {
      take();
      const inner = or();
      if (take() !== ")") throw bad("Expected ')'.");
      return inner;
    }
    const path = take();
    const op = take();
    if (!["eq", "ne", "ge", "gt", "le", "lt"].includes(op)) throw bad(`Unknown operator '${op}'.`);
    const literal = take();
    let value: Value;
    let instant = false;
    if (literal === "null") value = null;
    else if (literal === "true" || literal === "false") value = literal === "true";
    else if (literal.startsWith("'")) value = literal.slice(1, -1).replaceAll("''", "'");
    else if (/T/.test(literal)) {
      value = Date.parse(literal);
      instant = true;
    } else value = Number(literal);
    return { kind: "compare", path, op, value, instant };
  };
  const and = (): Expression => {
    let left = primary();
    while (peek() === "and") {
      take();
      left = { kind: "and", left, right: primary() };
    }
    return left;
  };
  const or = (): Expression => {
    let left = and();
    while (peek() === "or") {
      take();
      left = { kind: "or", left, right: and() };
    }
    return left;
  };
  const expression = or();
  if (at !== tokens.length) throw bad(`Unexpected '${tokens[at]}'.`);
  return expression;
}

function valueAt(entity: Record<string, unknown>, path: string): unknown {
  let current: unknown = entity;
  for (const part of path.split("/")) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string, unknown>)[part];
  }
  return current ?? null;
}

function test(
  expression: Expression,
  entity: Record<string, unknown>,
  known: Set<string>,
): boolean {
  if (expression.kind !== "compare") {
    return expression.kind === "and"
      ? test(expression.left, entity, known) && test(expression.right, entity, known)
      : test(expression.left, entity, known) || test(expression.right, entity, known);
  }
  if (!known.has(expression.path.split("/")[0] as string)) {
    throw bad(`Could not find a property named '${expression.path}'.`);
  }
  let value = valueAt(entity, expression.path) as Value;
  let wanted = expression.value;
  if (expression.instant && typeof value === "string") value = Date.parse(value);
  if (typeof value === "string" && typeof wanted === "string") {
    value = value.toLowerCase();
    wanted = wanted.toLowerCase();
  }
  if (wanted === null || value === null) {
    return expression.op === "eq"
      ? value === wanted
      : expression.op === "ne"
        ? value !== wanted
        : false;
  }
  switch (expression.op) {
    case "contains":
      return String(value).includes(String(wanted));
    case "eq":
      return value === wanted;
    case "ne":
      return value !== wanted;
    case "ge":
      return value >= wanted;
    case "gt":
      return value > wanted;
    case "le":
      return value <= wanted;
    default:
      return value < wanted;
  }
}

/** Whether a filter names the projects it reads (needed of an organization-wide query by a limited account). */
function namesProjects(expression: Expression): boolean {
  if (expression.kind !== "compare") {
    return expression.kind === "or"
      ? namesProjects(expression.left) && namesProjects(expression.right)
      : namesProjects(expression.left) || namesProjects(expression.right);
  }
  return (
    expression.op !== "contains" &&
    ["ProjectName", "ProjectSK", "Project/ProjectName", "Project/ProjectSK"].includes(
      expression.path,
    )
  );
}

export interface StandInOptions {
  /** The organization's feed path before `_odata`: `["fabrikam"]`, or `["tfs", "DefaultCollection"]`. */
  collection?: string[];
  /** The organization's time zone, in minutes from UTC (−480 for Pacific Standard Time). */
  offsetMinutes?: number;
  pageSize?: number;
  /** The personal access token it accepts. */
  token?: string;
  /** The service principal it issues tokens to. */
  principal?: { tenantId: string; clientId: string; clientSecret: string };
  /** The projects the account may read, by name; every one when absent. */
  readable?: string[];
  /** How long it takes to answer each request to the feed, in milliseconds (a slow service). */
  delayMs?: number;
  /**
   * Whether pages follow the client's `odata.maxpagesize` (and say so in
   * `Preference-Applied`); when false, every page is `pageSize` and the
   * preference is not acknowledged. True when absent.
   */
  honorPreference?: boolean;
}

/** A request it was sent: the path and query, and which entity set or endpoint. */
export interface SeenRequest {
  path: string;
  query: Record<string, string>;
  set: string;
  project: string | null;
  /** Its `Prefer` header, if it had one. */
  prefer?: string;
}

/** The stand-in, listening on a loopback port of its own. */
/** A request to the stand-in, from HTTP or from this process. */
interface StandInRequest {
  method: string;
  /** The path and query. */
  url: string;
  /** Lower-case names. */
  headers: Record<string, string>;
  body: string;
}

/** The stand-in's answer. */
interface StandInAnswer {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export class AnalyticsStandIn {
  readonly organization: Organization;
  readonly options: Required<
    Omit<StandInOptions, "readable" | "principal" | "delayMs" | "honorPreference">
  > &
    Pick<StandInOptions, "readable" | "principal" | "delayMs" | "honorPreference">;
  readonly requests: SeenRequest[] = [];
  /** Answer the next requests to the feed with 429 and this `Retry-After`. */
  throttle: { count: number; retryAfter: number } | null = null;
  /** Answer the next request to the feed with this status (and an error message). */
  failNext: { status: number; message: string } | null = null;
  /** Rewrite the next `@odata.nextLink` (to test where links may lead). */
  nextLinkTo: string | null = null;
  /** The metadata document to send instead of the organization's (to test what a service may send). */
  metadataText: string | null = null;
  /** A page's text instead of the one made (null to make it): what a hostile service sends. */
  pageText: ((set: string, page: Record<string, unknown>) => string | null) | null = null;
  readonly #issued = new Map<string, number>();
  readonly #paging = new Map<string, Record<string, unknown>[]>();
  #server: Server | null = null;
  origin = "";

  constructor(organization: Organization, options: StandInOptions = {}) {
    this.organization = organization;
    this.options = {
      collection: ["fabrikam"],
      offsetMinutes: -480,
      pageSize: 10_000,
      token: "pat-right",
      ...options,
    };
  }

  async start(port = 0): Promise<this> {
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch((error: unknown) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: String(error) } }));
      });
    });
    const server = this.#server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.#server ? this.#server.close(() => resolve()) : resolve(),
    );
  }

  /** Requests to an entity set, optionally of one project. */
  sent(set: string, project?: string | null): SeenRequest[] {
    return this.requests.filter(
      (each) => each.set === set && (project === undefined || each.project === project),
    );
  }

  async #body(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers[key.toLowerCase()] = value;
    }
    const answer = await this.#respond(
      {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers,
        body: await this.#body(request),
      },
      this.origin,
    );
    response.writeHead(answer.status, answer.headers);
    response.end(answer.text);
  }

  /**
   * The stand-in reached in this process, without a socket: a kind's
   * `SyncedContext` for tests that run with the network closed. Answers as
   * over HTTP, and refuses an answer larger than the request's `maxBytes`
   * as the service fetch does.
   */
  service(): SyncedContext {
    return {
      fetch: async (target, request) => {
        const url = new URL(target);
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers ?? {})) {
          headers[key.toLowerCase()] = value;
        }
        const answer = await this.#respond(
          {
            method: request.method ?? "GET",
            url: `${url.pathname}${url.search}`,
            headers,
            body: request.body ?? "",
          },
          url.origin,
        );
        if (Buffer.byteLength(answer.text, "utf8") > (request.maxBytes ?? 64 * 1024 * 1024)) {
          throw new NoviError(
            "datasource-unavailable",
            `${url.hostname} sent an answer larger than Novi reads at once.`,
          );
        }
        return answer;
      },
    };
  }

  async #respond(request: StandInRequest, origin: string): Promise<StandInAnswer> {
    const raw = request.url;
    const url = new URL(raw, origin);
    const json = (
      status: number,
      body: unknown,
      headers: Record<string, string> = {},
    ): StandInAnswer => ({
      status,
      headers: { "content-type": "application/json; odata.metadata=minimal", ...headers },
      text: JSON.stringify(body),
    });
    // Microsoft Entra's token endpoint.
    const token = /^\/login\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname);
    if (token) {
      const form = new URLSearchParams(request.body);
      this.requests.push({ path: url.pathname, query: {}, set: "token", project: null });
      const principal = this.options.principal;
      if (
        request.method !== "POST" ||
        !principal ||
        decodeURIComponent(token[1] as string) !== principal.tenantId ||
        form.get("grant_type") !== "client_credentials" ||
        form.get("client_id") !== principal.clientId ||
        form.get("client_secret") !== principal.clientSecret ||
        form.get("scope") !== `${RESOURCE}/.default`
      ) {
        return json(401, {
          error: "invalid_client",
          error_description: "AADSTS7000215: Invalid client secret provided.",
        });
      }
      const issued = `entra-${this.#issued.size + 1}`;
      this.#issued.set(issued, Date.now() + 3600_000);
      return json(200, { token_type: "Bearer", expires_in: 3599, access_token: issued });
    }

    const parts = url.pathname
      .split("/")
      .filter((part) => part !== "")
      .map(decodeURIComponent);
    const odata = parts.indexOf("_odata");
    const collection = this.options.collection;
    const prefix = odata < 0 ? [] : parts.slice(0, odata);
    const sameCollection = collection.every(
      (part, n) => prefix[n]?.toLowerCase() === part.toLowerCase(),
    );
    if (odata < 0 || !sameCollection || prefix.length > collection.length + 1) {
      return json(404, { error: { message: "Not found" } });
    }
    const projectName = prefix.length > collection.length ? (prefix.at(-1) as string) : null;
    const version = parts[odata + 1];
    const set = parts.slice(odata + 2).join("/");
    const query = Object.fromEntries(url.searchParams.entries());
    this.requests.push({
      path: url.pathname,
      query,
      set,
      project: projectName,
      ...(request.headers.prefer ? { prefer: request.headers.prefer } : {}),
    });

    if (this.options.delayMs) {
      const delay = this.options.delayMs;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    // Signing in.
    const authorization = request.headers.authorization ?? "";
    const basic = /^Basic (.+)$/.exec(authorization);
    const bearer = /^Bearer (.+)$/.exec(authorization);
    const signedIn =
      (basic &&
        Buffer.from(basic[1] as string, "base64")
          .toString("utf8")
          .split(":")
          .slice(1)
          .join(":") === this.options.token) ||
      (bearer && (this.#issued.get(bearer[1] as string) ?? 0) > Date.now());
    if (!signedIn) {
      return {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="https://dev.azure.com/"' },
        text: "",
      };
    }
    if (raw.length + origin.length > 3000) {
      return json(404, { error: { message: "The request URL is too long." } });
    }
    if (this.throttle && this.throttle.count > 0) {
      this.throttle.count--;
      const retryAfter = this.throttle.retryAfter;
      if (this.throttle.count === 0) this.throttle = null;
      return json(
        429,
        { error: { message: "TF400733: The request has been throttled." } },
        {
          "retry-after": String(retryAfter),
          "x-ratelimit-resource": "Analytics",
          "x-ratelimit-remaining": "0",
        },
      );
    }
    if (this.failNext) {
      const { status, message } = this.failNext;
      this.failNext = null;
      return json(status, { error: { message } });
    }
    if (version !== "v2.0") {
      return json(410, {
        error: { message: `VS403511: The version '${version}' is no longer supported.` },
      });
    }

    const projects = this.organization.projects;
    let project: number | null = null;
    if (projectName !== null) {
      project = projects.findIndex((each) => each.name.toLowerCase() === projectName.toLowerCase());
      const readable = this.options.readable;
      if (project < 0 || (readable && !readable.includes(projects[project]?.name ?? ""))) {
        return json(404, {
          error: {
            message: `VS403470: The project '${projectName}' does not exist or you do not have permission to access it.`,
          },
        });
      }
    }

    if (set === "$metadata") {
      return {
        status: 200,
        headers: { "content-type": "application/xml" },
        text: this.metadataText ?? this.organization.metadata(),
      };
    }

    // Pages as small as the client prefers (OData's odata.maxpagesize), never larger than its own.
    const preferred =
      this.options.honorPreference === false
        ? null
        : /odata\.maxpagesize=(\d+)/.exec(String(request.headers.prefer ?? ""));
    const pageSize = Math.min(
      this.options.pageSize,
      Number(preferred?.[1] ?? Number.POSITIVE_INFINITY),
    );
    try {
      const page = this.#answer(set, project, query, url, pageSize);
      const applied: Record<string, string> =
        preferred && pageSize < this.options.pageSize
          ? { "preference-applied": `odata.maxpagesize=${pageSize}` }
          : {};
      if (this.pageText) {
        const text = this.pageText(set, page);
        if (text !== null) return { status: 200, headers: applied, text };
      }
      return json(200, page, applied);
    } catch (error) {
      if (error instanceof Refusal)
        return json(error.status, { error: { code: "0", message: error.message } });
      throw error;
    }
  }

  #answer(
    set: string,
    project: number | null,
    query: Record<string, string>,
    url: URL,
    pageSize: number,
  ): Record<string, unknown> {
    const schema = this.organization.schema();
    const type = [...schema.values()].find((each) => each.set === set);
    if (!type) throw new Refusal(404, `VS403437: The entity set '${set}' does not exist.`);
    const known = new Set([...type.properties.map((each) => each.name), ...type.navigation]);
    for (const key of Object.keys(query)) {
      if (!["$select", "$filter", "$expand", "$apply", "$top", "$skiptoken"].includes(key)) {
        throw bad(`The query option '${key}' is not supported.`);
      }
    }
    if (query.$apply !== undefined && query.$filter !== undefined)
      throw bad("Use $apply or $filter, not both.");
    const filter = query.$filter ? parseFilter(query.$filter) : null;
    let apply: { filter: Expression | null; groups: string[] } | null = null;
    if (query.$apply !== undefined) {
      const found = /^filter\((.*)\)\/groupby\(\(([^)]*)\),aggregate\(\$count as Count\)\)$/.exec(
        query.$apply,
      );
      if (!found) throw bad(`'${query.$apply}' is not a transformation this stand-in serves.`);
      apply = {
        filter: parseFilter(found[1] as string),
        groups: (found[2] as string).split(",").map((each) => each.trim()),
      };
      for (const group of apply.groups) {
        if (!known.has(group.split("/")[0] as string))
          throw bad(`Could not find a property named '${group}'.`);
      }
    }
    // An organization-wide query by an account that cannot read every project must name the projects.
    const readable = this.options.readable;
    const projectScoped = !["Projects", "Users"].includes(set);
    if (
      project === null &&
      readable &&
      (projectScoped || set === "Projects") &&
      !(filter && namesProjects(filter))
    ) {
      throw new Refusal(
        400,
        `VS403496: The query results include data in one or more projects for which you do not have access. Add one or more projects filters to specify the project(s) you have access to in '${set}' entity.`,
      );
    }
    const select = query.$select?.split(",").map((each) => each.trim());
    for (const property of select ?? []) {
      if (!type.properties.some((each) => each.name === property)) {
        throw bad(`Could not find a property named '${property}' on type '${set}'.`);
      }
    }
    const expand = query.$expand ? /^(\w+)\(\$select=([\w,]+)\)$/.exec(query.$expand) : null;
    if (query.$expand && (!expand || !type.navigation.includes(expand[1] as string))) {
      throw bad(`'${query.$expand}' cannot be expanded.`);
    }
    const offset = this.options.offsetMinutes;
    const names = (entity: Record<string, unknown>) =>
      project === null && set === "Projects" && readable
        ? readable.includes(String(entity.ProjectName))
        : true;

    // A query's rows are kept while its pages are read, rather than made again for each page.
    const pagingKey = JSON.stringify([set, project, pageSize, { ...query, $skiptoken: null }]);
    const kept = query.$skiptoken ? this.#paging.get(pagingKey) : undefined;
    let rows: Record<string, unknown>[] = kept ?? [];
    if (kept) {
      // The pages of a query already made.
    } else if (apply) {
      const groups = new Map<string, Record<string, unknown>>();
      for (const entity of this.organization.entities(set, project, offset)) {
        if (apply.filter && !test(apply.filter, entity, known)) continue;
        const values = apply.groups.map((group) => valueAt(entity, group));
        const key = JSON.stringify(values);
        let row = groups.get(key);
        if (!row) {
          row = { Count: 0 };
          for (const [n, group] of apply.groups.entries()) {
            const [first, second] = group.split("/") as [string, string | undefined];
            if (second === undefined) row[first] = values[n];
            else
              row[first] = {
                ...((row[first] as Record<string, unknown>) ?? {}),
                [second]: values[n],
              };
          }
          groups.set(key, row);
        }
        row.Count = (row.Count as number) + Number(entity["@weight"] ?? 1);
      }
      rows = [...groups.values()];
    } else {
      for (const entity of this.organization.entities(set, project, offset)) {
        if (filter && !test(filter, entity, known)) continue;
        if (!names(entity)) continue;
        const row: Record<string, unknown> = {};
        const properties = select ?? type.properties.map((each) => each.name);
        for (const property of properties) row[property] = entity[property] ?? null;
        if (expand) {
          const [, navigation, fields] = expand as unknown as [string, string, string];
          const related = entity[navigation];
          row[navigation] = Array.isArray(related)
            ? related.map((each: Record<string, unknown>) =>
                Object.fromEntries(fields.split(",").map((field) => [field, each[field] ?? null])),
              )
            : null;
        }
        rows.push(row);
      }
    }
    const top = query.$top ? Number(query.$top) : Number.POSITIVE_INFINITY;
    const skip = query.$skiptoken ? Number(query.$skiptoken) : 0;
    const limit = Math.min(top, rows.length);
    const end = Math.min(limit, skip + pageSize);
    if (end < limit) this.#paging.set(pagingKey, rows);
    else this.#paging.delete(pagingKey);
    const body: Record<string, unknown> = {
      "@odata.context": `${this.origin}${url.pathname.replace(/[^/]+$/, "")}$metadata#${set}`,
      value: rows.slice(skip, end),
    };
    if (end < limit) {
      const next = new URL(url.toString());
      next.searchParams.set("$skiptoken", String(end));
      body["@odata.nextLink"] = this.nextLinkTo ?? next.toString();
      this.nextLinkTo = null;
    }
    return body;
  }
}

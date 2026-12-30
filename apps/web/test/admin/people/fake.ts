import {
  type ActivityEvent,
  ADMIN_GROUP_ID,
  type AgentSettings,
  type AttributeValue,
  activityRoutes,
  type CollectionNode,
  type ContentGrant,
  checkGrantTables,
  compareSortKeys,
  type DataGrant,
  DataGrantIndex,
  type DataPermissions,
  type DatasourceSummary,
  DEFAULT_AGENT_SETTINGS,
  DEFAULT_INSTANCE_SETTINGS,
  type DeletionAccount,
  EVERYONE_GROUP_ID,
  explainTableAccess,
  type InstanceSettings,
  isNoviError,
  type Me,
  type MissingPlaces,
  NoviError,
  nameSortKey,
  normalizeEmail,
  permissionRoutes,
  type RemovalPreview,
  ROOT_COLLECTION_ID,
  resolveContentLevel,
  resolveSourceAccess,
  type SettingsAdministered,
  settingsForEveryone,
  settingsRoutes,
  type TableMetadata,
  tileAddressIssues,
  toRelationInfo,
} from "@novi/core";
import { uncomputable } from "@novi/query";
import { vi } from "vitest";
import { LIMITS } from "../../files.ts";
import { tableFieldsAnswer, tableListAnswer } from "../../tables.ts";
import { listScope, partOf, readRequest } from "../../wire.ts";
import { type Answer, type Call, field, ok, refuse, table } from "../harness.tsx";

/**
 * Novi's people, groups, permissions, and settings in memory, answering as
 * the server does: the last active administrator cannot leave or be
 * deactivated, a membership a sign-in provider ("Okta") gives cannot be
 * removed, built-in groups cannot be removed, grants, people, and the
 * settings carry a revision that a change must name (any change to a
 * person's groups raises theirs), and a person's access is worked out with the
 * same rules the server uses. Attributes Okta gives (`given`) are refused
 * when a change would alter them, and while single sign-on is required
 * (`ssoRequired`) adding someone makes no invitation and no one-time link is
 * made. Only someone deactivated is removed for good, never oneself, and only
 * at the revision and with the seal the removal's preview gave. Every answer
 * passes the real contracts (the client checks each one).
 */

export const ME_ID = "01a24000-0000-7000-8000-00000000a001";
const PROVIDER_ID = "01a24000-0000-7000-8000-00000000b001";
const NOW = "2026-12-05T10:00:00.000Z";
const LAST_WEEK = "2026-11-28T10:00:00.000Z";

let counter = 500;
function newId(): string {
  counter++;
  return `01a24000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
}

export interface Person {
  id: string;
  email: string;
  name: string;
  active: boolean;
  hasPassword: boolean;
  attributes: Record<string, AttributeValue>;
  lastSignInAt: string | null;
  /** Raised by every change to what an administrator edits, as the server does. */
  revision: number;
  /** Whether they sign in through Okta. */
  throughOkta?: boolean;
  /** The names of the attributes Okta gives them. */
  given?: string[];
  /** False for an address Okta gave without its being verified; true when absent. */
  emailVerified?: boolean;
  /** Whether disconnecting them from Okta would leave no administrator who can sign in. */
  lastWayIn?: boolean;
}

/** Whose personal collection is whose: each person's has an id of its own. */
export const personalCollectionOf = (personId: string) => personId.replace("-8000-", "-9000-");

/** What goes with a person, as the server would find it from what the fake does not keep. */
export interface Theirs {
  items?: Partial<DeletionAccount>;
  /** Other people's tokens limited to their personal collection alone. */
  tokens?: number;
  subscriptions?: RemovalPreview["subscriptions"];
  publicLinks?: RemovalPreview["publicLinks"];
  /** How often any of it changed: the server sees each change in a revision, whatever is counted. */
  changes?: number;
}

interface Group {
  id: string;
  name: string;
  kind: "everyone" | "administrators" | "custom";
  description?: string | null;
  /** Raised by every change of its name or description, as the server does. */
  revision: number;
}

interface MembershipRow {
  groupId: string;
  userId: string;
  source: "person" | "provider";
}

export class FakePeopleNovi {
  people = new Map<string, Person>();
  groups = new Map<string, Group>([
    [EVERYONE_GROUP_ID, { id: EVERYONE_GROUP_ID, name: "Everyone", kind: "everyone", revision: 1 }],
    [
      ADMIN_GROUP_ID,
      { id: ADMIN_GROUP_ID, name: "Administrators", kind: "administrators", revision: 1 },
    ],
  ]);
  memberships: MembershipRow[] = [];
  /** The groups each question of what an invitation gives was asked for, in order. */
  invitationAsks: string[][] = [];
  sources: DatasourceSummary[] = [];
  tables = new Map<string, TableMetadata[]>();
  tableParts: readonly number[] = [];
  dataGrants = new Map<string, { revision: number; grants: DataGrant[] }>();
  /** By table id: why its row policy cannot be applied for the person asked about, as the server says it. */
  policyProblems = new Map<string, string>();
  content: { revision: number; grants: ContentGrant[] } = { revision: 0, grants: [] };
  collections: CollectionNode[] = [
    {
      id: ROOT_COLLECTION_ID,
      name: "Our analytics",
      parentId: null,
      personalOwnerId: null,
      canEdit: true,
      hasChildren: false,
      audience: { kind: "everyone" },
    },
  ];
  settings: InstanceSettings = { ...DEFAULT_INSTANCE_SETTINGS };
  settingsRevision = 0;
  /** The release the server says it is. */
  release = "9.8.7";
  /** What goes with a person removed for good, by their id; nothing where a test says nothing. */
  theirs = new Map<string, Theirs>();
  /** The seals given, by the account each is of. */
  private seals = new Map<string, string>();
  /** What agents may do, with the revision a change of it must name. */
  agents: { revision: number; settings: AgentSettings } = {
    revision: 0,
    settings: { ...DEFAULT_AGENT_SETTINGS },
  };
  /** One-time links made so far. */
  links = 0;
  /** Whether the server lets the administrator open other people's personal collections. */
  opensPersonal = true;
  /** Whether single sign-on is required: no invitations and no one-time links. */
  ssoRequired = false;
  /** What was done, newest first, as the audit log gives it. */
  activity: ActivityEvent[] = [];
  calls: Call[] = [];
  /** Answers the next request to a route instead of the fake, once each. */
  interrupts: { method: string; path: RegExp; answer: () => Answer }[] = [];
  private holds: {
    method: string;
    path: RegExp;
    waiting: (() => void)[];
    afterAbort: boolean;
  }[] = [];

  constructor() {
    this.addPerson({ id: ME_ID, name: "Ana Novak", email: "ana@example.com" }, ["Administrators"]);
  }

  /** Adds a person, in the groups named (made when missing). */
  addPerson(
    person: Partial<Person> & { name: string; email: string },
    groups: string[] = [],
    source: "person" | "provider" = "person",
  ): Person {
    const full: Person = {
      id: person.id ?? newId(),
      active: true,
      hasPassword: true,
      attributes: {},
      lastSignInAt: LAST_WEEK,
      revision: 1,
      ...person,
    };
    this.people.set(full.id, full);
    for (const name of groups) {
      this.memberships.push({ groupId: this.group(name).id, userId: full.id, source });
    }
    return full;
  }

  /** Someone else changes a person, as a save from another window does. */
  changePerson(person: Person, changes: Partial<Omit<Person, "id" | "revision">>): void {
    Object.assign(person, changes);
    person.revision++;
  }

  /** Someone else changes the settings, as a save from another window does. */
  changeSettings(changes: Partial<InstanceSettings>): void {
    this.settings = { ...this.settings, ...changes };
    this.settingsRevision++;
  }

  /** Someone else changes the settings for agents, as a save from another window does. */
  changeAgents(changes: Partial<AgentSettings>): void {
    this.agents = {
      settings: { ...this.agents.settings, ...changes },
      revision: this.agents.revision + 1,
    };
  }

  /** A group by name, made when missing. */
  group(name: string): Group {
    for (const group of this.groups.values()) if (group.name === name) return group;
    const made: Group = { id: newId(), name, kind: "custom", revision: 1 };
    this.groups.set(made.id, made);
    return made;
  }

  /**
   * Adds a data source with tables, and the grants on it. Each table is its
   * name (`schema.name` for one in a schema), then its columns (`name:type`).
   */
  addSource(name: string, tables: string[][], grants: DataGrant[] = []): DatasourceSummary {
    const id = newId();
    const source: DatasourceSummary = {
      id,
      name,
      description: null,
      engine: "sqlite",
      engineName: "SQLite",
      engineAvailable: true,
      timeZone: null,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
      sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: null, progress: null },
      capabilities: null,
      tableCount: tables.length,
    };
    this.sources.push(source);
    this.tables.set(
      id,
      tables.map(([place = "t", ...columns]) => {
        const [schema, tableName] = place.includes(".")
          ? (place.split(".") as [string, string])
          : [null, place];
        return table(
          id,
          tableName,
          columns.map((column) => {
            const [columnName = "c", type = "string"] = column.split(":");
            return field(columnName, {
              displayName: columnName[0]?.toUpperCase() + columnName.slice(1),
              baseType: type as "string",
              databaseType: type === "integer" ? "INTEGER" : "TEXT",
            });
          }),
          { schema, displayName: tableName[0]?.toUpperCase() + tableName.slice(1) },
        );
      }),
    );
    this.dataGrants.set(id, {
      revision: 0,
      grants: grants.map((grant) => ({ ...grant, datasourceId: id })),
    });
    return source;
  }

  /** Refuses a policy with a function its source's engine lacks, as the server does. */
  private checkPolicies(
    sourceId: string,
    grants: readonly DataGrant[],
    tables: ReadonlyMap<string, TableMetadata>,
  ): void {
    const has = this.sources.find((source) => source.id === sourceId)?.functions;
    const supports = has && new Set(has);
    for (const { groupId, scope, rowPolicy } of grants) {
      const table = scope.kind === "table" ? tables.get(scope.tableId) : undefined;
      if (!table || !rowPolicy) continue;
      const problem = uncomputable(rowPolicy, toRelationInfo(table), { supports });
      if (problem !== undefined) {
        throw new NoviError(
          "invalid-request",
          `The row policy of ${this.groups.get(groupId)?.name} on ${table.displayName} cannot be saved: ${problem} Change that condition or remove it, then save again.`,
        );
      }
    }
  }

  tableId(sourceId: string, name: string): string {
    const found = this.tables.get(sourceId)?.find((each) => each.name === name);
    if (!found) throw new Error(`No table ${name}`);
    return found.id;
  }

  /**
   * Holds the answers to a route until a test sends them, so they can come
   * late and out of order. The fake acts on each request when it arrives,
   * as the server does; only its answer waits. A request whose signal
   * aborts while its answer waits rejects, as fetch does, unless
   * `afterAbort`: then its answer still comes, so a test can show the page
   * throws away an answer to a request it no longer wants.
   */
  hold(method: string, path: RegExp, options: { afterAbort?: boolean } = {}) {
    const hold = {
      method,
      path,
      waiting: [] as (() => void)[],
      afterAbort: options.afterAbort === true,
    };
    this.holds.push(hold);
    return {
      /** How many answers are waiting. */
      count: () => hold.waiting.length,
      /** Sends the waiting answer at `index`, the oldest by default. */
      release: (index = 0) => hold.waiting.splice(index, 1)[0]?.(),
      /** Sends every waiting answer and holds no more. */
      end: () => {
        this.holds = this.holds.filter((each) => each !== hold);
        for (const send of hold.waiting.splice(0)) send();
      },
    };
  }

  /** The calls to one route, by method and path pattern. */
  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((call) => call.method === method && path.test(call.path));
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = readRequest(input, init);
    if (request instanceof Response) return request;
    const { url, method, body } = request;
    this.calls.push({ method, path: url.pathname, query: url.searchParams, body });
    const interrupt = this.interrupts.findIndex(
      (each) => each.method === method && each.path.test(url.pathname),
    );
    const answer =
      interrupt >= 0
        ? (this.interrupts.splice(interrupt, 1)[0]?.answer() ?? ok({}))
        : this.answer(method, url.pathname, body ?? {}, url.searchParams);
    const hold = this.holds.find((each) => each.method === method && each.path.test(url.pathname));
    if (hold) {
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        const send = () => resolve();
        hold.waiting.push(send);
        if (hold.afterAbort) return;
        signal?.addEventListener(
          "abort",
          () => {
            hold.waiting = hold.waiting.filter((each) => each !== send);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  // -- Reading ---------------------------------------------------------------

  private groupIdsOf(userId: string): Set<string> {
    return new Set([
      EVERYONE_GROUP_ID,
      ...this.memberships.filter((row) => row.userId === userId).map((row) => row.groupId),
    ]);
  }

  private isAdmin(userId: string): boolean {
    return this.memberships.some((row) => row.userId === userId && row.groupId === ADMIN_GROUP_ID);
  }

  private activeAdmins(): number {
    return [...this.people.values()].filter((person) => person.active && this.isAdmin(person.id))
      .length;
  }

  private detail(person: Person) {
    const lastAdmin = person.active && this.isAdmin(person.id) && this.activeAdmins() === 1;
    return {
      id: person.id,
      email: person.email,
      emailVerified: person.emailVerified ?? true,
      name: person.name,
      active: person.active,
      hasPassword: person.hasPassword,
      isAdmin: this.isAdmin(person.id),
      attributes: person.attributes,
      revision: person.revision,
      groups: [
        ...new Set(
          this.memberships.filter((row) => row.userId === person.id).map((row) => row.groupId),
        ),
      ].map((groupId) => ({
        id: groupId,
        name: this.groups.get(groupId)?.name ?? "?",
        origins: this.originsOf(groupId, person.id),
      })),
      personalCollectionId: personalCollectionOf(person.id),
      createdAt: LAST_WEEK,
      lastSignInAt: person.lastSignInAt,
      canDeactivate: !lastAdmin,
      identities: person.throughOkta
        ? [{ providerId: PROVIDER_ID, providerName: "Okta", lastSignInAt: person.lastSignInAt }]
        : [],
      providedAttributes: Object.fromEntries(
        (person.given ?? []).map((name) => [
          name,
          { providerId: PROVIDER_ID, providerName: "Okta" },
        ]),
      ),
    };
  }

  /** Where a person's membership of a group comes from, as the server writes it. */
  private originsOf(groupId: string, userId: string) {
    return this.memberships
      .filter((row) => row.groupId === groupId && row.userId === userId)
      .map((row) =>
        row.source === "person"
          ? { kind: "manual" as const }
          : { kind: "provider" as const, providerId: PROVIDER_ID, providerName: "Okta" },
      );
  }

  private groupDetail(group: Group) {
    const active = [...this.people.values()].filter((person) => person.active);
    const memberCount =
      group.kind === "everyone"
        ? active.length
        : new Set(
            this.memberships
              .filter(
                (row) => row.groupId === group.id && this.people.get(row.userId)?.active === true,
              )
              .map((row) => row.userId),
          ).size;
    return {
      id: group.id,
      name: group.name,
      description: group.description ?? null,
      kind: group.kind,
      memberCount,
      canEdit: group.kind === "custom",
      canDelete: group.kind === "custom",
      canManageMembers: group.kind !== "everyone",
      revision: group.revision,
    };
  }

  /** A collection as the tree lists it, saying whether it holds others. */
  private withChildren(node: CollectionNode): CollectionNode {
    return { ...node, hasChildren: this.collections.some((each) => each.parentId === node.id) };
  }

  /** The root and every collection a grant is on, each with the collections above it. */
  private granted() {
    const byId = new Map(this.collections.map((node) => [node.id, node]));
    const ids = new Set([
      ROOT_COLLECTION_ID,
      ...this.content.grants.map((grant) => grant.collectionId),
    ]);
    return [...ids].flatMap((id) => {
      const node = byId.get(id);
      if (!node) return [];
      const path: { id: string; name: string }[] = [];
      for (let up = node.parentId ? byId.get(node.parentId) : undefined; up; ) {
        path.unshift({ id: up.id, name: up.name });
        up = up.parentId ? byId.get(up.parentId) : undefined;
      }
      return [{ id: node.id, name: node.name, path }];
    });
  }

  private groupList() {
    const order = (group: Group) =>
      group.kind === "everyone" ? 0 : group.kind === "custom" ? 2 : 1;
    return [...this.groups.values()]
      .sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name))
      .map((group) => this.groupDetail(group));
  }

  private summaries() {
    return this.groupList().map((group) => ({ id: group.id, name: group.name }));
  }

  private me(): Me {
    const person = this.people.get(ME_ID);
    if (!person) throw new Error("No me");
    return {
      user: {
        id: person.id,
        email: person.email,
        name: person.name,
        attributes: {},
        personalCollectionId: personalCollectionOf(person.id),
        lastSignInAt: null,
      },
      groups: [...this.groupIdsOf(ME_ID)].map((id) => ({
        id,
        name: this.groups.get(id)?.name ?? "?",
      })),
      isAdmin: true,
      can: {
        manageDataSources: true,
        managePeople: true,
        managePermissions: true,
        manageSettings: true,
      },
      delivery: false,
      sessionExpiresAt: "2026-12-12T10:00:00.000Z",
      signIn: { canChangePassword: true, password: true, providers: [], sessionProvider: null },
    };
  }

  /**
   * As the server answers it: the grants with the tables they name (without
   * fields) and the schemas they name, each with its count, and how many
   * tables the source holds in how many schemas; never every table.
   */
  dataPermissions(sourceId: string): DataPermissions {
    const held = this.dataGrants.get(sourceId) ?? { revision: 0, grants: [] };
    const tables = (this.tables.get(sourceId) ?? []).filter((each) => each.active);
    const named = new Set(
      held.grants.flatMap((grant) => (grant.scope.kind === "table" ? [grant.scope.tableId] : [])),
    );
    const schemas = [
      ...new Set(
        held.grants.flatMap((grant) => (grant.scope.kind === "schema" ? [grant.scope.schema] : [])),
      ),
    ].sort();
    return {
      datasourceId: sourceId,
      revision: held.revision,
      groups: this.summaries(),
      grants: held.grants,
      overlaps: this.overlaps(),
      tables: tables
        .filter((each) => named.has(each.id))
        .map(({ fields: _fields, accessKey: _accessKey, ...summary }) => summary),
      schemas: schemas.map((name) => ({
        name,
        tableCount: tables.filter((each) => each.schema === name).length,
      })),
      tableCount: tables.length,
      schemaCount: new Set(tables.flatMap((each) => (each.schema === null ? [] : [each.schema])))
        .size,
    };
  }

  /** Deletes a group, as the server does: its grants go, at another revision of what they were on. */
  removeGroup(id: string): void {
    this.groups.delete(id);
    for (const row of this.memberships) if (row.groupId === id) this.raise(row.userId);
    this.memberships = this.memberships.filter((row) => row.groupId !== id);
    for (const held of [this.content, ...this.dataGrants.values()]) this.dropGrants(held, id);
  }

  /** Takes a deleted group's grants out of a set of them, at another revision where it had any. */
  private dropGrants(held: { revision: number; grants: { groupId: string }[] }, groupId: string) {
    const left = held.grants.filter((grant) => grant.groupId !== groupId);
    if (left.length === held.grants.length) return;
    held.grants = left;
    held.revision++;
  }

  /** As the server refuses grants to groups, or on collections, that are gone: by their ids. */
  private missing(named: MissingPlaces): Answer | null {
    const groups = [...new Set(named.groups)].filter((id) => !this.groups.has(id));
    const { collections } = named;
    if (groups.length + collections.length === 0) return null;
    return refuse(
      400,
      "invalid-request",
      `A grant names a ${groups.length > 0 ? "group" : "collection"} that does not exist.`,
      { missing: { groups, collections } },
    );
  }

  /** As the server lists them: a source's schemas by name, a part at a time, for administrators. */
  private schemas(sourceId: string, query: URLSearchParams | undefined): Answer {
    if (!this.isAdmin(ME_ID)) return refuse(403, "forbidden", "Only administrators can do this.");
    const words = query?.get("q")?.toLowerCase() ?? "";
    const counts = new Map<string, number>();
    for (const each of this.tables.get(sourceId) ?? []) {
      if (!each.active || each.schema === null) continue;
      counts.set(each.schema, (counts.get(each.schema) ?? 0) + 1);
    }
    const listed = [...counts]
      .filter(([name]) => name.toLowerCase().includes(words))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, tableCount]) => ({ name, tableCount }));
    const part = partOf(listed, query, listScope(`schemas/${sourceId}`, query));
    if (!part) return refuse(400, "invalid-request", "This list cannot go on from there.");
    return ok({ schemas: part.items, nextCursor: part.nextCursor });
  }

  /** As the server counts them: for each group that shares someone, those that hold all or some. */
  private overlaps() {
    const members = new Map<string, Set<string>>();
    for (const row of this.memberships) {
      if (row.groupId === ADMIN_GROUP_ID) continue;
      members.set(row.groupId, (members.get(row.groupId) ?? new Set()).add(row.userId));
    }
    const listed = [...members]
      .filter(([id, mine]) =>
        [...members].some(
          ([other, theirs]) => other !== id && [...mine].some((userId) => theirs.has(userId)),
        ),
      )
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return listed.map(([groupId, mine]) => {
      const within: number[] = [];
      const sharing: number[] = [];
      for (const [place, [other, theirs]] of listed.entries()) {
        if (other === groupId) continue;
        const shared = [...mine].filter((userId) => theirs.has(userId)).length;
        if (shared === mine.size) within.push(place);
        else if (shared > 0) sharing.push(place);
      }
      return { groupId, within, sharing };
    });
  }

  private explain(sourceId: string, userId: string): Answer {
    const person = this.people.get(userId);
    if (!person) return refuse(404, "not-found", "There is no such person.");
    const grants = new DataGrantIndex(this.dataGrants.get(sourceId)?.grants ?? []);
    const groupIds = this.groupIdsOf(userId);
    const isAdmin = this.isAdmin(person.id);
    const name = (id: string) => ({ id, name: this.groups.get(id)?.name ?? "?" });
    const tables = (this.tables.get(sourceId) ?? []).map((each) => {
      const base = {
        tableId: each.id,
        schema: each.schema,
        name: each.name,
        displayName: each.displayName,
      };
      if (isAdmin) {
        const admins = [name(ADMIN_GROUP_ID)];
        return {
          ...base,
          level: "query",
          levelBy: admins,
          rows: "all",
          rowsBy: admins,
          problem: null,
        };
      }
      const access = explainTableAccess(grants, groupIds, sourceId, {
        tableId: each.id,
        schema: each.schema,
      });
      const rows = access.level === "none" ? "none" : access.rows === "all" ? "all" : "limited";
      return {
        ...base,
        level: access.level,
        levelBy: access.levelBy.map(name),
        rows,
        rowsBy: access.rowsBy.map(name),
        problem: rows === "limited" ? (this.policyProblems.get(each.id) ?? null) : null,
      };
    });
    return ok({
      user: {
        id: person.id,
        name: person.name,
        email: person.email,
        isAdmin,
        active: person.active,
      },
      groups: [...groupIds].map(name),
      source: isAdmin
        ? { level: "query", native: true }
        : resolveSourceAccess(grants, groupIds, sourceId),
      tables,
    });
  }

  // -- Answering -------------------------------------------------------------

  protected answer(
    method: string,
    path: string,
    body: Record<string, unknown>,
    query?: URLSearchParams,
  ): Answer {
    const route = `${method} ${path}`;
    if (route === "GET /api/v1/auth/status") {
      return ok({
        setupRequired: false,
        signedIn: true,
        siteName: this.settings.siteName,
        methods: [],
      });
    }
    if (route === "GET /api/v1/me") return ok(this.me());
    if (route === "GET /api/v1/users") {
      // By name as the server orders names (`core`'s sort key), then id; `q` in a name, an email, or a group's name.
      const q = query?.get("q")?.toLowerCase();
      const people = [...this.people.values()]
        .map((person) => this.detail(person))
        .filter(
          (user) =>
            q === undefined ||
            [user.name, user.email, ...user.groups.map((group) => group.name)].some((text) =>
              text.toLowerCase().includes(q),
            ),
        )
        .sort(
          (a, b) =>
            compareSortKeys(nameSortKey(a.name), nameSortKey(b.name)) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      const part = partOf(people, query);
      if (!part) return refuse(400, "invalid-request", "This list cannot go on from there.");
      return ok({ users: part.items, nextCursor: part.nextCursor, total: people.length });
    }
    if (route === "GET /api/v1/activity") {
      // As the server does: administrators only, a kind it writes, one person's by who and whom.
      if (!this.isAdmin(ME_ID)) {
        return refuse(403, "forbidden", "Only administrators can see what was done in Novi.");
      }
      const parsed = activityRoutes.list.query?.safeParse(Object.fromEntries(query ?? []));
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      const { person, kind } = parsed.data;
      const events = this.activity.filter(
        (event) =>
          (kind === undefined || event.action === kind) &&
          (person === undefined ||
            [event.actor?.id, event.entity?.id, event.person?.id].includes(person)),
      );
      const part = partOf(events, query);
      if (!part) return refuse(400, "invalid-request", "This list cannot go on from there.");
      return ok({ events: part.items, nextCursor: part.nextCursor });
    }
    if (route === "GET /api/v1/user-attributes") {
      const names = new Set(
        [...this.people.values()].flatMap((person) => Object.keys(this.detail(person).attributes)),
      );
      return ok({ names: [...names].sort() });
    }
    if (route === "POST /api/v1/users") return this.createPerson(body);
    if (route === "GET /api/v1/invitations/access") {
      if (!this.isAdmin(ME_ID))
        return refuse(403, "forbidden", "Only administrators invite people.");
      // As the server decides it: Everyone and the chosen groups, each of which must exist.
      this.invitationAsks.push(query?.getAll("groupIds") ?? []);
      const chosen = (query?.getAll("groupIds") ?? []).filter((id) => id !== EVERYONE_GROUP_ID);
      if (chosen.some((id) => !this.groups.has(id))) {
        return refuse(400, "invalid-request", "One of the chosen groups does not exist.");
      }
      const root = this.collections.find((node) => node.id === ROOT_COLLECTION_ID);
      if (!root) return refuse(404, "not-found", "There is no shared collection.");
      const memberOf = new Set([EVERYONE_GROUP_ID, ...chosen]);
      return ok({
        collection: { id: root.id, name: root.name },
        level: memberOf.has(ADMIN_GROUP_ID)
          ? "edit"
          : resolveContentLevel(this.content.grants, memberOf, [ROOT_COLLECTION_ID]),
      });
    }
    const identity = /^\/api\/v1\/users\/([^/]+)\/identities\/([^/]+)$/.exec(path);
    if (method === "DELETE" && identity?.[1] && identity[2]) {
      const person = this.people.get(identity[1]);
      if (!person) return refuse(404, "not-found", "There is no such person.");
      return this.disconnect(person, identity[2]);
    }
    const user = /^\/api\/v1\/users\/([^/]+)(\/[a-z-]+)?$/.exec(path);
    if (user?.[1]) {
      const person = this.people.get(user[1]);
      if (!person) return refuse(404, "not-found", "There is no such person.");
      if (method === "GET" && !user[2]) return ok(this.detail(person));
      if (method === "PATCH") return this.updatePerson(person, body);
      if (method === "POST" && (user[2] === "/invitation" || user[2] === "/password-reset")) {
        if (person.emailVerified === false) {
          return refuse(
            409,
            "conflict",
            `${person.name}'s address was not verified by the provider that gave it, so it is no one's to sign in with. Set their address first.`,
          );
        }
        if (this.ssoRequired) {
          return refuse(
            409,
            "conflict",
            "Single sign-on is required here, so Novi makes no invitation or reset links.",
          );
        }
        // Each link its own, naming whose it is, so a test can tell them apart.
        this.links++;
        return ok({
          url: `http://novi.test/auth/${user[2] === "/invitation" ? "invitation" : "reset-password"}#token=${tokenFor(person.id, this.links)}`,
          expiresAt: "2026-12-12T10:00:00.000Z",
        });
      }
      if (method === "POST" && user[2] === "/sign-out-everywhere") return ok({ ok: true });
      if (method === "GET" && user[2] === "/remove-preview") return this.removal(person, null);
      if (method === "POST" && user[2] === "/remove") return this.removal(person, body);
    }
    if (route === "GET /api/v1/groups") return ok({ groups: this.groupList() });
    if (route === "POST /api/v1/groups") return this.makeGroup(body);
    const member = /^\/api\/v1\/groups\/([^/]+)\/members\/([^/]+)$/.exec(path);
    if (member?.[1] && member[2]) return this.changeMember(method, member[1], member[2]);
    const group = /^\/api\/v1\/groups\/([^/]+)(\/members)?$/.exec(path);
    if (group?.[1]) {
      const found = this.groups.get(group[1]);
      if (!found) return refuse(404, "not-found", "There is no such group.");
      if (method === "GET" && group[2]) return this.members(found);
      if (method === "PATCH") {
        if (body.revision !== found.revision) {
          return refuse(
            409,
            "conflict",
            `Someone changed ${found.name} while you were editing. Reload it and make your changes again.`,
          );
        }
        if (found.kind !== "custom" && body.name !== undefined)
          return refuse(403, "forbidden", "Built-in groups keep their names.");
        const name = String(body.name ?? found.name);
        const taken = this.nameTaken(name, found);
        if (taken) return taken;
        found.name = name;
        if (body.description !== undefined)
          found.description = (body.description as string | null) || null;
        found.revision++;
        return ok(this.groupDetail(found));
      }
      if (method === "DELETE") {
        if (found.kind !== "custom") {
          return refuse(
            403,
            "forbidden",
            "Everyone and Administrators are built in and cannot be deleted.",
          );
        }
        this.removeGroup(found.id);
        return ok({ ok: true });
      }
    }
    if (route === "GET /api/v1/question-data") return ok({ any: this.sources.length > 0 });
    if (route === "GET /api/v1/datasources") return ok({ datasources: this.sources });
    const tableList = /^\/api\/v1\/datasources\/([^/]+)\/table-list$/.exec(path);
    if (method === "GET" && tableList?.[1]) {
      if (!this.sources.some((s) => s.id === tableList[1]))
        return refuse(404, "not-found", "There is no such data source.");
      return tableListAnswer(
        this.tables.get(tableList[1]) ?? [],
        { method, path, query, body },
        { sizes: this.tableParts },
      );
    }
    const tableFields = /^\/api\/v1\/datasources\/([^/]+)\/tables\/fields$/.exec(path);
    if (method === "POST" && tableFields?.[1]) {
      if (!this.sources.some((s) => s.id === tableFields[1]))
        return refuse(404, "not-found", "There is no such data source.");
      return tableFieldsAnswer(this.tables.get(tableFields[1]) ?? [], body);
    }
    if (route === "GET /api/v1/collections") {
      const ids = new Set(this.collections.map((node) => node.id));
      const tops = this.collections.filter(
        (node) => node.parentId === null || !ids.has(node.parentId),
      );
      return ok({
        collections: tops.map((node) => this.withChildren(node)),
        canAddShared: this.collections.some((node) => node.canEdit && !node.personalOwnerId),
      });
    }
    const personal = /^\/api\/v1\/collections\/([^/]+)(\/items)?$/.exec(path);
    if (method === "GET" && personal?.[1]) {
      const owner = [...this.people.values()].find(
        (person) => personalCollectionOf(person.id) === personal[1],
      );
      // One a person may not see answers as one that does not exist.
      if (!owner || (owner.id !== ME_ID && !this.opensPersonal))
        return refuse(404, "not-found", "There is no such collection.");
      if (personal[2]) return ok({ items: [], nextCursor: null });
      return ok({
        id: personal[1],
        name: `${owner.name}'s personal collection`,
        description: null,
        parentId: null,
        personalOwnerId: owner.id,
        path: [],
        archived: false,
        revision: 1,
        actions: {
          rename: false,
          edit: true,
          move: false,
          trash: false,
          restore: false,
          delete: false,
        },
        audience: { kind: "personal" },
      });
    }
    const children = /^\/api\/v1\/collections\/([^/]+)\/children$/.exec(path);
    if (method === "GET" && children?.[1]) {
      const shown = this.collections
        .filter((node) => node.parentId === children[1])
        .map((node) => this.withChildren(node));
      const part = partOf(shown, query, "children");
      if (!part) return refuse(400, "invalid-request", "This list cannot go on from there.");
      return ok({ collections: part.items, nextCursor: part.nextCursor });
    }
    if (route === "GET /api/v1/permissions/content") {
      return ok({ ...this.content, groups: this.summaries(), collections: this.granted() });
    }
    if (route === "PUT /api/v1/permissions/content") {
      const parsed = permissionRoutes.replaceContent.body?.safeParse(body);
      if (
        !parsed?.success ||
        new Set(parsed.data.grants.map((g) => JSON.stringify([g.groupId, g.collectionId]))).size !==
          parsed.data.grants.length
      )
        return refuse(400, "invalid-request", "Check the collection grants.");
      if (body.revision !== this.content.revision) return this.conflict();
      const there = new Set(this.collections.map((node) => node.id));
      const refused = this.missing({
        groups: parsed.data.grants.map((grant) => grant.groupId),
        collections: parsed.data.grants.flatMap(({ collectionId }) =>
          there.has(collectionId) ? [] : [collectionId],
        ),
      });
      if (refused) return refused;
      this.content = {
        revision: this.content.revision + 1,
        grants: parsed.data.grants,
      };
      return ok({ ...this.content, groups: this.summaries(), collections: this.granted() });
    }
    const explain = /^\/api\/v1\/permissions\/data\/([^/]+)\/people\/([^/]+)$/.exec(path);
    if (method === "GET" && explain?.[1] && explain[2]) return this.explain(explain[1], explain[2]);
    const schemas = /^\/api\/v1\/permissions\/data\/([^/]+)\/schemas$/.exec(path);
    if (method === "GET" && schemas?.[1])
      return this.dataGrants.has(schemas[1])
        ? this.schemas(schemas[1], query)
        : refuse(404, "not-found", "There is no such data source.");
    const data = /^\/api\/v1\/permissions\/data\/([^/]+)$/.exec(path);
    if (data?.[1]) {
      const held = this.dataGrants.get(data[1]);
      if (!held) return refuse(404, "not-found", "There is no such data source.");
      if (method === "GET") return ok(this.dataPermissions(data[1]));
      if (method === "PUT") {
        const parsed = permissionRoutes.replaceData.body?.safeParse(body);
        if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
        const { grants } = parsed.data;
        // Before anything else is said of them: what is wrong may be what someone changed.
        if (body.revision !== held.revision) return this.conflict();
        const scopes = new Set(grants.map((grant) => JSON.stringify([grant.groupId, grant.scope])));
        if (
          scopes.size !== grants.length ||
          grants.some((grant) => grant.datasourceId !== data[1] || grant.groupId === ADMIN_GROUP_ID)
        )
          return refuse(400, "invalid-request", "Check the groups and scopes of the data grants.");
        const refused = this.missing({
          groups: grants.map((grant) => grant.groupId),
          collections: [],
        });
        if (refused) return refused;
        const tables = new Map(this.tables.get(data[1])?.map((table) => [table.id, table]));
        try {
          checkGrantTables(
            data[1],
            grants,
            tables,
            (id) =>
              tables
                .get(id)
                ?.fields.filter((field) => field.active)
                .map((field) => field.name) ?? [],
          );
          this.checkPolicies(data[1], grants, tables);
        } catch (error) {
          if (!isNoviError(error)) throw error;
          return refuse(error.status, error.code, error.message);
        }
        this.dataGrants.set(data[1], {
          revision: held.revision + 1,
          grants,
        });
        return ok(this.dataPermissions(data[1]));
      }
    }
    if (route === "GET /api/v1/settings") {
      return ok(settingsForEveryone(this.administered()));
    }
    // As the server does: every one of them is an administrator's to read.
    if (route === "GET /api/v1/settings/all") {
      return this.isAdmin(ME_ID)
        ? ok(this.administered())
        : refuse(403, "forbidden", "Only administrators can do this.");
    }
    if (route === "GET /api/v1/settings/release") {
      if (!this.isAdmin(ME_ID)) return refuse(403, "forbidden", "Only administrators can do this.");
      return ok({ release: this.release });
    }
    if (route === "PATCH /api/v1/settings") {
      // As the server does: what the contract refuses is refused before the revision is read.
      const parsed = settingsRoutes.update.body?.safeParse(body);
      if (!parsed?.success) {
        return refuse(400, "invalid-request", "The request is not valid.", {
          issues: parsed?.error.issues.map((issue) => ({
            path: ["body", ...issue.path].join("."),
            message: issue.message,
          })),
        });
      }
      const { revision, ...changes } = parsed.data;
      if (changes.baseMap) {
        const issues = tileAddressIssues(changes.baseMap, [new URL(location.href)], []).map(
          ({ field, message }) => ({ path: `body.baseMap.${field}`, message }),
        );
        if (issues[0]) return refuse(400, "invalid-request", issues[0].message, { issues });
      }
      if (revision !== this.settingsRevision) {
        return refuse(
          409,
          "conflict",
          "Someone changed the settings while you were editing. Reload them and make your changes again.",
        );
      }
      this.changeSettings(changes as Partial<InstanceSettings>);
      return ok(this.administered());
    }
    if (route === "GET /api/v1/agents/settings") return ok({ ...this.agents, signingIn: false });
    if (route === "GET /api/v1/agents/tokens") return ok({ tokens: [], nextCursor: null });
    if (route === "PUT /api/v1/agents/settings") {
      if (body.revision !== this.agents.revision) {
        return refuse(409, "conflict", "Someone changed the settings while you were editing.");
      }
      this.agents = {
        revision: this.agents.revision + 1,
        settings: body.settings as AgentSettings,
      };
      return ok({ ...this.agents, signingIn: false });
    }
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  /**
   * Removing a person for good, and its account when nothing is
   * `confirmed`, in the server's order and words: who may be removed, then
   * whether what was confirmed is what is there now, then their items.
   */
  private removal(person: Person, confirmed: Record<string, unknown> | null): Answer {
    if (person.id === ME_ID) {
      return refuse(
        403,
        "forbidden",
        "You cannot remove yourself. Ask another administrator to do it.",
      );
    }
    if (person.active) {
      return refuse(
        409,
        "conflict",
        `${person.name} can still sign in. Deactivate them before removing them for good.`,
      );
    }
    const none = { count: 0, named: [] };
    const theirs = this.theirs.get(person.id);
    const account: Omit<RemovalPreview, "revision" | "seal"> = {
      items: {
        inside: { collections: 0, dashboards: 0, questions: 0 },
        leftOff: 0,
        dashboards: none,
        cards: 0,
        subscriptions: none,
        publicLinks: none,
        drafts: none,
        tokens: 0,
        versions: 0,
        results: 0,
        heldBy: { questions: none, publicLinks: none },
        ...theirs?.items,
      },
      subscriptions: theirs?.subscriptions ?? none,
      publicLinks: theirs?.publicLinks ?? none,
      tokens: theirs?.tokens ?? 0,
    };
    // How many versions and results are kept is not sealed: both are thinned by themselves.
    const sealed = JSON.stringify([
      person.id,
      person.revision,
      theirs?.changes ?? 0,
      { ...account, items: { ...account.items, versions: 0, results: 0 } },
    ]);
    const seal = this.seals.get(sealed) ?? `seal-${this.seals.size + 1}`;
    this.seals.set(sealed, seal);
    if (!confirmed) return ok({ ...account, revision: person.revision, seal });
    if (confirmed.revision !== person.revision || confirmed.seal !== seal) {
      return refuse(
        409,
        "conflict",
        `${person.name} or what is theirs changed since you looked, so nobody was removed. Look at it again.`,
      );
    }
    const items = confirmed.items as { do: string; collectionId?: string };
    const { heldBy } = account.items;
    if (items.do === "delete" && heldBy.questions.count + heldBy.publicLinks.count > 0) {
      return refuse(
        409,
        "conflict",
        `What is in ${person.name}'s personal collection cannot be deleted: something is built on it.`,
      );
    }
    if (
      items.do === "move" &&
      !this.collections.some((node) => node.id === items.collectionId && node.canEdit)
    ) {
      return refuse(
        404,
        "not-found",
        "There is no such collection, or you do not have access to it.",
      );
    }
    this.people.delete(person.id);
    this.memberships = this.memberships.filter((row) => row.userId !== person.id);
    return ok({ ok: true });
  }

  private administered(): SettingsAdministered {
    return { ...this.settings, revision: this.settingsRevision, limits: LIMITS };
  }

  private conflict(): Answer {
    return refuse(
      409,
      "conflict",
      "Someone changed these permissions while you were editing. Reload them and make your changes again.",
    );
  }

  private createPerson(body: Record<string, unknown>): Answer {
    const email = String(body.email).toLowerCase();
    if ([...this.people.values()].some((person) => person.email === email)) {
      return refuse(409, "conflict", `Someone with the email ${email} already exists.`);
    }
    const person = this.addPerson({
      name: String(body.name),
      email,
      hasPassword: false,
      lastSignInAt: null,
      attributes: (body.attributes as Person["attributes"] | undefined) ?? {},
    });
    for (const groupId of (body.groupIds as string[] | undefined) ?? []) {
      this.memberships.push({ groupId, userId: person.id, source: "person" });
    }
    return ok({
      user: this.detail(person),
      invitation: this.ssoRequired
        ? null
        : {
            url: `http://novi.test/auth/invitation#token=${tokenFor(person.id, ++this.links)}`,
            expiresAt: "2026-12-12T10:00:00.000Z",
          },
    });
  }

  private updatePerson(person: Person, body: Record<string, unknown>): Answer {
    if (body.revision !== person.revision) {
      return refuse(
        409,
        "conflict",
        `Someone changed ${person.name} while you were editing. Reload them and make your changes again.`,
      );
    }
    if (body.active === false && this.isAdmin(person.id) && this.activeAdmins() === 1) {
      return refuse(409, "conflict", `${person.name} is the last active administrator.`);
    }
    const groupIds = body.groupIds as string[] | undefined;
    if (groupIds !== undefined) {
      if (groupIds.includes(EVERYONE_GROUP_ID) || groupIds.some((id) => !this.groups.has(id))) {
        return refuse(400, "invalid-request", "One of the chosen groups does not exist.");
      }
      const leavesAdmin =
        !groupIds.includes(ADMIN_GROUP_ID) &&
        !this.memberships.some(
          (row) =>
            row.userId === person.id && row.groupId === ADMIN_GROUP_ID && row.source === "provider",
        );
      if (leavesAdmin && this.isAdmin(person.id) && this.activeAdmins() === 1) {
        return refuse(409, "conflict", `${person.name} is the last active administrator.`);
      }
    }
    if (body.attributes !== undefined) {
      const after = body.attributes as Person["attributes"];
      for (const name of person.given ?? []) {
        if (!(name in person.attributes)) continue;
        if (JSON.stringify(person.attributes[name]) !== JSON.stringify(after[name])) {
          return refuse(
            400,
            "invalid-request",
            `Okta gives the attribute ${name}; it changes when they sign in through it, not here.`,
          );
        }
      }
    }
    // Checked first, then done whole, as one transaction is.
    if (typeof body.name === "string") person.name = body.name;
    // An address an administrator sets is verified.
    if (typeof body.email === "string") {
      person.email = normalizeEmail(body.email);
      person.emailVerified = true;
    }
    if (body.attributes !== undefined) person.attributes = body.attributes as Person["attributes"];
    if (typeof body.active === "boolean") person.active = body.active;
    if (groupIds !== undefined) {
      this.memberships = [
        ...this.memberships.filter((row) => !(row.userId === person.id && row.source === "person")),
        ...[...new Set(groupIds)].map((groupId) => ({
          groupId,
          userId: person.id,
          source: "person" as const,
        })),
      ];
    }
    person.revision++;
    return ok(this.detail(person));
  }

  /**
   * Disconnects a person from Okta as the server does: their identity, the
   * groups and attributes it gave them, refused when no administrator who
   * can sign in would be left.
   */
  private disconnect(person: Person, providerId: string): Answer {
    if (providerId !== PROVIDER_ID || !person.throughOkta) {
      return refuse(404, "not-found", `${person.name} does not sign in through that provider.`);
    }
    if (person.lastWayIn) {
      return refuse(
        409,
        "conflict",
        `Disconnecting ${person.name} from Okta would leave Novi with no administrator who can sign in. First make someone who signs in another way (with a password, or through another provider) an administrator.`,
      );
    }
    person.throughOkta = false;
    const attributes = { ...person.attributes };
    for (const name of person.given ?? []) delete attributes[name];
    person.attributes = attributes;
    person.given = [];
    this.memberships = this.memberships.filter(
      (row) => !(row.userId === person.id && row.source === "provider"),
    );
    person.revision++;
    return ok(this.detail(person));
  }

  /** Raises a person's revision, as a change to their groups does on the server. */
  private raise(userId: string): void {
    const person = this.people.get(userId);
    if (person) person.revision++;
  }

  private makeGroup(body: Record<string, unknown>): Answer {
    const name = String(body.name);
    const taken = this.nameTaken(name);
    if (taken) return taken;
    const made = this.group(name);
    made.description = (body.description as string | null | undefined) || null;
    return ok(this.groupDetail(made));
  }

  /** Refuses a name another group has, ignoring case. */
  private nameTaken(name: string, but?: Group): Answer | null {
    const has = [...this.groups.values()].some(
      (group) => group !== but && group.name.toLowerCase() === name.toLowerCase(),
    );
    return has ? refuse(409, "conflict", `A group named "${name}" already exists.`) : null;
  }

  private members(group: Group): Answer {
    if (group.kind === "everyone") return ok({ members: [] });
    const userIds = [
      ...new Set(
        this.memberships.filter((row) => row.groupId === group.id).map((row) => row.userId),
      ),
    ];
    const admins = this.activeAdmins();
    return ok({
      members: userIds.flatMap((userId) => {
        const person = this.people.get(userId);
        if (!person) return [];
        const origins = this.originsOf(group.id, userId);
        const manual = origins.some((origin) => origin.kind === "manual");
        return [
          {
            user: {
              id: person.id,
              name: person.name,
              email: person.email,
              emailVerified: person.emailVerified ?? true,
              active: person.active,
            },
            origins,
            addedBy: manual ? { id: ME_ID, name: "Ana Novak" } : null,
            addedAt: LAST_WEEK,
            canRemove: manual && !(group.id === ADMIN_GROUP_ID && person.active && admins === 1),
          },
        ];
      }),
    });
  }

  private changeMember(method: string, groupId: string, userId: string): Answer {
    if (!this.groups.has(groupId)) return refuse(404, "not-found", "There is no such group.");
    if (method === "PUT") {
      const exists = this.memberships.some(
        (row) => row.groupId === groupId && row.userId === userId && row.source === "person",
      );
      if (!exists) {
        this.memberships.push({ groupId, userId, source: "person" });
        this.raise(userId);
      }
      return ok({ ok: true });
    }
    if (method === "DELETE") {
      const manual = this.memberships.some(
        (row) => row.groupId === groupId && row.userId === userId && row.source === "person",
      );
      if (
        !manual &&
        this.memberships.some((row) => row.groupId === groupId && row.userId === userId)
      ) {
        return refuse(
          409,
          "conflict",
          "A sign-in provider gives this membership. Change it there.",
        );
      }
      if (groupId === ADMIN_GROUP_ID && this.activeAdmins() === 1 && this.isAdmin(userId)) {
        return refuse(
          400,
          "invalid-request",
          "The last active administrator cannot leave Administrators.",
        );
      }
      if (manual) this.raise(userId);
      this.memberships = this.memberships.filter(
        (row) => !(row.groupId === groupId && row.userId === userId && row.source === "person"),
      );
      return ok({ ok: true });
    }
    return refuse(404, "not-found", "No such route.");
  }
}

/** A one-time link's token: the person's id and the link's number, 32 characters. */
export function tokenFor(userId: string, link: number): string {
  return `${userId.replaceAll("-", "").slice(-24)}l${String(link).padStart(7, "0")}`;
}

/** A collection under the top one. */
export function collection(
  id: string,
  name: string,
  parentId = ROOT_COLLECTION_ID,
): CollectionNode {
  return {
    id,
    name,
    parentId,
    personalOwnerId: null,
    canEdit: true,
    hasChildren: false,
    audience: { kind: "everyone" },
  };
}

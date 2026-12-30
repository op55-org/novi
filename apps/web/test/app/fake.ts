import {
  type AccessToken,
  type AgentScope,
  type AppKind,
  AUDIENCE_NAMES,
  authRoutes,
  type ChannelSettings,
  type Collection,
  type CollectionAudience,
  type CollectionNode,
  type ContentActions,
  canSendPassword,
  compareSortKeys,
  completeScopes,
  connectRoutes,
  type Dashboard,
  type DataAudience,
  type DatasourceSummary,
  DEFAULT_INSTANCE_SETTINGS,
  type DeletionAccount,
  type DraftSummary,
  HOME_DASHBOARDS,
  HOME_RECENT,
  type Home,
  type Item,
  isThisComputer,
  type Me,
  meRoutes,
  nameSortKey,
  type OpenedItem,
  type Place,
  type ProviderShape,
  type Question,
  ROOT_COLLECTION_ID,
  SIGN_IN_AGAIN,
  safeReturnPath,
  settingsForEveryone,
  type TokenPolicy,
  type TrashedItem,
  tokenRoutes,
} from "@novi/core";
import { LIMITS } from "../files.ts";
import { tableSearchAnswer } from "../tables.ts";
import { type Answer, type Call, messageOf, ok, partOf, refuse, Wire } from "../wire.ts";
import { FakeReports } from "./report-fake.ts";

/**
 * Novi's sign-in, account, and content in memory, as one browser sees it:
 * one session cookie, shared by every tab. It answers as the server does:
 * routes that need a session refuse without one; a collection is seen and
 * changed by the nearest grant on its path; personal collections are their
 * owner's; moving, trashing, and deleting a collection needs `edit` on it
 * and on the collection it is in; the root and personal collections stay in
 * place. Only what was put in the trash is deleted for good, only at the
 * revision and with the seal its preview gave, and not while something
 * that stays needs it.
 * Sign-in through a provider starts only at one that is on, keeps where to
 * return only when it is a path of this site, and is limited per address;
 * one that checks a name and a password answers a wrong name as it does a
 * wrong password, and refuses an empty one unasked; one that reads who a
 * request is from signs them in as the page first asks who is signed in,
 * unless they signed out here since, and is offered only to a request that
 * says so;
 * while single sign-on is required, the password form is not offered and
 * password sign-in is refused. Making a token asks for the person's
 * password when they may sign in with one, and otherwise for a recent
 * sign-in; signing out everywhere and changing a password revoke the
 * person's tokens unless told not to. An app's request to connect
 * (`addAppRequest`) is answered as the server answers it: one that is not
 * known is refused, a ticket is good in the session it was made for, for
 * half an hour, for what its page showed, and allows once; what was not
 * offered is refused, and allowing asks for the proof making a token asks
 * for. The page is told of the connection its person has with the app; what
 * they allow ends that one, and a page that did not show the one there is,
 * is out of date. The app is taken to trade its code at once. A token keeps the scopes, limits, and lifetime chosen. Every answer passes the real
 * contracts (the client checks each one).
 */

const NOW = "2026-12-05T10:00:00.000Z";
const SOURCE_ID = "01a24000-0000-7000-8000-0000000d0001";

let counter = 0;
/** A fresh id in the shape the server makes. */
export function newId(): string {
  counter++;
  return `01a24000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
}

type Level = "none" | "view" | "edit";

const RANK: Record<Level, number> = { none: 0, view: 1, edit: 2 };

/** Who an everyone grant is held for in `grants`: every person has it besides their own. */
const EVERYONE = "everyone";

export interface Person {
  id: string;
  name: string;
  email: string;
  password: string;
  isAdmin: boolean;
  personalCollectionId: string;
}

interface StoredCollection {
  id: string;
  name: string;
  description: string | null;
  parentId: string | null;
  ownerId: string | null;
  archived: boolean;
  /** When it was put in the trash; when it was last changed, where a test does not say. */
  archivedAt?: string;
  updatedAt: string;
  revision: number;
}

interface StoredThing {
  type: "question" | "dashboard";
  id: string;
  name: string;
  /** What lists say of it, where a test says. */
  description?: string;
  collectionId: string;
  /** Who made it, where a test says; a person may make private only what they made. */
  createdBy: string | null;
  archived: boolean;
  /** When it was put in the trash; when it was last changed, where a test does not say. */
  archivedAt?: string;
  updatedAt: string;
  revision: number;
}

/** An app's request to connect, as the server would find it behind the address it came with. */
export interface AppRequest {
  /** Which app it is, whatever it calls itself: what its connections are found by. */
  clientId: string;
  app: { name: string; kind: AppKind; address: string | null };
  /** The address the answer goes to. */
  sendTo: string;
  /** What the app may be offered: what it asked for, as far as it can be given. */
  scopes: AgentScope[];
  /** What is wrong with the request, where its app may be told; null for one that can be answered. */
  wrong: string | null;
}

/** What a person chose for a token, or for an app. */
interface Chosen {
  scopes: AgentScope[];
  dataSourceIds?: string[] | null | undefined;
  collectionIds?: string[] | null | undefined;
  expiresInDays?: number | undefined;
}

const DAY_MS = 24 * 60 * 60_000;

/** How long a question may be looked at, as on the server. */
export const TICKET_MS = 30 * 60_000;

/** What a page shows of a request, which an answer to it is held to. */
const shownOf = (asked: AppRequest) => JSON.stringify([asked.app.name, asked.sendTo, asked.scopes]);

/** The server's refusal of an answer to a page that no longer shows what it would do. */
const outOfDate = () =>
  refuse(
    409,
    "conflict",
    "This page is out of date: what the app asks for or has already changed since, or the page was open too long. Reload it, or start again from the app.",
  );

const NONE: ContentActions = {
  rename: false,
  edit: false,
  move: false,
  trash: false,
  restore: false,
  delete: false,
};

/** The item as the trash lists it. */
const trashed = (item: Item, row: StoredCollection | StoredThing): TrashedItem => ({
  ...item,
  archivedAt: row.archivedAt ?? row.updatedAt,
});

export class FakeBrowserNovi {
  people = new Map<string, Person>();
  collections = new Map<string, StoredCollection>([
    [
      ROOT_COLLECTION_ID,
      {
        id: ROOT_COLLECTION_ID,
        name: "Our analytics",
        description: null,
        parentId: null,
        ownerId: null,
        archived: false,
        updatedAt: NOW,
        revision: 1,
      },
    ],
  ]);
  things = new Map<string, StoredThing>();
  /** Data sources that hold no table, nor a saved question, to build on. */
  empty = new Set<string>();
  /**
   * Who of those who can open a question or dashboard (by id) in a
   * collection (by id) can see its data, keyed `"<thing> <collection>"`,
   * as the server would decide it from data grants, which the fake does
   * not keep; absent where everyone who can open it can.
   */
  dataSeen = new Map<string, DataAudience>();
  /**
   * What goes with a thing deleted for good and what holds it, by its id,
   * as the server would find it from what the fake does not keep; what a
   * collection holds is counted from the fake's own.
   */
  dependents = new Map<string, Partial<Omit<DeletionAccount, "inside">> & { changes?: number }>();
  /** How many days the trash keeps things for, as the settings say it. */
  trashKeptDays: number | null = null;
  /** The seals given, by the account each is of. */
  private seals = new Map<string, string>();
  /** Content grants: a collection's id, then each person's level there. */
  grants = new Map<string, Map<string, Level>>();
  reports = new FakeReports(this);
  /** The channels an administrator sets up, as the server describes them. */
  channels: ChannelSettings[] = [];
  /** Whose the browser's session cookie is; null when no one is signed in. Set, it begins a session. */
  get signedIn(): string | null {
    return this.session?.personId ?? null;
  }
  set signedIn(personId: string | null) {
    this.session = personId === null ? null : { id: newId(), personId };
  }
  private session: { id: string; personId: string } | null = null;
  /** The server's clock, in milliseconds. */
  private clock = Date.parse(NOW);
  /** The questions and dashboards each person opened, newest first, with when. */
  private readonly recents = new Map<string, { id: string; at: string }[]>();
  /** The data source an installation came with, when it still has it. */
  sampleId: string | null = null;
  /** The sign-in providers, by name; one without a shape is redirected to. */
  providers: { id: string; name: string; enabled: boolean; shape?: ProviderShape }[] = [];
  /** Who signs in with which name and password at the providers that check them. */
  directory = new Map<string, { password: string; personId: string; mustChange?: boolean }>();
  /** How many more wrong names and passwords this address may give before it is refused for a while. */
  guessesLeft = Number.POSITIVE_INFINITY;
  /** Who this browser's requests say they are from, as a proxy adds it; null for no one. */
  carried: string | null = null;
  /** Why whoever the requests are from is not signed in, in the server's words, when they are not. */
  carriedRefused: string | null = null;
  /**
   * Whether only the requests of signing in say who they are from: the
   * session they begin ends at any other request, as the server ends one.
   */
  carriedAtFirstOnly = false;
  /** Whether the person signed out in this browser since they last went on. */
  signedOutHere = false;
  /** Invitation and password reset links not used yet, by token: whom each is for. */
  links = new Map<string, { kind: "invitation" | "password-reset"; personId: string }>();
  /** The setup link's token, until the first administrator is made with it; null once Novi is set up. */
  setupToken: string | null = null;
  /** What the server calls its own email and password among the ways to sign in. */
  ownMethod = { id: "password", name: "Password" };
  /** Whether single sign-on is required: the sign-in page offers providers only. */
  ssoRequired = false;
  /** Sign-ins begun through a provider, oldest first: whose, and where they return to. */
  starts: { providerId: string; returnTo: string }[] = [];
  /** How many more starts this address may make before it is refused for a while. */
  startsLeft = Number.POSITIVE_INFINITY;
  /** How each person signs in, where it is not their password alone. */
  signInWays = new Map<string, Me["signIn"]>();
  /** Every person's tokens for agents, oldest first, with whose each is and which app holds it. */
  tokens: { ownerId: string; clientId: string | null; token: AccessToken }[] = [];
  /** Every person's drafts from agents that may still be opened, oldest first, with whose each is. */
  drafts: { ownerId: string; draft: DraftSummary }[] = [];
  /** What the administrator chose for tokens. */
  tokenPolicy: TokenPolicy = {
    enabled: true,
    results: "rows",
    tokenDefaultDays: 30,
    tokenMaxDays: 90,
    signingIn: true,
  };
  /** Apps' requests to connect, by what the page's address carries of each. */
  appRequests = new Map<string, AppRequest>();
  /**
   * Tickets given out: for which request and session, what was shown, the
   * connection among it, until when, and whether one was allowed.
   */
  tickets = new Map<
    string,
    {
      request: string;
      sessionId: string;
      shown: string;
      connected: string | null;
      until: number;
      used: boolean;
    }
  >();
  /** The data sources everyone may use. */
  sources: DatasourceSummary[] = [];
  /** Whether the browser's session began recently enough to vouch for its person. */
  signedInRecently = true;
  /** Passwords refused as among the most used, as the server's list refuses them. */
  commonPasswords = new Set(["baseball", "football", "qwertyuiop"]);
  readonly wire = new Wire((call) => this.answer(call));
  readonly fetch = this.wire.fetch;

  /** Adds a person with their personal collection. */
  addPerson(name: string, options: { isAdmin?: boolean; password?: string } = {}): Person {
    const id = newId();
    const personal = newId();
    this.collections.set(personal, {
      id: personal,
      name: `${name}'s personal collection`,
      description: null,
      parentId: null,
      ownerId: id,
      archived: false,
      updatedAt: NOW,
      revision: 1,
    });
    const person: Person = {
      id,
      name,
      email: `${name.toLowerCase()}@example.com`,
      password: options.password ?? "correct horse",
      isAdmin: options.isAdmin ?? false,
      personalCollectionId: personal,
    };
    this.people.set(id, person);
    return person;
  }

  /** Moves the server's clock on. */
  pass(ms: number): void {
    this.clock += ms;
  }

  /**
   * Adds an app's request to connect and returns the address of the page
   * that asks: `/connect?request=…`. An app a document describes is the one
   * at its address; any other is one of its own, unless `clientId` says which.
   */
  addAppRequest(options: Partial<AppRequest> = {}): string {
    const request = `r.${Buffer.from(newId()).toString("base64url")}`;
    const app: AppRequest["app"] = options.app ?? {
      name: "Claude",
      kind: "document",
      address: "https://claude.example/client.json",
    };
    this.appRequests.set(request, {
      clientId: app.address ?? newId(),
      app,
      sendTo: "https://claude.example/callback",
      scopes: ["content:read", "data:read", "data:sql", "drafts:write", "content:publish"],
      wrong: null,
      ...options,
    });
    return `/connect?request=${request}`;
  }

  /**
   * Adds a token of `person`'s, live unless said otherwise; an app's when it
   * names one, found again by `clientId`, or by its address where it has one.
   */
  addToken(
    person: Person,
    name: string,
    {
      revoked,
      clientId,
      ...held
    }: { revoked?: boolean; clientId?: string } & Partial<AccessToken> = {},
  ): AccessToken {
    const token: AccessToken = {
      id: newId(),
      name,
      app: null,
      scopes: ["content:read"],
      dataSources: null,
      collections: null,
      createdAt: "2026-11-20T09:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastUsedAt: null,
      lastClient: null,
      revokedAt: revoked ? NOW : null,
      ...held,
    };
    const app = clientId ?? token.app?.address ?? (token.app === null ? null : newId());
    this.tokens.push({ ownerId: person.id, clientId: app, token });
    return token;
  }

  /** The connection `person` has with an app now. */
  private connectionOf(person: Person, clientId: string) {
    return this.tokens.find(
      ({ ownerId, clientId: app, token }) =>
        ownerId === person.id &&
        app === clientId &&
        token.revokedAt === null &&
        Date.parse(token.expiresAt) > this.clock,
    );
  }

  /** Adds a draft an agent saved for `person`, made after every one before. */
  addDraft(person: Person, name: string, replaces: DraftSummary["replaces"] = null): DraftSummary {
    const made = Date.parse("2026-12-01T09:00:00.000Z") + this.drafts.length * 60_000;
    const draft: DraftSummary = {
      id: newId(),
      kind: "question",
      name,
      replaces,
      createdAt: new Date(made).toISOString(),
      expiresAt: new Date(made + 30 * 24 * 60 * 60_000).toISOString(),
    };
    this.drafts.push({ ownerId: person.id, draft });
    return draft;
  }

  /** `person`'s tokens that still let an agent in. */
  liveTokens(person: Person): AccessToken[] {
    return this.tokens
      .filter((each) => each.ownerId === person.id && each.token.revokedAt === null)
      .map((each) => each.token);
  }

  /** The server's refusal of a password among the most used, at `field`; null for another. */
  private refuseCommon(password: string, field: string): Answer | null {
    if (!this.commonPasswords.has(password.normalize("NFC"))) return null;
    const message =
      "This password is one of the most used, so it is among the first anyone would try.";
    return refuse(400, "invalid-request", message, {
      issues: [{ path: `body.${field}`, message }],
    });
  }

  /** As the server does: the password from someone who may sign in with one, else a recent sign-in. */
  private refuseUnproved(
    person: Person,
    password: string | undefined,
    doing: string,
  ): Answer | null {
    if (this.me(person).signIn.password) {
      if (password === undefined) {
        return refuse(400, "invalid-request", "Enter your password.", {
          issues: [{ path: "body.password", message: "Enter your password." }],
        });
      }
      return password === person.password
        ? null
        : refuse(403, "forbidden", "That password is not right.", { field: "password" });
    }
    return this.signedInRecently
      ? null
      : refuse(
          403,
          "forbidden",
          `Sign in again to ${doing}: it needs a sign-in in the last ten minutes, to know it is you.`,
          { reason: SIGN_IN_AGAIN },
        );
  }

  private readAppRequest(person: Person, request: string): Answer {
    if (!this.tokenPolicy.enabled) return refuse(404, "not-found", "There is no such page.");
    const asked = this.appRequests.get(request);
    if (!asked) {
      return refuse(404, "not-found", "Novi does not know the app that sent you here.");
    }
    const sendTo = {
      host: new URL(asked.sendTo).host,
      address: asked.sendTo,
      thisComputer: isThisComputer(asked.sendTo),
    };
    if (asked.wrong !== null) {
      return ok({
        state: "refused",
        app: asked.app.name,
        message: asked.wrong,
        sendTo,
        location: `${asked.sendTo}?error=invalid_request`,
      });
    }
    const connected = this.connectionOf(person, asked.clientId)?.token ?? null;
    const ticket = `ticket-${newId()}`;
    this.tickets.set(ticket, {
      request,
      sessionId: this.session?.id ?? "",
      shown: shownOf(asked),
      connected: connected?.id ?? null,
      until: this.clock + TICKET_MS,
      used: false,
    });
    return ok({
      state: "ask",
      ticket,
      app: asked.app,
      sendTo,
      scopes: asked.scopes,
      connected,
      policy: this.tokenPolicy,
    });
  }

  private answerAppRequest(
    person: Person,
    answer: { ticket: string; allow: (Chosen & { password?: string | undefined }) | null },
  ): Answer {
    if (!this.tokenPolicy.enabled) return refuse(404, "not-found", "There is no such page.");
    const ticket = this.tickets.get(answer.ticket);
    const asked = ticket && this.appRequests.get(ticket.request);
    if (
      !ticket ||
      !asked ||
      ticket.sessionId !== this.session?.id ||
      ticket.until <= this.clock ||
      ticket.shown !== shownOf(asked)
    ) {
      return outOfDate();
    }
    const { allow } = answer;
    if (allow === null) return ok({ location: `${asked.sendTo}?error=access_denied` });
    const held = this.held(person, allow);
    if (held === null || allow.scopes.some((scope) => !asked.scopes.includes(scope))) {
      return refuse(400, "invalid-request", "That was not offered.", {
        issues: [{ path: "body.allow.scopes", message: "Not offered." }],
      });
    }
    const unproved = this.refuseUnproved(person, allow.password, "connect an app");
    if (unproved) return unproved;
    const earlier = this.connectionOf(person, asked.clientId);
    if (earlier && earlier.token.id !== ticket.connected) return outOfDate();
    if (ticket.used) return refuse(409, "conflict", "You have answered this already.");
    ticket.used = true;
    if (earlier) {
      earlier.token = { ...earlier.token, revokedAt: new Date(this.clock).toISOString() };
    }
    this.addToken(person, asked.app.name, {
      ...held,
      clientId: asked.clientId,
      app: {
        kind: asked.app.kind,
        address: asked.app.address,
        sentTo: new URL(asked.sendTo).host,
      },
    });
    return ok({ location: `${asked.sendTo}?code=fake` });
  }

  /** What a token made now holds of a person's choices; null when it could not be made. */
  private held(person: Person, chosen: Chosen): Partial<AccessToken> | null {
    const { tokenDefaultDays, tokenMaxDays } = this.tokenPolicy;
    const complete = completeScopes(chosen.scopes);
    const days = chosen.expiresInDays ?? tokenDefaultDays;
    if (!complete.ok || days > tokenMaxDays) return null;
    const named = (
      ids: readonly string[] | null | undefined,
      nameOf: (id: string) => string | undefined,
    ) => ids?.map((id) => ({ id, name: nameOf(id) ?? null })) ?? null;
    return {
      scopes: complete.scopes,
      dataSources: named(
        chosen.dataSourceIds,
        (id) => this.sources.find((each) => each.id === id)?.name,
      ),
      collections: named(chosen.collectionIds, (id) =>
        // A collection is named to someone who may see it.
        this.level(person.id, id) === "none" ? undefined : this.collections.get(id)?.name,
      ),
      createdAt: new Date(this.clock).toISOString(),
      expiresAt: new Date(this.clock + days * DAY_MS).toISOString(),
    };
  }

  /** Adds a data source everyone may use. */
  addSource(name: string): DatasourceSummary {
    const source: DatasourceSummary = {
      id: newId(),
      name,
      description: null,
      engine: "sqlite",
      engineName: "SQLite",
      engineAvailable: true,
      timeZone: null,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
      sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: null, progress: null },
      capabilities: {
        structured: true,
        native: true,
        schemas: false,
        foreignKeys: true,
        cancellation: "abandon",
        readOnly: "connection",
        binds: true,
        limits: { time: false, rows: false, bytes: false, read: false },
        billsByRead: false,
        resumesListing: true,
      },
      tableCount: 1,
    };
    this.sources.push(source);
    return source;
  }

  private revokeTokens(person: Person): void {
    for (const each of this.tokens) {
      if (each.ownerId === person.id && each.token.revokedAt === null) {
        each.token = { ...each.token, revokedAt: NOW };
      }
    }
  }

  /** Adds a collection inside another. */
  addCollection(name: string, parentId: string, description: string | null = null): string {
    const id = newId();
    this.collections.set(id, {
      id,
      name,
      description,
      parentId,
      ownerId: null,
      archived: false,
      updatedAt: NOW,
      revision: 1,
    });
    return id;
  }

  /** Adds a question or dashboard to a collection, made by `createdBy` where given. */
  addThing(
    type: "question" | "dashboard",
    name: string,
    collectionId: string,
    updatedAt = NOW,
    createdBy: string | null = null,
  ): string {
    const id = newId();
    this.things.set(id, {
      type,
      id,
      name,
      collectionId,
      createdBy,
      archived: false,
      updatedAt,
      revision: 1,
    });
    return id;
  }

  /** Gives everyone a level on a collection, as the server's Everyone group: each person has the higher of it and their own. */
  grantEveryone(collectionId: string, level: Level): void {
    this.grant(EVERYONE, collectionId, level);
  }

  /** Gives a person a level on a collection, which what is inside it inherits. */
  grant(personId: string, collectionId: string, level: Level): void {
    const held = this.grants.get(collectionId) ?? new Map<string, Level>();
    held.set(personId, level);
    this.grants.set(collectionId, held);
  }

  /** The calls to one route, by method and path pattern. */
  callsTo(method: string, path: RegExp): Call[] {
    return this.wire.callsTo(method, path);
  }

  // -- Access, as the server decides it ---------------------------------------

  private path(id: string): StoredCollection[] {
    const out: StoredCollection[] = [];
    let current = this.collections.get(id);
    while (current && out.length < 100) {
      out.push(current);
      current = current.parentId ? this.collections.get(current.parentId) : undefined;
    }
    return out;
  }

  level(personId: string, collectionId: string): Level {
    const person = this.people.get(personId);
    const path = this.path(collectionId);
    if (!person || path.length === 0) return "none";
    if (person.isAdmin) return "edit";
    const owner = path.at(-1)?.ownerId ?? null;
    if (owner !== null) return owner === personId ? "edit" : "none";
    // As the server: the nearest grant of each of their groups (their own, and everyone's), the higher.
    const own = this.nearest(personId, path);
    const everyone = this.nearest(EVERYONE, path);
    return RANK[own] >= RANK[everyone] ? own : everyone;
  }

  /** The level the nearest grant to `holder` on a path gives; none without one. */
  private nearest(holder: string, path: readonly StoredCollection[]): Level {
    for (const step of path) {
      const level = this.grants.get(step.id)?.get(holder);
      if (level !== undefined) return level;
    }
    return "none";
  }

  /**
   * Who can open what is in a collection, as the server says it: its
   * owner for a personal one, everyone when everyone's grant lets them,
   * otherwise each person whose own grant does, as a group of their name.
   */
  audience(id: string): CollectionAudience {
    const path = this.path(id);
    if ((path.at(-1)?.ownerId ?? null) !== null) return { kind: "personal" };
    if (this.nearest(EVERYONE, path) !== "none") return { kind: "everyone" };
    const can = [...this.people.values()]
      .filter((person) => !person.isAdmin && this.nearest(person.id, path) !== "none")
      .map((person) => ({ id: person.id, name: person.name }))
      .sort((a, b) => byName(a.name, b.name));
    return {
      kind: "groups",
      groups: can.slice(0, AUDIENCE_NAMES),
      more: Math.max(0, can.length - AUDIENCE_NAMES),
    };
  }

  private inTrash(collectionId: string): boolean {
    return this.path(collectionId).some((step) => step.archived);
  }

  private isTop(node: StoredCollection): boolean {
    return node.id === ROOT_COLLECTION_ID || node.parentId === null;
  }

  /**
   * Actions the server answers with whatever the rules above say, by id: a
   * test that the screens offer what the answers say, not what they would
   * work out themselves.
   */
  answeredActions = new Map<string, ContentActions>();

  /** What a person may do to a collection, as the server decides it. */
  collectionActions(personId: string, row: StoredCollection): ContentActions {
    const answered = this.answeredActions.get(row.id);
    if (answered) return answered;
    if (this.level(personId, row.id) !== "edit") return NONE;
    const above = row.parentId !== null && this.inTrash(row.parentId);
    const parentEdit = row.parentId !== null && this.level(personId, row.parentId) === "edit";
    const fixed = this.isTop(row);
    const live = !row.archived && !above;
    // Moving, trashing, restoring, or deleting takes everything inside: it needs edit on all of it.
    const whole = !this.holdsBelowEdit(personId, row.id);
    const admin = this.people.get(personId)?.isAdmin ?? false;
    return {
      rename: live && row.ownerId === null && (row.id !== ROOT_COLLECTION_ID || admin),
      edit: live,
      move: live && !fixed && parentEdit && whole,
      trash: live && !fixed && parentEdit && whole,
      restore: row.archived && !above && !fixed && parentEdit && whole,
      delete: row.archived && !fixed && parentEdit && whole,
    };
  }

  /** Whether a collection holds, at any depth, one the person may not edit. */
  private holdsBelowEdit(personId: string, id: string): boolean {
    return [...this.collections.values()].some(
      (other) =>
        other.id !== id &&
        this.path(other.id).some((step) => step.id === id) &&
        this.level(personId, other.id) !== "edit",
    );
  }

  /** Whether a collection, or one inside it, has grants of its own. */
  private carriesGrants(id: string): boolean {
    return [...this.grants.keys()].some((granted) =>
      this.path(granted).some((step) => step.id === id),
    );
  }

  /** What a person may do to a question or dashboard, as the server decides it. */
  thingActions(personId: string, row: StoredThing): ContentActions {
    const answered = this.answeredActions.get(row.id);
    if (answered) return answered;
    if (this.level(personId, row.collectionId) !== "edit") return NONE;
    const above = this.inTrash(row.collectionId);
    const live = !row.archived && !above;
    return {
      rename: live,
      edit: live,
      move: live,
      trash: live,
      restore: row.archived && !above,
      delete: row.archived,
    };
  }

  private refusal(have: Level, what: string): Answer {
    // As the server: something the person may not see answers as something that does not exist.
    return have === "none"
      ? refuse(404, "not-found", `There is no such ${what}, or you do not have access to it.`)
      : refuse(
          403,
          "forbidden",
          `You can see this ${what} but not change it. Ask an administrator for edit access.`,
        );
  }

  // -- Answers ------------------------------------------------------------------

  me(person: Person): Me {
    return {
      user: {
        id: person.id,
        email: person.email,
        name: person.name,
        attributes: {},
        personalCollectionId: person.personalCollectionId,
        lastSignInAt: null,
      },
      groups: [],
      isAdmin: person.isAdmin,
      can: {
        manageDataSources: person.isAdmin,
        managePeople: person.isAdmin,
        managePermissions: person.isAdmin,
        manageSettings: person.isAdmin,
      },
      delivery: this.reports.ready,
      sessionExpiresAt: "2026-12-12T10:00:00.000Z",
      signIn: this.signInWays.get(person.id) ?? {
        canChangePassword: true,
        password: true,
        providers: [],
        sessionProvider: null,
      },
    };
  }

  private describe(personId: string, id: string): Collection {
    const path = this.path(id);
    const node = path[0];
    if (!node) throw new Error(`No collection ${id}`);
    return {
      id,
      name: node.name,
      description: node.description,
      parentId: node.parentId,
      personalOwnerId: path.at(-1)?.ownerId ?? null,
      path: path
        .slice(1)
        .reverse()
        // A collection above that the person may not see is in the path without its name.
        .map((step) => ({
          id: step.id,
          name: this.level(personId, step.id) === "none" ? null : step.name,
        })),
      archived: path.some((step) => step.archived),
      revision: node.revision,
      actions: this.collectionActions(personId, node),
      audience: this.audience(id),
    };
  }

  private node(personId: string, row: StoredCollection): CollectionNode {
    return {
      id: row.id,
      name: row.name,
      parentId: row.parentId,
      personalOwnerId: this.path(row.id).at(-1)?.ownerId ?? null,
      canEdit: this.level(personId, row.id) === "edit",
      hasChildren: this.visibleChildren(personId, row.id).length > 0,
      audience: this.audience(row.id),
    };
  }

  /** The collections in one that a person may see, not in the trash, by name. */
  private visibleChildren(personId: string, id: string): StoredCollection[] {
    return [...this.collections.values()]
      .filter((child) => child.parentId === id && !child.archived)
      .filter((child) => this.level(personId, child.id) !== "none")
      .sort((a, b) => byName(a.name, b.name));
  }

  private collectionItem(personId: string, row: StoredCollection): Item {
    return {
      type: "collection",
      id: row.id,
      name: row.name,
      description: row.description,
      collectionId: row.parentId,
      dashboardId: null,
      place: row.parentId === null ? null : this.placeOf(personId, row.parentId),
      display: null,
      archived: this.inTrash(row.id),
      updatedAt: row.updatedAt,
      revision: row.revision,
      actions: this.collectionActions(personId, row),
    };
  }

  private thingItem(personId: string, row: StoredThing): Item {
    return {
      type: row.type,
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      collectionId: row.collectionId,
      dashboardId: null,
      place: this.placeOf(personId, row.collectionId),
      display: row.type === "question" ? "table" : null,
      archived: row.archived || this.inTrash(row.collectionId),
      updatedAt: row.updatedAt,
      revision: row.revision,
      actions: this.thingActions(personId, row),
    };
  }

  private dashboard(personId: string, row: StoredThing): Dashboard {
    return {
      id: row.id,
      name: row.name,
      description: null,
      collectionId: row.collectionId,
      parameters: this.reports.item(row.id).parameters,
      tabs: this.reports.item(row.id).tabs,
      cards: this.reports.item(row.id).cards,
      questions: [],
      revision: row.revision,
      archived: row.archived,
      createdBy: this.summaryOf(row.createdBy),
      updatedBy: null,
      createdAt: NOW,
      updatedAt: NOW,
      actions: this.thingActions(personId, row),
      audience: this.audience(row.collectionId),
      copyLeavesOut: 0,
    };
  }

  /** A person as answers name them, where the fake knows them. */
  private summaryOf(personId: string | null): { id: string; name: string } | null {
    const person = personId === null ? undefined : this.people.get(personId);
    return person ? { id: person.id, name: person.name } : null;
  }

  private question(personId: string, row: StoredThing): Question {
    return {
      id: row.id,
      name: row.name,
      description: null,
      collectionId: row.collectionId,
      dashboardId: null,
      datasourceId: SOURCE_ID,
      query: {
        type: "native",
        version: 1,
        datasourceId: SOURCE_ID,
        language: "sql",
        text: "select 1",
        tags: this.reports.item(row.id).tags,
      },
      visualization: { type: "table", settings: {} },
      resultColumns: [],
      revision: row.revision,
      archived: row.archived,
      createdBy: this.summaryOf(row.createdBy),
      updatedBy: null,
      createdAt: NOW,
      updatedAt: NOW,
      actions: this.thingActions(personId, row),
      canEditQuery: false,
      audience: this.audience(row.collectionId),
    };
  }

  /** One part of a list, as the server answers it; `order` names the order of one that has several. */
  private part(items: readonly Item[], query: URLSearchParams | undefined, order?: string): Answer {
    const part = partOf(items, query, order);
    return part
      ? ok(part)
      : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
  }

  /**
   * The provider signed `person` in, as the server's callback does: the
   * browser's session is theirs, and it is sent to where the last start
   * said to return.
   */
  providerSignedIn(person: Person): string {
    const start = this.starts.at(-1);
    if (!start) throw new Error("No sign-in through a provider was begun");
    this.signedIn = person.id;
    this.signedInRecently = true;
    return start.returnTo;
  }

  /** The provider that reads who a request is from, while this browser's say so. */
  private reader() {
    if (this.carried === null) return undefined;
    return this.providers.find((each) => each.enabled && each.shape === "per-request");
  }

  private notOffered(): Answer {
    return refuse(
      404,
      "not-found",
      "This way of signing in is not available. Reload the page to see the ways there are.",
    );
  }

  /** Begins a session for whoever the requests are from. */
  private continues(): void {
    this.signedIn = this.carried;
    this.signedInRecently = true;
    this.signedOutHere = false;
  }

  /** The page goes on as whoever the request is from: by itself, or because they `asked` to. */
  private goesOn(asked: boolean): Answer {
    if (!asked && this.signedOutHere) {
      return refuse(409, "conflict", "You signed out in this browser. Sign in to go on.");
    }
    if (!this.reader()) return this.notOffered();
    if (this.carriedRefused !== null) return refuse(403, "forbidden", this.carriedRefused);
    this.continues();
    const person = this.people.get(this.signedIn ?? "");
    return person ? ok(this.me(person)) : this.notOffered();
  }

  /** A provider checks a name and a password, as the server has it do. */
  private checks(provider: string, body: Record<string, unknown>): Answer {
    const parsed = authRoutes.signInThrough.body?.safeParse(body);
    if (!parsed?.success || !canSendPassword(parsed.data.password)) {
      return refuse(400, "invalid-request", "Enter your password.");
    }
    if (this.guessesLeft <= 0) {
      return refuse(429, "rate-limited", "Too many failed attempts. Try again in 10 minutes.", {
        retryAfterSeconds: 600,
      });
    }
    const found = this.directory.get(parsed.data.name.toLowerCase());
    const person = found ? this.people.get(found.personId) : undefined;
    if (!person || found?.password !== parsed.data.password) {
      this.guessesLeft--;
      return refuse(
        401,
        "unauthenticated",
        `${provider} does not take that name and password. Check them and try again. After several wrong passwords, wait half an hour, and if it is still refused then, ask an administrator.`,
      );
    }
    if (found.mustChange) {
      return refuse(
        403,
        "forbidden",
        `${provider} wants your password changed before you sign in with it. Change it there, then sign in here with the new one.`,
      );
    }
    this.signedIn = person.id;
    this.signedInRecently = true;
    return ok(this.me(person));
  }

  private answer({ method, path, query, body = {} }: Call): Answer {
    if (
      path.startsWith("/api/v1/subscriptions") ||
      path === "/api/v1/unsubscribe" ||
      /^\/api\/v1\/dashboards\/[^/]+\/parameters\/.+\/values$/.test(path)
    )
      return this.reports.answer(this, { method, path, query, body });
    if (path === "/api/v1/channels" && method === "GET")
      return this.people.get(this.signedIn ?? "")?.isAdmin
        ? ok(this.channels)
        : refuse(403, "forbidden", "Admin only.");
    const route = `${method} ${path}`;
    if (this.carriedAtFirstOnly && !path.startsWith("/api/v1/auth/")) this.signedIn = null;
    if (route === "GET /api/v1/auth/status") {
      const here = this.people.get(this.signedIn ?? "");
      // It reads, and signs no one in: the page goes on with the provider it names.
      const offered = this.signedIn === null ? this.reader() : undefined;
      return ok({
        setupRequired: this.setupToken !== null,
        signedIn: this.signedIn !== null,
        ...(here ? { me: this.me(here) } : {}),
        siteName: "Novi",
        methods: [
          ...(offered
            ? [
                {
                  id: offered.id,
                  name: offered.name,
                  shape: "per-request" as const,
                  ...(this.signedOutHere ? {} : { arriving: true as const }),
                },
              ]
            : []),
          ...(this.ssoRequired ? [] : [{ ...this.ownMethod, shape: "credentials" as const }]),
          ...this.providers
            .filter((provider) => provider.enabled && provider.shape !== "per-request")
            .map(({ id, name, shape = "redirect" }) => ({
              id,
              name,
              shape,
              ...(shape === "credentials" ? { prompt: { name: "User name" } } : {}),
            })),
        ],
      });
    }
    const through = /^\/api\/v1\/auth\/providers\/([^/]+)\/(sign-in|continue)$/.exec(path);
    if (method === "POST" && through) {
      const provider = this.providers.find((each) => each.id === through[1] && each.enabled);
      const shape = through[2] === "sign-in" ? "credentials" : "per-request";
      if (provider?.shape !== shape) return this.notOffered();
      return shape === "credentials"
        ? this.checks(provider.name, body)
        : this.goesOn(body.asked === true);
    }
    const start = /^\/api\/v1\/auth\/providers\/([^/]+)\/start$/.exec(path);
    if (method === "POST" && start) {
      const parsed = authRoutes.startProvider.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      if (this.startsLeft <= 0) {
        return refuse(429, "rate-limited", "Too many attempts to sign in. Try again later.", {
          retryAfterSeconds: 600,
        });
      }
      this.startsLeft--;
      const provider = this.providers.find((each) => each.id === start[1] && each.enabled);
      if (!provider || (provider.shape ?? "redirect") !== "redirect") return this.notOffered();
      this.starts.push({
        providerId: provider.id,
        returnTo: safeReturnPath(parsed.data.next) ?? "/",
      });
      return ok({
        redirectUrl: `https://login.example.com/authorize?client_id=novi&state=s${this.starts.length}`,
      });
    }
    if (route === "POST /api/v1/auth/sign-in") {
      if (this.ssoRequired) {
        return refuse(
          403,
          "forbidden",
          "Single sign-on is required here: sign in through your organization's provider instead.",
        );
      }
      const person = [...this.people.values()].find(
        (each) => each.email === String(body.email).trim().toLowerCase(),
      );
      if (!person || person.password !== body.password) {
        return refuse(
          401,
          "unauthenticated",
          "That email and password do not match an active account. Check them and try again.",
        );
      }
      this.signedIn = person.id;
      this.signedInRecently = true;
      return ok(this.me(person));
    }
    if (route === "POST /api/v1/auth/sign-out") {
      this.signedIn = null;
      this.signedOutHere = this.reader() !== undefined;
      return ok({ ok: true });
    }
    if (route === "POST /api/v1/setup") {
      const parsed = authRoutes.setup.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      const { token, name, email, password } = parsed.data;
      const common = this.refuseCommon(password, "password");
      if (common) return common;
      if (this.setupToken === null) {
        return refuse(409, "conflict", "Novi is already set up. Sign in instead.");
      }
      if (token !== this.setupToken) {
        return refuse(
          404,
          "not-found",
          "This setup link is not valid. Use the newest link the server printed.",
        );
      }
      this.setupToken = null;
      const person = this.addPerson(name, { isAdmin: true, password });
      person.email = email;
      this.signedIn = person.id;
      this.signedInRecently = true;
      return ok(this.me(person));
    }
    if (route === "POST /api/v1/auth/link" || route === "POST /api/v1/auth/link/complete") {
      const parsed = authRoutes.completeLink.body?.safeParse(body);
      // A password it refuses uses up no link: it is refused before the link is looked at.
      const common =
        route.endsWith("/complete") && parsed?.success
          ? this.refuseCommon(parsed.data.password, "password")
          : null;
      if (common) return common;
      const link = this.links.get(String(body.token));
      const person = link ? this.people.get(link.personId) : undefined;
      if (!link || !person) {
        return refuse(
          404,
          "not-found",
          "This link has expired or was already used. Ask an administrator for a new one.",
        );
      }
      if (route === "POST /api/v1/auth/link") {
        return ok({
          kind: link.kind,
          email: person.email,
          name: person.name,
          expiresAt: "2026-12-17T12:00:00.000Z",
          liveTokens: this.liveTokens(person).length,
        });
      }
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      // Used once: the person has the password and a session, and the link is gone.
      this.links.delete(parsed.data.token);
      person.password = parsed.data.password;
      // As a change of password does: their tokens go unless they say not to.
      if (parsed.data.revokeTokens) this.revokeTokens(person);
      this.signedIn = person.id;
      this.signedInRecently = true;
      return ok(this.me(person));
    }

    const person = this.signedIn ? this.people.get(this.signedIn) : undefined;
    if (!person) return refuse(401, "unauthenticated", "Sign in to continue.");
    const who = person.id;

    if (route === "POST /api/v1/auth/sign-out-everywhere") {
      const parsed = authRoutes.signOutEverywhere.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      if (parsed.data.revokeTokens) this.revokeTokens(person);
      this.signedIn = null;
      this.signedOutHere = this.reader() !== undefined;
      return ok({ ok: true });
    }
    if (route === "GET /api/v1/me/tokens") {
      const own = this.tokens.filter((each) => each.ownerId === who).reverse();
      // One for each app, its newest, as the server lists them.
      const listed = own.filter(
        ({ clientId }, at) =>
          clientId === null || own.findIndex((each) => each.clientId === clientId) === at,
      );
      return ok({ policy: this.tokenPolicy, tokens: listed.map((each) => each.token) });
    }
    if (route === "POST /api/v1/me/tokens") {
      const parsed = tokenRoutes.create.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      if (!this.tokenPolicy.enabled) {
        return refuse(403, "forbidden", "Agents are turned off here.");
      }
      const unproved = this.refuseUnproved(person, parsed.data.password, "make a token");
      if (unproved) return unproved;
      const held = this.held(person, parsed.data);
      if (held === null) return refuse(400, "invalid-request", "That cannot be chosen.");
      const token = this.addToken(person, parsed.data.name, held);
      return ok({ token, secret: `novi_pat_${token.id}` });
    }
    if (route === "POST /api/v1/agents/connect") {
      const parsed = connectRoutes.read.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
      return this.readAppRequest(person, parsed.data.request);
    }
    if (route === "POST /api/v1/agents/connect/answer") {
      const parsed = connectRoutes.answer.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
      return this.answerAppRequest(person, parsed.data);
    }
    const revoke = /^\/api\/v1\/me\/tokens\/([^/]+)\/revoke$/.exec(path);
    if (method === "POST" && revoke) {
      const own = this.tokens.find((each) => each.ownerId === who && each.token.id === revoke[1]);
      if (!own) return refuse(404, "not-found", "There is no such token.");
      own.token = { ...own.token, revokedAt: own.token.revokedAt ?? NOW };
      return ok(own.token);
    }
    if (route === "GET /api/v1/drafts") {
      // As the server does: the person's own alone, newest first, a part at a time.
      const own = this.drafts.filter((each) => each.ownerId === who).map((each) => each.draft);
      const part = partOf(own.reverse(), query);
      if (!part) return refuse(400, "invalid-request", "This list cannot go on from there.");
      return ok({ drafts: part.items, nextCursor: part.nextCursor });
    }
    const draft = /^\/api\/v1\/drafts\/([^/]+)$/.exec(path);
    if (method === "DELETE" && draft) {
      // Anyone else's does not exist.
      const at = this.drafts.findIndex(
        (each) => each.ownerId === who && each.draft.id === draft[1],
      );
      if (at < 0) return refuse(404, "not-found", "There is no such draft, or it has expired.");
      this.drafts.splice(at, 1);
      return ok({ ok: true });
    }
    if (route === "GET /api/v1/me") return ok(this.me(person));
    if (route === "PATCH /api/v1/me") {
      person.name = String(body.name);
      return ok(this.me(person));
    }
    if (route === "PUT /api/v1/me/password") {
      const parsed = meRoutes.changePassword.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "That request is not valid.");
      const common = this.refuseCommon(parsed.data.newPassword, "newPassword");
      if (common) return common;
      if (parsed.data.currentPassword !== person.password) {
        return refuse(403, "forbidden", "That is not your current password.");
      }
      person.password = parsed.data.newPassword;
      if (parsed.data.revokeTokens) this.revokeTokens(person);
      return ok(this.me(person));
    }
    if (route === "GET /api/v1/recents") {
      const type = query?.get("type");
      const items = this.openedItems(who).filter((item) => !type || item.type === type);
      return ok({ items });
    }
    if (route === "GET /api/v1/home") return ok(this.home(who));
    if (route === "GET /api/v1/search") return this.search(who, query);
    // No data source here has a table to find.
    if (route === "GET /api/v1/search/tables") {
      return tableSearchAnswer(who, [], { method, path, query, body });
    }
    if (route === "GET /api/v1/search/collections") {
      const words = query?.get("q")?.trim().toLowerCase() ?? "";
      if (words === "") return refuse(400, "invalid-request", "Say what to search for.");
      const found = [...this.collections.values()]
        .filter((row) => !this.inTrash(row.id) && this.level(who, row.id) !== "none")
        .filter((row) => (this.path(row.id).at(-1)?.ownerId ?? who) === who)
        .filter((row) => row.name.toLowerCase().includes(words))
        .sort((a, b) => byName(a.name, b.name))
        .map((row) => ({ ...this.node(who, row), path: this.describe(who, row.id).path }));
      const part = partOf(found, query, `search:${words}`);
      return part
        ? ok({ collections: part.items, nextCursor: part.nextCursor })
        : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
    }
    if (route === "GET /api/v1/question-data") {
      const any = this.sources.some(({ access, id }) => access.canQuery && !this.empty.has(id));
      return ok({ any });
    }
    if (route === "GET /api/v1/datasources") return ok({ datasources: this.sources });
    if (route === "GET /api/v1/settings") {
      return ok(
        settingsForEveryone({
          ...DEFAULT_INSTANCE_SETTINGS,
          trashKeptDays: this.trashKeptDays,
          revision: 1,
          limits: LIMITS,
        }),
      );
    }
    if (route === "GET /api/v1/trash") {
      const collections = [...this.collections.values()]
        .filter((row) => row.archived && this.level(who, row.id) === "edit")
        .map((row) => trashed(this.collectionItem(who, row), row));
      const things = [...this.things.values()]
        .filter((row) => row.archived && this.level(who, row.collectionId) === "edit")
        .map((row) => trashed(this.thingItem(who, row), row));
      return this.part([...collections, ...things], query);
    }
    if (route === "GET /api/v1/collections") {
      // The tops, as the server gives them: the root, each collection whose parent the person
      // may not see, then their own personal collection.
      const seen = (row: StoredCollection) =>
        !this.inTrash(row.id) && this.level(who, row.id) !== "none";
      const tops = [...this.collections.values()]
        .filter((row) => (this.path(row.id).at(-1)?.ownerId ?? null) === null && seen(row))
        .filter((row) => {
          const parent = row.parentId ? this.collections.get(row.parentId) : undefined;
          return parent === undefined || this.level(who, parent.id) === "none";
        })
        .sort((a, b) =>
          a.id === ROOT_COLLECTION_ID
            ? -1
            : b.id === ROOT_COLLECTION_ID
              ? 1
              : byName(a.name, b.name),
        );
      const own = [...this.collections.values()].find((row) => row.ownerId === who);
      const collections = [...tops, ...(own ? [own] : [])].map((row) => this.node(who, row));
      // As the server: somewhere not personal and not in the trash that they may add to.
      const canAddShared = [...this.collections.values()].some(
        (row) =>
          (this.path(row.id).at(-1)?.ownerId ?? null) === null &&
          !this.inTrash(row.id) &&
          this.level(who, row.id) === "edit",
      );
      return ok({ collections, canAddShared });
    }
    if (route === "POST /api/v1/collections") return this.create(who, body);
    if (route === "POST /api/v1/dashboards") {
      const collectionId = String(body.collectionId);
      const level = this.level(who, collectionId);
      if (level !== "edit") return this.refusal(level, "collection");
      const id = this.addThing("dashboard", String(body.name), collectionId);
      const row = this.things.get(id);
      return row ? ok(this.dashboard(who, row)) : refuse(500, "internal", "Lost.");
    }

    const preview = /^\/api\/v1\/(collections|questions|dashboards)\/([^/]+)\/move-preview$/.exec(
      path,
    );
    if (preview?.[1] && preview[2] && method === "GET") {
      return this.previewMove(who, preview[1], preview[2], query?.get("to") ?? "");
    }
    const deletion =
      /^\/api\/v1\/(collections|questions|dashboards)\/([^/]+)\/(delete-preview|delete)$/.exec(
        path,
      );
    if (deletion?.[1] && deletion[2]) {
      return this.onDeletion(who, deletion[1], deletion[2], deletion[3] === "delete" ? body : null);
    }
    const collection = /^\/api\/v1\/collections\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (collection?.[1])
      return this.onCollection(who, method, collection[1], collection[2], body, query);
    const read = /^\/api\/v1\/(questions|dashboards)\/([^/]+)$/.exec(path);
    if (read?.[2] && method === "GET") {
      const answer = this.readThing(who, read[1] ?? "", read[2]);
      if (answer.status === 200) this.opened(who, read[2]);
      return answer;
    }
    // As the server: each decided and answered as reading it alone is, and none of them opened.
    if (route === "POST /api/v1/questions/read") {
      const questions = (body.ids as string[]).map((id) => {
        const answer = this.readThing(who, "questions", id);
        return answer.status === 200
          ? { question: answer.body }
          : { id, ...(answer.body as Record<string, unknown>) };
      });
      return ok({ questions });
    }
    const thing = /^\/api\/v1\/(questions|dashboards)\/([^/]+)\/([a-z]+)$/.exec(path);
    if (thing?.[2]) return this.onThing(who, thing[2], thing[3], body);
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  private create(who: string, body: Record<string, unknown>): Answer {
    const parentId = String(body.parentId);
    if (!this.collections.has(parentId)) {
      return refuse(
        404,
        "not-found",
        "There is no such collection, or you do not have access to it.",
      );
    }
    const level = this.level(who, parentId);
    if (level !== "edit") return this.refusal(level, "collection");
    if (this.inTrash(parentId)) {
      return refuse(
        409,
        "conflict",
        "That collection is in the trash. Restore it, or choose another collection.",
      );
    }
    const id = this.addCollection(
      String(body.name),
      parentId,
      typeof body.description === "string" ? body.description : null,
    );
    return ok(this.describe(who, id));
  }

  private manageable(who: string, row: StoredCollection): Answer | null {
    const level = this.level(who, row.id);
    if (level !== "edit") return this.refusal(level, "collection");
    if (this.isTop(row)) {
      return refuse(
        403,
        "forbidden",
        row.id === ROOT_COLLECTION_ID
          ? "The root collection cannot be moved, put in the trash, or deleted."
          : "A personal collection cannot be moved, put in the trash, or deleted.",
      );
    }
    const parentLevel = this.level(who, row.parentId ?? "");
    if (parentLevel !== "edit") return this.refusal(parentLevel, "collection it is in");
    return null;
  }

  private onCollection(
    who: string,
    method: string,
    id: string,
    action: string | undefined,
    body: Record<string, unknown>,
    query?: URLSearchParams,
  ): Answer {
    const row = this.collections.get(id);
    if (!row)
      return refuse(
        404,
        "not-found",
        "There is no such collection, or you do not have access to it.",
      );
    const level = this.level(who, id);
    if (method === "GET") {
      if (level === "none") return this.refusal(level, "collection");
      if (action === undefined) {
        return ok(this.describe(who, id));
      }
      if (action === "node") {
        if (this.inTrash(row.id)) {
          return refuse(
            404,
            "not-found",
            "There is no such collection, or you do not have access to it.",
          );
        }
        return ok(this.node(who, row));
      }
      if (action === "children") {
        const shown = this.visibleChildren(who, id).map((child) => this.node(who, child));
        const part = partOf(shown, query, "children");
        return part
          ? ok({ collections: part.items, nextCursor: part.nextCursor })
          : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
      }
      const children = [...this.collections.values()]
        .filter((child) => child.parentId === id && !child.archived)
        .filter((child) => this.level(who, child.id) !== "none")
        .map((child) => this.collectionItem(who, child));
      const things = [...this.things.values()]
        .filter((thing) => thing.collectionId === id && !thing.archived)
        .map((thing) => this.thingItem(who, thing));
      const sort = query?.get("sort") ?? "name";
      const direction = query?.get("direction") ?? "asc";
      if (!isSort(sort) || (direction !== "asc" && direction !== "desc")) {
        return refuse(400, "invalid-request", "That is not an order this list comes in.");
      }
      const ordered = [...children, ...things].sort(itemOrder(sort, direction));
      return this.part(ordered, query, `${sort}:${direction}`);
    }
    // As the server: access first, then the revision.
    if (level !== "edit") return this.refusal(level, "collection");
    if (method === "PATCH") {
      if (body.revision !== row.revision) {
        return refuse(
          409,
          "conflict",
          "Someone changed this collection since you opened it. Look at their changes, then make yours again.",
        );
      }
      if (row.ownerId !== null && body.name !== undefined) {
        return refuse(403, "forbidden", "A personal collection is named after its owner.");
      }
      if (id === ROOT_COLLECTION_ID && !this.people.get(who)?.isAdmin) {
        return refuse(403, "forbidden", "Only an administrator can rename the root collection.");
      }
      if (typeof body.name === "string") row.name = body.name;
      if (body.description !== undefined) row.description = body.description as string | null;
      row.revision++;
      return ok(this.describe(who, id));
    }
    if (body.revision !== row.revision) {
      return refuse(409, "conflict", "Someone changed this collection since you opened it.");
    }
    const refused = this.manageable(who, row);
    if (refused) return refused;
    const may = this.collectionActions(who, row);
    if (
      (action === "move" || action === "trash" || action === "restore") &&
      this.holdsBelowEdit(who, id)
    ) {
      return refuse(
        403,
        "forbidden",
        `This collection holds collections you cannot change, so you cannot ${
          action === "move" ? "move it" : action === "trash" ? "put it in the trash" : "restore it"
        }. Ask an administrator.`,
      );
    }
    if (action === "restore" && !may.restore) {
      return refuse(
        409,
        "conflict",
        row.archived
          ? "The collection this collection is in is in the trash too. Restore that collection first."
          : "This collection is not in the trash.",
      );
    }
    if ((action === "move" || action === "trash") && !may[action]) {
      return refuse(
        409,
        "conflict",
        "This collection is in the trash. Restore it before changing it.",
      );
    }
    if (action === "move") {
      const to = String(body.parentId);
      const toLevel = this.level(who, to);
      if (toLevel !== "edit") return this.refusal(toLevel, "collection");
      if (this.path(to).some((step) => step.id === id)) {
        return refuse(400, "invalid-request", "A collection cannot go inside itself.");
      }
      if (this.path(to).at(-1)?.ownerId != null && this.carriesGrants(id)) {
        return refuse(
          400,
          "invalid-request",
          "This collection has its own sharing, or holds a collection that does. Remove that sharing before making it personal.",
        );
      }
      row.parentId = to;
      row.revision++;
      return ok(this.describe(who, id));
    }
    if (action === "trash") {
      row.archived = true;
      row.revision++;
      return ok(this.describe(who, id));
    }
    if (action === "restore") {
      row.archived = false;
      row.revision++;
      return ok(this.describe(who, id));
    }
    return refuse(404, "not-found", "No such action.");
  }

  /**
   * A move's account, as the server gives it: the move's own decision, run
   * on the fake as it is and undone, in its own words; who can open the
   * destination where the person may see it, and who of them can see the
   * data (`dataSeen`, as a test says it); and whose own items the thing is
   * in, where someone else's, with whether they can open the destination.
   */
  private previewMove(who: string, kind: string, id: string, to: string): Answer {
    const collection = kind === "collections" ? this.collections.get(id) : undefined;
    const thing = kind === "collections" ? undefined : this.things.get(id);
    const place = collection?.id ?? thing?.collectionId;
    if (place === undefined || this.level(who, place) === "none") {
      return refuse(404, "not-found", "There is no such item.");
    }
    const collections = structuredClone(this.collections);
    const things = structuredClone(this.things);
    const decided = collection
      ? this.onCollection(who, "POST", id, "move", { revision: collection.revision, parentId: to })
      : this.onThing(who, id, "move", { revision: thing?.revision, collectionId: to });
    this.collections = collections;
    this.things = things;
    const sees = this.collections.has(to) && this.level(who, to) !== "none";
    const ownerId = this.path(place).at(-1)?.ownerId ?? null;
    const owner = ownerId === null || ownerId === who ? undefined : this.people.get(ownerId);
    return ok({
      allowed: decided.status === 200,
      refusal: decided.status === 200 ? null : messageOf(decided),
      destination: {
        id: to,
        theirOwn: this.path(to).at(-1)?.ownerId === who,
        audience: sees ? this.audience(to) : null,
      },
      data: sees && kind !== "collections" ? (this.dataSeen.get(`${id} ${to}`) ?? null) : null,
      owner: owner
        ? { id: owner.id, name: owner.name, canOpen: this.level(owner.id, to) !== "none" }
        : null,
      questions: [],
    });
  }

  /**
   * Deleting for good, and its account when nothing is `confirmed`: who
   * may is decided first, then that what was confirmed is what is there
   * now, in the server's order and words.
   */
  private onDeletion(
    who: string,
    kind: string,
    id: string,
    confirmed: Record<string, unknown> | null,
  ): Answer {
    const collection = kind === "collections" ? this.collections.get(id) : undefined;
    const thing = kind === "collections" ? undefined : this.things.get(id);
    const row = collection ?? thing;
    const what = kind.slice(0, -1);
    if (!row || (thing && thing.type !== what)) return this.refusal("none", what);
    const level = this.level(who, thing?.collectionId ?? id);
    if (level !== "edit") return this.refusal(level, what);
    const changed = refuse(
      409,
      "conflict",
      `This ${what} or what would be deleted with it changed since you looked, so nothing was deleted. Look at it again.`,
    );
    if (confirmed && confirmed.revision !== row.revision) return changed;
    if (collection) {
      const refused = this.manageable(who, collection);
      if (refused) return refused;
      if (this.holdsBelowEdit(who, id)) {
        return refuse(
          403,
          "forbidden",
          "This collection holds collections you cannot change, so you cannot delete it. Ask an administrator.",
        );
      }
    }
    if (!row.archived) {
      const above = this.inTrash(thing?.collectionId ?? collection?.parentId ?? ROOT_COLLECTION_ID);
      return refuse(
        409,
        "conflict",
        above
          ? `The collection this ${what} is in is in the trash, not the ${what} itself. Delete that collection, or restore it first.`
          : `This ${what} is not in the trash. Put it there before deleting it for good.`,
      );
    }
    const within = (place: string) => this.path(place).some((step) => step.id === id);
    const folders = collection
      ? [...this.collections.keys()].filter((each) => each !== id && within(each))
      : [];
    const things = collection
      ? [...this.things.values()].filter((each) => within(each.collectionId))
      : [];
    const none = { count: 0, named: [] };
    const { changes = 0, ...dependents } = this.dependents.get(id) ?? {};
    const account: DeletionAccount = {
      inside: {
        collections: folders.length,
        dashboards: things.filter((each) => each.type === "dashboard").length,
        questions: things.filter((each) => each.type === "question").length,
      },
      leftOff: 0,
      dashboards: none,
      cards: 0,
      subscriptions: none,
      publicLinks: none,
      drafts: none,
      tokens: 0,
      versions: 1,
      results: 0,
      heldBy: { questions: none, publicLinks: none },
      ...dependents,
    };
    // Each thing that goes at its revision, as the server seals it, not only which they are.
    // How many versions and results are kept is not sealed: both are thinned by themselves.
    const sealed = JSON.stringify([
      who,
      id,
      row.revision,
      folders.map((each) => [each, this.collections.get(each)?.revision]),
      things.map((each) => [each.id, each.revision]),
      changes,
      { ...account, versions: 0, results: 0 },
    ]);
    const seal = this.seals.get(sealed) ?? `seal-${this.seals.size + 1}`;
    this.seals.set(sealed, seal);
    if (!confirmed) return ok({ ...account, revision: row.revision, seal });
    const { questions, publicLinks } = account.heldBy;
    if (questions.count > 0 || publicLinks.count > 0) {
      return refuse(409, "conflict", `This ${what} cannot be deleted: something is built on it.`, {
        heldBy: { questions: questions.count, publicLinks: publicLinks.count },
      });
    }
    if (confirmed.seal !== seal) return changed;
    for (const each of [id, ...folders]) this.collections.delete(each);
    for (const each of [id, ...things.map((inside) => inside.id)]) this.things.delete(each);
    return ok({ ok: true });
  }

  private readThing(who: string, kind: string, id: string): Answer {
    const row = this.things.get(id);
    if (!row || kind !== `${row.type}s` || this.level(who, row.collectionId) === "none")
      return refuse(404, "not-found", "There is no such item.");
    return ok(row.type === "dashboard" ? this.dashboard(who, row) : this.question(who, row));
  }

  /** Puts what someone opened first among their recent items. */
  opened(who: string, id: string): void {
    const before = (this.recents.get(who) ?? []).filter((each) => each.id !== id);
    this.recents.set(who, [{ id, at: new Date(this.clock).toISOString() }, ...before]);
  }

  /** What a person opened that they may still see, newest first. */
  private openedItems(who: string): OpenedItem[] {
    return (this.recents.get(who) ?? []).flatMap(({ id, at }) => {
      const thing = this.things.get(id);
      if (!thing || this.level(who, thing.collectionId) === "none") return [];
      const item = this.thingItem(who, thing);
      return item.archived ? [] : [{ ...item, openedAt: at }];
    });
  }

  /** The things of a kind a person may see where others can too, the last changed first. */
  private sharedItems(who: string, type: "dashboard" | "question"): Item[] {
    return [...this.things.values()]
      .filter((row) => row.type === type && this.level(who, row.collectionId) !== "none")
      .filter((row) => (this.path(row.collectionId).at(-1)?.ownerId ?? null) === null)
      .map((row) => this.thingItem(who, row))
      .filter((item) => !item.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** What Home shows a person, as the server chooses and orders it. */
  private home(who: string): Home {
    const recent = this.openedItems(who);
    const at = (item: Item) => recent.findIndex((each) => each.id === item.id);
    const dashboards = this.sharedItems(who, "dashboard").sort(
      (a, b) => (at(a) < 0 ? recent.length : at(a)) - (at(b) < 0 ? recent.length : at(b)),
    );
    const listed = dashboards.slice(0, HOME_DASHBOARDS);
    const opened = recent.filter((item) => !listed.some((each) => each.id === item.id));
    return {
      dashboards: listed,
      moreDashboards: dashboards.length > listed.length,
      opened: opened.slice(0, HOME_RECENT),
      changed: opened.length > 0 ? [] : this.sharedItems(who, "question").slice(0, HOME_RECENT),
      connectData:
        this.people.get(who)?.isAdmin === true &&
        this.sources.every((source) => source.id === this.sampleId),
    };
  }

  /** What a search finds: among equal matches dashboards before questions, shared before own. */
  private search(who: string, query: URLSearchParams | undefined): Answer {
    const words = query?.get("q")?.trim().toLowerCase();
    const type = query?.get("type");
    const rank = (item: Item) => {
      const name = item.name.toLowerCase();
      const match =
        !words || name === words ? 0 : name.startsWith(words) ? 1 : name.includes(words) ? 2 : 3;
      const own = (this.path(item.collectionId ?? "").at(-1)?.ownerId ?? null) !== null;
      return match * 4 + (item.type === "question" ? 2 : 0) + (own ? 1 : 0);
    };
    const found = [...this.things.values()]
      .filter((row) => this.level(who, row.collectionId) !== "none")
      .map((row) => this.thingItem(who, row))
      .filter((item) => !item.archived && (!type || item.type === type))
      .filter((item) => !words || `${item.name}\n${item.description}`.toLowerCase().includes(words))
      .sort((a, b) =>
        words
          ? rank(a) - rank(b) || byName(a.name, b.name)
          : b.updatedAt.localeCompare(a.updatedAt),
      );
    return this.part(found, query, `search:${words ?? ""}`);
  }

  private placeOf(personId: string, id: string): Place {
    const seen = this.level(personId, id) !== "none";
    return { type: "collection", id, name: seen ? (this.collections.get(id)?.name ?? null) : null };
  }

  private onThing(
    who: string,
    id: string,
    action: string | undefined,
    body: Record<string, unknown>,
  ): Answer {
    const row = this.things.get(id);
    if (!row) return refuse(404, "not-found", "There is no such item.");
    const level = this.level(who, row.collectionId);
    if (level !== "edit") return this.refusal(level, row.type);
    if (body.revision !== row.revision) {
      return refuse(409, "conflict", `Someone changed this ${row.type} since you opened it.`);
    }
    const may = this.thingActions(who, row);
    if ((action === "move" || action === "trash" || action === "restore") && !may[action]) {
      return refuse(
        409,
        "conflict",
        action === "restore" && row.archived
          ? `The collection this ${row.type} is in is in the trash too. Restore that collection first.`
          : action === "restore"
            ? `This ${row.type} is not in the trash.`
            : `This ${row.type} is in the trash. Restore it before changing it.`,
      );
    }
    if (action === "move") {
      const to = String(body.collectionId);
      const toLevel = this.level(who, to);
      if (toLevel !== "edit") return this.refusal(toLevel, "collection");
      // Into their own items goes only what they made or what is theirs already.
      const ownerOf = (collectionId: string) => this.path(collectionId).at(-1)?.ownerId ?? null;
      if (
        ownerOf(to) === who &&
        !this.people.get(who)?.isAdmin &&
        ownerOf(row.collectionId) !== who &&
        row.createdBy !== who
      ) {
        return refuse(
          403,
          "forbidden",
          "Only the person who made it or an administrator can make this private.",
        );
      }
      row.collectionId = to;
    } else if (action === "trash") {
      row.archived = true;
    } else if (action === "restore") {
      row.archived = false;
    }
    row.revision++;
    return ok(row.type === "dashboard" ? this.dashboard(who, row) : this.question(who, row));
  }
}

const SORTS = ["name", "type", "updated"] as const;
const isSort = (value: string): value is (typeof SORTS)[number] =>
  (SORTS as readonly string[]).includes(value);
const KIND_RANK = { collection: 0, dashboard: 1, question: 2 } as const;
/** By name as the server orders names: `core`'s sort key, compared as bytes. */
const byName = (a: string, b: string) => compareSortKeys(nameSortKey(a), nameSortKey(b));

/**
 * The order the server gives a collection's items in: by name with
 * collections first, by kind then name, or by when each last changed; ties
 * by id.
 */
function itemOrder(sort: (typeof SORTS)[number], direction: "asc" | "desc") {
  const sign = direction === "asc" ? 1 : -1;
  return (a: Item, b: Item): number => {
    const byId = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    switch (sort) {
      case "name":
        return (
          Number(a.type !== "collection") - Number(b.type !== "collection") ||
          sign * (byName(a.name, b.name) || byId)
        );
      case "type":
        return sign * (KIND_RANK[a.type] - KIND_RANK[b.type]) || byName(a.name, b.name) || byId;
      case "updated":
        return sign * (a.updatedAt.localeCompare(b.updatedAt) || byId);
    }
  };
}

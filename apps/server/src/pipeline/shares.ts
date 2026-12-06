import { and, eq, gt, ne, sql } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { dataSources, servers, sourceShares } from "../db/schema.ts";
import type { Signals } from "../db/signals.ts";
import type { Membership } from "../jobs/servers.ts";
import type { Logger } from "../platform/logger.ts";

/**
 * How many statements each server may run at each data source: the parts
 * of a source's statement limit, so that every server together never runs
 * more than the limit.
 *
 * **Classes of work.** People's questions (and everything shown in the
 * app: cards, value lists), downloads, and maintenance (profiling) take
 * places by class:
 *
 * | Class | May hold at once, all servers together |
 * | --- | --- |
 * | `question` | The whole limit |
 * | `download` | The limit less the places kept for questions (`reservedFor`) |
 * | `maintenance` | `maintenancePerSource`, within what downloads may hold, and never the last place |
 *
 * **Division.** `allocate` divides the limit among the servers that want
 * places, one place at a time to whichever server holds the fewest so far,
 * and among equals to the one whose run has waited longest; a server
 * wanting fewer than its equal part leaves the rest to others. Each server
 * computes the division from what all of them want, as written in the
 * database, and takes its own part only where the others' current holdings
 * leave room (`settle`): a server never lets go of a place a statement is
 * using, so a server whose part shrinks gives places back as its
 * statements end, and the server whose part grew takes them then.
 *
 * In embedded mode there is one server, and the same division is made in
 * memory (`LocalPlaces`). In PostgreSQL mode each server keeps its part in
 * `source_shares` (`SharedPlaces`).
 */

export const WORK_CLASSES = ["question", "download", "maintenance"] as const;
export type WorkClass = (typeof WORK_CLASSES)[number];

/** A count for each class of work. */
export type ByClass = Record<WorkClass, number>;

export const noneByClass = (): ByClass => ({ question: 0, download: 0, maintenance: 0 });

const total = (counts: ByClass): number => counts.question + counts.download + counts.maintenance;

/** How many statements a source runs at once when neither it nor its engine says. */
export const DEFAULT_STATEMENT_LIMIT = 16;
/** The most an administrator may set. */
export const MAX_STATEMENT_LIMIT = 1_000;

/** What a source's limit allows each class that is not people's questions. */
export interface ClassCaps {
  /** Downloads and maintenance together. */
  others: number;
  /** Maintenance alone. */
  maintenance: number;
}

/**
 * Places kept for people's questions: a quarter of the limit, at least one,
 * none for a limit of one (nothing can be kept from a single place).
 */
export function reservedFor(limit: number): number {
  return limit >= 2 ? Math.max(1, Math.floor(limit / 4)) : 0;
}

/**
 * What a limit allows downloads and maintenance. Maintenance never takes
 * the last place, so a source limited to one statement runs none.
 */
export function classCaps(limit: number, maintenancePerSource: number): ClassCaps {
  const others = limit - reservedFor(limit);
  return {
    others,
    maintenance: limit >= 2 ? Math.max(0, Math.min(maintenancePerSource, others)) : 0,
  };
}

/** What one server wants of one class at a source: what it runs and has waiting. */
export interface Demand {
  server: string;
  workClass: WorkClass;
  wanted: number;
  /** When its longest-waiting run of the class began to wait, in epoch milliseconds; null when none waits. */
  waitingSince: number | null;
}

const RANK: Record<WorkClass, number> = { question: 0, download: 1, maintenance: 2 };

/**
 * Divides `limit` places among `demands`, returning each one's places in
 * the same order. One place at a time goes to a demand that wants more and
 * whose class has room, choosing the server holding fewest so far, then
 * the longest-waiting, then by class (questions first) and server id, so
 * every server computing it from the same demands gets the same division.
 */
export function allocate(limit: number, caps: ClassCaps, demands: readonly Demand[]): number[] {
  const given = demands.map(() => 0);
  const byServer = new Map<string, number>();
  let used = 0;
  let others = 0;
  let maintenance = 0;
  const comesBefore = (a: number, b: number): boolean => {
    const x = demands[a] as Demand;
    const y = demands[b] as Demand;
    const heldX = byServer.get(x.server) ?? 0;
    const heldY = byServer.get(y.server) ?? 0;
    if (heldX !== heldY) return heldX < heldY;
    const sinceX = x.waitingSince ?? Number.POSITIVE_INFINITY;
    const sinceY = y.waitingSince ?? Number.POSITIVE_INFINITY;
    if (sinceX !== sinceY) return sinceX < sinceY;
    if (x.workClass !== y.workClass) return RANK[x.workClass] < RANK[y.workClass];
    return x.server < y.server;
  };
  while (used < limit) {
    let best = -1;
    for (const [index, demand] of demands.entries()) {
      if ((given[index] as number) >= demand.wanted) continue;
      if (demand.workClass !== "question" && others >= caps.others) continue;
      if (demand.workClass === "maintenance" && maintenance >= caps.maintenance) continue;
      if (best < 0 || comesBefore(index, best)) best = index;
    }
    if (best < 0) break;
    const chosen = demands[best] as Demand;
    given[best] = (given[best] as number) + 1;
    byServer.set(chosen.server, (byServer.get(chosen.server) ?? 0) + 1);
    used++;
    if (chosen.workClass !== "question") others++;
    if (chosen.workClass === "maintenance") maintenance++;
  }
  return given;
}

/**
 * The places a server holds: what its statements use, and up to its part
 * (`target`) where the other servers' holdings leave room under the limit
 * and the class caps. Never less than what it runs.
 */
export function settle(
  limit: number,
  caps: ClassCaps,
  running: ByClass,
  target: ByClass,
  othersHeld: ByClass,
): ByClass {
  const held = { ...running };
  let room = limit - total(othersHeld) - total(held);
  let roomOthers =
    caps.others - othersHeld.download - othersHeld.maintenance - held.download - held.maintenance;
  let roomMaintenance = caps.maintenance - othersHeld.maintenance - held.maintenance;
  for (const workClass of WORK_CLASSES) {
    let extra = Math.max(0, target[workClass] - held[workClass]);
    extra = Math.min(extra, Math.max(0, room));
    if (workClass !== "question") extra = Math.min(extra, Math.max(0, roomOthers));
    if (workClass === "maintenance") extra = Math.min(extra, Math.max(0, roomMaintenance));
    held[workClass] += extra;
    room -= extra;
    if (workClass !== "question") roomOthers -= extra;
    if (workClass === "maintenance") roomMaintenance -= extra;
  }
  return held;
}

/** What this server runs and has waiting at one source, as the run gate counts it. */
export interface SourceDemand {
  id: string;
  /** The source's statement limit, as the run read it. */
  limit: number;
  running: ByClass;
  waiting: ByClass;
  /** When the longest-waiting run of each class began to wait, as `performance.now()`; null when none waits. */
  waitingSince: Record<WorkClass, number | null>;
}

/** The places this server may use at each data source. */
export interface Places {
  /**
   * How many statements of each class this server may run at a source now,
   * given what it runs and has waiting there. Never less than what it runs.
   * A shared implementation answers from what it holds and asks for more
   * in the background, calling the listener when what it holds changes.
   */
  held(demand: SourceDemand): ByClass;
  /** Sets what is called with a source's id when what this server holds there changed. */
  onChange(listener: (datasourceId: string) => void): void;
  /**
   * Starts nothing more, and lets go of everything held once this server's
   * statements have ended (or after `drainMs`).
   */
  stop(drainMs?: number): Promise<void>;
}

/** Demands of this server, for `allocate`, with waits as epoch milliseconds measured from `now`. */
function demandsOf(server: string, demand: SourceDemand, nowEpoch: number): Demand[] {
  const elapsed = performance.now();
  return WORK_CLASSES.map((workClass) => {
    const since = demand.waitingSince[workClass];
    return {
      server,
      workClass,
      wanted: demand.running[workClass] + demand.waiting[workClass],
      waitingSince: since === null ? null : nowEpoch - (elapsed - since),
    };
  });
}

/** Places in embedded mode: this server is the only one, and holds what the division gives it. */
export class LocalPlaces implements Places {
  readonly #maintenancePerSource: number;

  constructor(maintenancePerSource: number) {
    this.#maintenancePerSource = maintenancePerSource;
  }

  held(demand: SourceDemand): ByClass {
    const caps = classCaps(demand.limit, this.#maintenancePerSource);
    const demands = demandsOf("local", demand, Date.now());
    const given = allocate(demand.limit, caps, demands);
    const target = noneByClass();
    for (const [index, entry] of demands.entries())
      target[entry.workClass] = given[index] as number;
    return settle(demand.limit, caps, demand.running, target, noneByClass());
  }

  onChange(): void {}

  async stop(): Promise<void> {}
}

/** One source's places as a shared server keeps them. */
interface SharedSource {
  demand: SourceDemand;
  held: ByClass;
  target: ByClass;
  /** The rebalance under way, if any, and whether another must follow it. */
  balancing: Promise<void> | null;
  again: boolean;
  /** A rebalance due soon, to give back places no statement is using. */
  idle: NodeJS.Timeout | null;
  /** What was last written as wanted, to tell others only when it changes. */
  published: string;
}

/** The space of the advisory locks a rebalance takes, one per source; any other user of two-key advisory locks must avoid it. */
const SHARES_LOCK_SPACE = 736_684;
/** How long a place no statement uses is kept for a run that may come, before it is given back. */
const IDLE_MS = 100;

/**
 * Places in PostgreSQL mode: each server's part of each source's limit is
 * a row in `source_shares`, written only by that server, inside a
 * transaction holding the source's advisory lock, after reading the parts
 * of the servers that are up. The parts written add up to at most the
 * limit, so what the servers hold together does too.
 *
 * A server rebalances a source (computes the division and takes or gives
 * back places) when its runs want more than it holds; shortly after a
 * place falls idle; on each heartbeat while it holds or wants anything;
 * when another server signals that it wants places or gave some back; and,
 * while it wants more than it holds, every `pollMs` (`fastPollMs` while
 * signals do not reach it). A server that is not `current` (its heartbeat
 * may have lapsed) starts nothing beyond what it runs.
 */
export class SharedPlaces implements Places {
  readonly #db: Database;
  readonly #membership: Membership;
  readonly #signals: Signals;
  readonly #logger: Logger;
  readonly #maintenancePerSource: number;
  readonly #limitOf: (engine: string, statementLimit: number | null) => number;
  readonly #sources = new Map<string, SharedSource>();
  #listener: (datasourceId: string) => void = () => {};
  #poll: NodeJS.Timeout | null = null;
  #stopped = false;
  readonly #unsubscribe: () => void;

  constructor(deps: {
    db: Database;
    membership: Membership;
    signals: Signals;
    logger: Logger;
    maintenancePerSource: number;
    /** A source's statement limit: its own, or its engine's default. */
    limitOf: (engine: string, statementLimit: number | null) => number;
  }) {
    this.#db = deps.db;
    this.#membership = deps.membership;
    this.#signals = deps.signals;
    this.#logger = deps.logger;
    this.#maintenancePerSource = deps.maintenancePerSource;
    this.#limitOf = deps.limitOf;
    this.#unsubscribe = deps.signals.subscribe("novi_shares", (id) => {
      const source = this.#sources.get(id);
      if (source && (wantsMore(source) || holdsMore(source))) this.#rebalance(id);
    });
    deps.membership.onBeat(() => this.#beat());
    deps.membership.onRejoin(async () => {
      // Its rows went with its lapsed server row: it holds only what its statements use.
      for (const [id, source] of this.#sources) {
        source.held = { ...source.demand.running };
        source.published = "";
        this.#rebalance(id);
      }
    });
  }

  held(demand: SourceDemand): ByClass {
    let source = this.#sources.get(demand.id);
    if (!source) {
      source = {
        demand,
        held: noneByClass(),
        target: noneByClass(),
        balancing: null,
        again: false,
        idle: null,
        published: "",
      };
      this.#sources.set(demand.id, source);
    }
    source.demand = demand;
    if (wantsMore(source)) this.#rebalance(demand.id);
    else if (holdsIdle(source) && source.idle === null) {
      source.idle = setTimeout(() => {
        const current = this.#sources.get(demand.id);
        if (current) current.idle = null;
        if (current && holdsIdle(current)) this.#rebalance(demand.id);
      }, IDLE_MS);
      source.idle.unref();
    }
    if (!this.#membership.current || this.#stopped) return { ...demand.running };
    // What it holds, up to its part when that shrank (it gives the rest back as its
    // statements end, rather than starting its own waiting runs on them), and never
    // less than its statements use.
    const held = { ...source.held };
    for (const workClass of WORK_CLASSES) {
      const usable = Math.min(source.held[workClass], source.target[workClass]);
      held[workClass] = Math.max(usable, demand.running[workClass]);
    }
    return held;
  }

  onChange(listener: (datasourceId: string) => void): void {
    this.#listener = listener;
  }

  async stop(drainMs = 5_000): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe();
    if (this.#poll) clearTimeout(this.#poll);
    for (const source of this.#sources.values()) {
      if (source.idle) clearTimeout(source.idle);
    }
    await Promise.allSettled([...this.#sources.values()].map((source) => source.balancing));
    // Places its statements still use stay held, so no other server takes them while they run.
    const until = Date.now() + drainMs;
    const running = () =>
      [...this.#sources.values()].some((source) => total(source.demand.running) > 0);
    while (running() && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (running()) {
      this.#logger.warn(
        "A stopping server gave back its places at data sources while statements it started may still run there.",
      );
    }
    try {
      await this.#db.delete(sourceShares).where(eq(sourceShares.serverId, this.#membership.id));
    } catch (error) {
      this.#logger.warn("A stopping server could not give back its places at data sources.", {
        error,
      });
    }
  }

  /** Rebalances a source now, or right after the rebalance under way. */
  #rebalance(id: string): void {
    const source = this.#sources.get(id);
    if (!source || this.#stopped) return;
    if (source.balancing) {
      source.again = true;
      return;
    }
    source.balancing = (async () => {
      do {
        source.again = false;
        try {
          await this.#balance(id, source);
        } catch (error) {
          this.#logger.warn("Dividing a data source's places among servers failed.", {
            datasourceId: id,
            error,
          });
          break;
        }
      } while (source.again && !this.#stopped);
      source.balancing = null;
      this.#schedulePoll();
    })();
  }

  async #balance(id: string, source: SharedSource): Promise<void> {
    if (!this.#membership.current) return;
    const me = this.#membership.id;
    const before = { ...source.held };
    const demand = source.demand;
    const outcome = await this.#db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${SHARES_LOCK_SPACE}, hashtext(${id}))`);
      const [row] = await tx
        .select({
          engine: dataSources.engine,
          statementLimit: dataSources.statementLimit,
          now: sql<string>`(extract(epoch from now()) * 1000)::float8`,
        })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      if (!row) return null;
      const limit = this.#limitOf(row.engine, row.statementLimit);
      const caps = classCaps(limit, this.#maintenancePerSource);
      const others = await tx
        .select({
          server: sourceShares.serverId,
          workClass: sourceShares.workClass,
          held: sourceShares.held,
          wanted: sourceShares.wanted,
          waitingSince: sourceShares.waitingSince,
        })
        .from(sourceShares)
        .innerJoin(
          servers,
          and(eq(servers.id, sourceShares.serverId), gt(servers.expiresAt, sql`now()`)),
        )
        .where(and(eq(sourceShares.datasourceId, id), ne(sourceShares.serverId, me)));
      const nowEpoch = Number(row.now);
      const mine = demandsOf(me, demand, nowEpoch);
      const demands: Demand[] = [
        ...mine,
        ...others.map((other) => ({
          server: other.server,
          workClass: other.workClass,
          wanted: other.wanted,
          waitingSince: other.waitingSince?.getTime() ?? null,
        })),
      ];
      const given = allocate(limit, caps, demands);
      const target = noneByClass();
      for (const [index, entry] of mine.entries()) target[entry.workClass] = given[index] as number;
      const othersHeld = noneByClass();
      for (const other of others) othersHeld[other.workClass] += other.held;
      const held = settle(limit, caps, demand.running, target, othersHeld);
      for (const entry of mine) {
        const values = {
          held: held[entry.workClass],
          wanted: entry.wanted,
          waitingSince: entry.waitingSince === null ? null : new Date(entry.waitingSince),
        };
        if (values.held === 0 && values.wanted === 0) {
          await tx
            .delete(sourceShares)
            .where(
              and(
                eq(sourceShares.datasourceId, id),
                eq(sourceShares.serverId, me),
                eq(sourceShares.workClass, entry.workClass),
              ),
            );
        } else {
          await tx
            .insert(sourceShares)
            .values({ datasourceId: id, serverId: me, workClass: entry.workClass, ...values })
            .onConflictDoUpdate({
              target: [sourceShares.datasourceId, sourceShares.serverId, sourceShares.workClass],
              set: values,
            });
        }
      }
      const wantedText = mine.map((entry) => entry.wanted).join(",");
      return { held, target, wantedText };
    });
    if (outcome === null) {
      // The source is gone: nothing is held there any more.
      this.#sources.delete(id);
      return;
    }
    source.held = outcome.held;
    source.target = outcome.target;
    const gaveBack = WORK_CLASSES.some((c) => outcome.held[c] < before[c]);
    const short = WORK_CLASSES.some((c) => outcome.held[c] < outcome.target[c]);
    const wantsChanged = outcome.wantedText !== source.published;
    source.published = outcome.wantedText;
    if (WORK_CLASSES.some((c) => outcome.held[c] !== before[c])) this.#listener(id);
    // Others act on what changed: places given back, or a want they must make room for.
    if (gaveBack || (short && wantsChanged)) await this.#signals.publish("novi_shares", id);
    if (total(source.demand.running) === 0 && total(source.demand.waiting) === 0) {
      if (total(source.held) === 0) this.#sources.delete(id);
    }
  }

  /** On each heartbeat: publishes what it wants and takes or gives back its part of every source it uses. */
  async #beat(): Promise<void> {
    for (const id of this.#sources.keys()) this.#rebalance(id);
    await Promise.allSettled([...this.#sources.values()].map((source) => source.balancing));
  }

  /** Looks again at sources this server wants more of, until it has what it wants. */
  #schedulePoll(): void {
    if (this.#poll || this.#stopped) return;
    if (![...this.#sources.values()].some(wantsMore)) return;
    const timing = this.#membership.timing;
    this.#poll = setTimeout(
      () => {
        this.#poll = null;
        for (const [id, source] of this.#sources) {
          if (wantsMore(source)) this.#rebalance(id);
        }
        this.#schedulePoll();
      },
      this.#signals.listening ? timing.pollMs : timing.fastPollMs,
    );
    this.#poll.unref();
  }
}

/** Whether a source's runs want more places than this server holds there. */
function wantsMore(source: SharedSource): boolean {
  const { running, waiting } = source.demand;
  return WORK_CLASSES.some(
    (c) => waiting[c] > 0 && running[c] + waiting[c] > Math.max(source.held[c], running[c]),
  );
}

/** Whether this server holds more than its part, which another server may be waiting for. */
function holdsMore(source: SharedSource): boolean {
  return WORK_CLASSES.some(
    (c) => source.held[c] > Math.max(source.target[c], source.demand.running[c]),
  );
}

/** Whether this server holds places at a source that no statement uses and no run waits for. */
function holdsIdle(source: SharedSource): boolean {
  return WORK_CLASSES.some(
    (c) => source.held[c] > source.demand.running[c] && source.demand.waiting[c] === 0,
  );
}

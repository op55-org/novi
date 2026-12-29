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
 * **Division.** `allocate` bounds each class of work. In `settle`, a
 * contested place within a class goes to the server with the oldest
 * eligible request. A server never lets go of a place its statement is
 * using and takes only places no other server holds.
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

export const total = (counts: ByClass): number =>
  counts.question + counts.download + counts.maintenance;

/** How many statements a source runs at once when neither it nor its engine says. */
export { DEFAULT_STATEMENT_LIMIT } from "@novi/connectors";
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
  handOut(
    limit,
    caps,
    demands,
    given,
    (index) => (given[index] as number) < (demands[index] as Demand).wanted,
  );
  return given;
}

/**
 * Hands out up to `places` places, one at a time, to the demands `wants`
 * accepts whose class has room, adding to `counts` (what each holds so far,
 * in `demands`' order): to the server holding fewest so far, then the
 * longest-waiting, then by class (questions first) and server id. Class
 * room counts what `counts` holds already.
 */
function handOut(
  places: number,
  caps: ClassCaps,
  demands: readonly Demand[],
  counts: number[],
  wants: (index: number) => boolean,
): void {
  const byServer = new Map<string, number>();
  let others = 0;
  let maintenance = 0;
  for (const [index, demand] of demands.entries()) {
    const count = counts[index] as number;
    byServer.set(demand.server, (byServer.get(demand.server) ?? 0) + count);
    if (demand.workClass !== "question") others += count;
    if (demand.workClass === "maintenance") maintenance += count;
  }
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
  for (let left = places; left > 0; left--) {
    let best = -1;
    for (const [index, demand] of demands.entries()) {
      if (!wants(index)) continue;
      if (demand.workClass !== "question" && others >= caps.others) continue;
      if (demand.workClass === "maintenance" && maintenance >= caps.maintenance) continue;
      if (best < 0 || comesBefore(index, best)) best = index;
    }
    if (best < 0) return;
    const chosen = demands[best] as Demand;
    counts[best] = (counts[best] as number) + 1;
    byServer.set(chosen.server, (byServer.get(chosen.server) ?? 0) + 1);
    if (chosen.workClass !== "question") others++;
    if (chosen.workClass === "maintenance") maintenance++;
  }
}

/**
 * The places server `me` holds after a round: what its statements use, and
 * of the places no server holds, those handed to it. `demands` are every
 * server's, `given` the division of them (`allocate`), and `holding` what
 * each holds now: the others as their rows say, `me` what it runs. The
 * free places are handed out by class within the division. Where
 * servers compete in one class only their first requests are known,
 * so grant one contested place at a time. Every server computes the same
 * hand-out from the same rows. Never less than what the server
 * runs.
 */
export function settle(
  limit: number,
  caps: ClassCaps,
  demands: readonly Demand[],
  given: readonly number[],
  holding: readonly number[],
  me: string,
): ByClass {
  const counts = [...holding];
  const free = limit - counts.reduce((sum, count) => sum + count, 0);
  handOut(
    Math.max(0, free),
    caps,
    demands,
    counts,
    (index) => (counts[index] as number) < (given[index] as number),
  );
  // The division decides which classes have room. Within a class give a
  // newly free place to the oldest eligible head, even when its server
  // already runs more than an equal share. Only the head is published,
  // so ask for the next one before assigning another contested place.
  if (free > 0)
    for (const workClass of WORK_CLASSES) {
      let first: Demand | undefined;
      let contenders = 0;
      let available = false;
      for (const [index, entry] of demands.entries()) {
        if (entry.workClass !== workClass) continue;
        const used = holding[index] as number;
        if ((counts[index] as number) > used) available = true;
        if (entry.wanted <= used || entry.waitingSince === null) continue;
        contenders++;
        if (
          !first ||
          entry.waitingSince < (first.waitingSince ?? Infinity) ||
          (entry.waitingSince === first.waitingSince && entry.server < first.server)
        )
          first = entry;
      }
      if (available && contenders > 1) {
        for (const [index, entry] of demands.entries()) {
          if (entry.workClass === workClass)
            counts[index] = (holding[index] as number) + (entry === first ? 1 : 0);
        }
      }
    }
  const held = noneByClass();
  for (const [index, demand] of demands.entries()) {
    if (demand.server === me) held[demand.workClass] += counts[index] as number;
  }
  return held;
}

/** What this server runs and has waiting at one source, as the run gate counts it. */
export interface SourceDemand {
  id: string;
  /** The source's statement limit, as the run read it. */
  limit: number;
  /** The source's revision that limit is of, where the gate knows it. */
  revision?: number | undefined;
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
  /** An older division cannot be used for new work after a limit change. */
  revised?(id: string, revision: number): void;
  /** Called where the database no longer has a revision it was told of, with what it has. */
  onLost?(listener: (datasourceId: string, limit: number, revision: number) => void): void;
  /** Sets what is called with a source's id when what this server holds there changed. */
  onChange(listener: (datasourceId: string) => void): void;
  /**
   * Starts nothing more, and lets go of everything held once this server's
   * statements have ended (or after `drainMs`).
   */
  stop(drainMs?: number): Promise<void>;
}

/**
 * Demands of this server, for `allocate`, with waits as whole epoch
 * milliseconds measured from `now`. `epochOf`, when given, turns a wait's
 * start into epoch milliseconds instead, so that one run's start is the same
 * number in every division this server computes and in the row others read.
 */
function demandsOf(
  server: string,
  demand: SourceDemand,
  nowEpoch: number,
  epochOf?: (since: number) => number,
): Demand[] {
  const elapsed = performance.now();
  return WORK_CLASSES.map((workClass) => {
    const since = demand.waitingSince[workClass];
    return {
      server,
      workClass,
      wanted: demand.running[workClass] + demand.waiting[workClass],
      waitingSince:
        since === null ? null : (epochOf?.(since) ?? Math.floor(nowEpoch - (elapsed - since))),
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
    const { running, waiting, limit } = demand;
    // With no other class asking, questions can take every spare place.
    // Do not divide a thousand occupied places again at every return.
    if (!waiting.download && !waiting.maintenance) {
      const spare = Math.max(0, limit - total(running));
      return { ...running, question: running.question + Math.min(waiting.question, spare) };
    }
    const caps = classCaps(demand.limit, this.#maintenancePerSource);
    const demands = demandsOf("local", demand, Date.now());
    const given = allocate(demand.limit, caps, demands);
    const holding = demands.map((entry) => demand.running[entry.workClass]);
    return settle(demand.limit, caps, demands, given, holding, "local");
  }

  onChange(): void {}

  async stop(): Promise<void> {}
}

/** One source's places as a shared server keeps them. */
interface SharedSource {
  /** The limit revision used by the last division, and the earliest now safe to use. */
  revision: number;
  required: number;
  demand: SourceDemand;
  /** What its rows say it holds, as last committed. */
  held: ByClass;
  /** Its part, by the last division it computed. */
  target: ByClass;
  /**
   * From a rebalance's snapshot until it has committed (or failed): what
   * ran at the snapshot, the most the gate may use meanwhile, so the rows
   * it commits never say less than what runs. Also set when a statement
   * ends while another server wants places: the place it leaves waits for
   * the division to be computed again, since it may be that server's.
   */
  capped: ByClass | null;
  /** What set `capped`: only the rebalance that set it, or one after, lifts it. */
  capOwner: object | null;
  /** The rebalance under way, if any, and whether another must follow it. */
  balancing: Promise<void> | null;
  again: boolean;
  /**
   * Whether the rebalance under way has begun reading the other servers'
   * rows. One asked for before then needs no round of its own: those rows
   * (committed before another server signalled) and the snapshot of what
   * runs, taken after them, include whatever asked for it.
   */
  snapshotted: boolean;
  /** A rebalance due soon, to give back places no statement is using. */
  idle: NodeJS.Timeout | null;
  /** A rebalance due again after one that failed (its lock not had in time, the database lost). */
  retry: NodeJS.Timeout | null;
  /** What its rows say it wants, as the last rebalance that committed wrote; null before one. */
  published: ByClass | null;
  /** What the latest rebalance took as wanted at its snapshot, under way or done. */
  asked: ByClass | null;
  /** Heads at the snapshot. A return can change the order without changing demand. */
  heads: SourceDemand["waitingSince"] | null;
  /** What `held` last answered for the source, so the gate is told when that changes. */
  told: ByClass;
  /**
   * When each waiting run began to wait, by its start on this server's
   * monotonic clock, as whole epoch milliseconds fixed the first time a
   * division counts it: what this server uses for itself is then exactly
   * what its row tells the others, and every server orders waits alike.
   */
  epochs: Map<number, number>;
  /**
   * Whether, at the last rebalance, another server wanted more places than
   * it held: until one says otherwise, each statement that ends here is a
   * moment to divide again, since the place it leaves may be that server's.
   */
  contended: boolean;
}

/** The space of the advisory locks a rebalance takes, one per source; any other user of two-key advisory locks must avoid it. */
export const SHARES_LOCK_SPACE = 736_684;
/** How long a rebalance waits for its source's lock before it gives up and tries again, in milliseconds. */
export const SHARES_LOCK_TIMEOUT_MS = 2_000;
/** How long a place no statement uses is kept for a run that may come, before it is given back. */
const IDLE_MS = 100;

/** Thrown by a rebalance whose transaction found this server's row lapsed by the database's clock. */
class Lapsed extends Error {}

/**
 * Places in PostgreSQL mode: each server's part of each source's limit is
 * a row in `source_shares`, written only by that server, inside a
 * transaction (read committed) holding the source's advisory lock, after
 * reading the parts of the servers that are up. The parts written add up to
 * at most the limit, so what the servers hold together does too.
 *
 * - **Dividing.** Every rebalance computes the whole division from the rows
 *   (`allocate`), and takes only room no other server holds, where the
 *   hand-out of that room in the division's order gives it to this server,
 *   so a server owed a place gets it once the server over its part lets go,
 *   and two owed more never both leave it for the other.
 * - **The snapshot.** A rebalance takes what this server runs, once it holds
 *   the lock, as the least its row may say; from then until the commit the
 *   gate starts nothing beyond what ran then (`capped`), so a run admitted
 *   meanwhile is never missing from the row others read.
 * - **When.** A server rebalances a source when its runs want more than it
 *   holds (and what they want changed); at once when it holds more than its
 *   part or its row says it wants more than it does, judged again as each
 *   round commits; shortly after a place falls idle; when another server
 *   signals a change while it holds or wants places there; on each heartbeat
 *   while it keeps the source; and, while it wants more than it holds, every
 *   `pollMs` (`fastPollMs` while signals do not reach it). One that fails is
 *   tried again after a poll interval: waiting for the lock is limited
 *   (`SHARES_LOCK_TIMEOUT_MS`).
 * - **One source, one round at a time.** Its rounds for a source run one
 *   after another, on the one record it keeps of the source, and it forgets
 *   the source only after a round removed its rows and none is due
 *   (`#forget`). Every row it has is thus rewritten by its next round.
 * - **Told.** The gate is told whenever what any class may use changes.
 * - A server that is not `current` (its heartbeat may have lapsed) starts
 *   nothing beyond what it runs, and a rebalance that finds its row lapsed
 *   by the database's clock writes nothing and says so to the membership.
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
  #lostListener: (datasourceId: string, limit: number, revision: number) => void = () => {};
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
      // Another server's want or return may change this one's part.
      if (source && (total(source.held) > 0 || wantsMore(source))) this.#rebalance(id);
    });
    deps.membership.onBeat(() => this.#beat());
    deps.membership.onRejoin(() => {
      // Its rows went with its lapsed server row, so it holds nothing: the gate starts nothing
      // beyond what runs, and a place a statement gives back is not used again, until the
      // rebalance after the heartbeat writes what it holds.
      for (const source of this.#sources.values()) {
        source.held = noneByClass();
        source.published = null;
        source.asked = null;
      }
    });
  }

  held(demand: SourceDemand): ByClass {
    let source = this.#sources.get(demand.id);
    if (!source) {
      // A source it does not keep has no rows (`#forget`): nothing to hold, ask, or give back.
      if (total(demand.running) === 0 && total(demand.waiting) === 0) return noneByClass();
      source = {
        revision: 0,
        required: demand.revision ?? 0,
        demand,
        held: noneByClass(),
        target: noneByClass(),
        capped: null,
        capOwner: null,
        balancing: null,
        again: false,
        snapshotted: false,
        idle: null,
        retry: null,
        published: null,
        asked: null,
        heads: null,
        told: noneByClass(),
        epochs: new Map(),
        contended: false,
      };
      this.#sources.set(demand.id, source);
    }
    const ended = total(demand.running) < total(source.demand.running);
    source.demand = demand;
    if (ended && (source.contended || total(demand.waiting) > 0) && !this.#stopped) {
      source.capped = minOf(source.capped, demand.running);
      source.capOwner = {};
      this.#rebalance(demand.id);
    }
    this.#consider(demand.id, source);
    const usable = this.#usable(source);
    source.told = usable;
    return usable;
  }

  revised(id: string, revision: number): void {
    const source = this.#sources.get(id);
    if (!source || source.revision >= revision) return;
    source.required = revision;
    this.#rebalance(id);
  }

  onChange(listener: (datasourceId: string) => void): void {
    this.#listener = listener;
  }

  onLost(listener: (datasourceId: string, limit: number, revision: number) => void): void {
    this.#lostListener = listener;
  }

  async stop(drainMs = 3_000): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe();
    if (this.#poll) clearTimeout(this.#poll);
    for (const source of this.#sources.values()) {
      if (source.idle) clearTimeout(source.idle);
      if (source.retry) clearTimeout(source.retry);
    }
    await Promise.allSettled([...this.#sources.values()].map((source) => source.balancing));
    // Places its statements still use stay held, so no other server takes them while they run.
    const until = performance.now() + drainMs;
    const running = () =>
      [...this.#sources.values()].some((source) => total(source.demand.running) > 0);
    while (running() && performance.now() < until) {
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

  /** What the gate may use at a source now. */
  #usable(source: SharedSource): ByClass {
    const { running } = source.demand;
    if (!this.#membership.current || this.#stopped || source.revision < source.required)
      return { ...running };
    // What it holds, up to its part when that shrank (it gives the rest back as its
    // statements end, rather than starting its own waiting runs on them), and up to what
    // ran at the snapshot of a rebalance under way; never less than what runs.
    const usable = noneByClass();
    for (const workClass of WORK_CLASSES) {
      let places = Math.min(source.held[workClass], source.target[workClass]);
      if (source.capped) places = Math.min(places, source.capped[workClass]);
      usable[workClass] = Math.max(places, running[workClass]);
    }
    return usable;
  }

  /** Tells the gate when what it may use at a source changed since it last asked. */
  #tell(id: string, source: SharedSource): void {
    const usable = this.#usable(source);
    if (WORK_CLASSES.some((c) => usable[c] !== source.told[c])) {
      source.told = usable;
      this.#listener(id);
    }
  }

  /** Rebalances now when the source's runs need it, or gives back an idle place soon. */
  #consider(id: string, source: SharedSource): void {
    const { running, waiting } = source.demand;
    const wanted = wantedOf(source.demand);
    const asked = source.asked;
    const published = source.published;
    const needsMore = WORK_CLASSES.some(
      (c) =>
        waiting[c] > 0 &&
        wanted[c] > Math.max(source.held[c], running[c]) &&
        (asked === null ||
          asked[c] !== wanted[c] ||
          source.heads?.[c] !== source.demand.waitingSince[c]),
    );
    // A row saying it wants more than it does, beyond what it holds, keeps others from room.
    const overstates =
      published !== null &&
      WORK_CLASSES.some((c) => published[c] > wanted[c] && source.held[c] < published[c]);
    if (needsMore || holdsMore(source) || overstates) {
      this.#rebalance(id);
      return;
    }
    if (holdsIdle(source) && source.idle === null) {
      source.idle = setTimeout(() => {
        const current = this.#sources.get(id);
        if (current) current.idle = null;
        if (current && holdsIdle(current)) this.#rebalance(id);
      }, IDLE_MS);
      source.idle.unref();
    }
  }

  /** Rebalances a source now, or right after the rebalance under way. */
  #rebalance(id: string): void {
    const source = this.#sources.get(id);
    if (!source || this.#stopped) return;
    if (source.retry) {
      clearTimeout(source.retry);
      source.retry = null;
    }
    if (source.balancing) {
      if (source.snapshotted) source.again = true;
      return;
    }
    source.balancing = (async () => {
      let failed = false;
      do {
        source.again = false;
        source.snapshotted = false;
        try {
          await this.#balance(id, source);
        } catch (error) {
          failed = true;
          if (error instanceof Lapsed) this.#membership.lapsed();
          else if (lockTimedOut(error)) {
            this.#logger.warn(
              "Dividing a data source's places among servers waited too long for another server; it tries again.",
              { datasourceId: id },
            );
          } else {
            this.#logger.warn("Dividing a data source's places among servers failed.", {
              datasourceId: id,
              error,
            });
          }
          break;
        }
      } while (source.again && !this.#stopped);
      source.balancing = null;
      if (failed && !this.#stopped && this.#sources.get(id) === source) {
        source.retry = setTimeout(() => {
          source.retry = null;
          this.#rebalance(id);
        }, this.#interval());
        source.retry.unref();
      }
      this.#schedulePoll();
      this.#tell(id, source);
      this.#forget(id, source);
    })();
  }

  /**
   * Forgets a source this server no longer uses, once nothing of it is left: no round under
   * way or due, no runs, nothing held, and no row saying it wants places. A row left behind
   * would keep those places from every other server, since only the rounds of a source this
   * server keeps rewrite it; and a round still to come must find the source it divides here,
   * or a later run's want is written by one round and overwritten by another.
   */
  #forget(id: string, source: SharedSource): void {
    if (this.#sources.get(id) !== source || source.balancing !== null || source.retry !== null) {
      return;
    }
    const { running, waiting } = source.demand;
    if (total(running) > 0 || total(waiting) > 0 || total(source.held) > 0) return;
    if (source.published !== null && total(source.published) > 0) return;
    if (source.idle) clearTimeout(source.idle);
    this.#sources.delete(id);
  }

  async #balance(id: string, source: SharedSource): Promise<void> {
    if (!this.#membership.current) return;
    const me = this.#membership.id;
    const before = { ...source.held };
    const publishedBefore = source.published;
    const headsBefore = source.heads;
    const required = source.required;
    const owner = {};
    const lift = () => {
      if (source.capOwner !== owner) return;
      source.capped = null;
      source.capOwner = null;
    };
    let written: ByClass | null = null;
    let outcome: {
      revision: number;
      limit: number;
      held: ByClass;
      target: ByClass;
      wanted: ByClass;
    } | null;
    try {
      outcome = await this.#db.transaction(
        async (tx) => {
          await tx.execute(
            sql`select set_config('lock_timeout', ${String(SHARES_LOCK_TIMEOUT_MS)}, true)`,
          );
          await tx.execute(
            sql`select pg_advisory_xact_lock(${SHARES_LOCK_SPACE}, hashtext(${id}))`,
          );
          const [row] = await tx
            .select({
              engine: dataSources.engine,
              revision: dataSources.revision,
              statementLimit: dataSources.statementLimit,
              now: sql<string>`(extract(epoch from clock_timestamp()) * 1000)::float8`,
              // By the database's clock, in this statement: a server whose clocks did not
              // see time pass (it was suspended) learns here that its row lapsed.
              current: sql<boolean>`exists (select 1 from ${servers} where ${servers.id} = ${me} and ${servers.expiresAt} > now())`,
            })
            .from(dataSources)
            .where(eq(dataSources.id, id));
          if (!row) return null;
          if (!row.current) throw new Lapsed();
          // Pair a database reading taken after the lock with our monotonic
          // clock before any further round trips. Lock time is not queue age.
          const elapsed = performance.now();
          const limit = this.#limitOf(row.engine, row.statementLimit);
          const caps = classCaps(limit, this.#maintenancePerSource);
          // From here a round asked for needs a round of its own: what asked for it may come
          // after the rows read next, or after the snapshot of what runs.
          source.snapshotted = true;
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
          // The snapshot, taken holding the lock: what runs now is the least the row may say,
          // and the gate starts nothing beyond it until the commit is known.
          const demand = source.demand;
          const running = { ...demand.running };
          source.capped = running;
          source.capOwner = owner;
          const nowEpoch = Number(row.now);
          const starts = new Set(Object.values(demand.waitingSince));
          for (const since of source.epochs.keys()) {
            if (!starts.has(since)) source.epochs.delete(since);
          }
          const mine = demandsOf(me, demand, nowEpoch, (since) => {
            let epoch = source.epochs.get(since);
            if (epoch === undefined) {
              epoch = Math.floor(nowEpoch - (elapsed - since));
              source.epochs.set(since, epoch);
            }
            return epoch;
          });
          source.asked = wantedOf(demand);
          source.heads = demand.waitingSince;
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
          for (const [index, entry] of mine.entries()) {
            target[entry.workClass] = given[index] as number;
          }
          // Room another server holds is not this server's to take; of the room nobody holds,
          // it takes what the division hands it first.
          const holding = [
            ...mine.map((entry) => running[entry.workClass]),
            ...others.map((other) => other.held),
          ];
          const held = settle(limit, caps, demands, given, holding, me);
          for (const c of WORK_CLASSES) {
            if (held[c] > running[c]) target[c] = Math.max(target[c], held[c]);
          }
          // After a decrease, statements allowed to finish can still exceed
          // the limit. Even an uncontested place must be divided again at
          // release until the other servers' holdings fit.
          const used = noneByClass();
          demands.forEach((entry, index) => {
            used[entry.workClass] += holding[index] as number;
          });
          source.contended =
            others.some((other) => other.wanted > other.held) ||
            total(used) > limit ||
            used.maintenance + used.download > caps.others ||
            used.maintenance > caps.maintenance;
          written = held;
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
                  target: [
                    sourceShares.datasourceId,
                    sourceShares.serverId,
                    sourceShares.workClass,
                  ],
                  set: values,
                });
            }
          }
          return { revision: row.revision, limit, held, target, wanted: wantedOf(demand) };
        },
        // What it reads after taking the lock is what is committed then, whatever the
        // database's default isolation is.
        { isolationLevel: "read committed" },
      );
    } catch (error) {
      // Whether the rows were written is not known: hold no more than either says.
      const maybe = written as ByClass | null;
      if (maybe !== null) {
        for (const c of WORK_CLASSES) source.held[c] = Math.min(source.held[c], maybe[c]);
      }
      lift();
      throw error;
    }
    lift();
    if (outcome === null) {
      // The source is gone, and its rows with it: nothing is held or wanted there.
      source.held = noneByClass();
      source.target = noneByClass();
      source.published = noneByClass();
      return;
    }
    source.revision = outcome.revision;
    // A revision is told once it is committed, so a round that began after it was told and reads
    // one from before it reads a database that lost it: what the database says holds.
    const lost = source.revision < source.required && source.required === required;
    if (lost) source.required = source.revision;
    else if (source.revision < source.required) source.again = true;
    source.held = outcome.held;
    source.target = outcome.target;
    source.published = outcome.wanted;
    const gaveBack = WORK_CLASSES.some((c) => outcome.held[c] < before[c]);
    const unmet = WORK_CLASSES.some((c) => outcome.held[c] < outcome.wanted[c]);
    const wantsChanged =
      publishedBefore === null ||
      WORK_CLASSES.some(
        (c) => outcome.wanted[c] !== publishedBefore[c] || headsBefore?.[c] !== source.heads?.[c],
      );
    const wantsLess =
      publishedBefore !== null && WORK_CLASSES.some((c) => outcome.wanted[c] < publishedBefore[c]);
    if (lost) this.#lostListener(id, outcome.limit, outcome.revision);
    this.#tell(id, source);
    // Others act on what changed: places given back; a want this server holds too little for,
    // which a server holding places must know of even when the division owes this one
    // nothing yet (it then divides again as each of its statements ends); or a want that no
    // longer keeps them from room.
    if (gaveBack || (wantsChanged && (unmet || wantsLess))) {
      await this.#signals.publish("novi_shares", id);
    }
    // What its runs did meanwhile, judged against what was committed: a want the row lacks or
    // overstates, or a place it holds beyond its part, makes another round follow this one.
    this.#consider(id, source);
  }

  /** On each heartbeat: publishes what it wants and takes or gives back its part of every source it uses. */
  async #beat(): Promise<void> {
    for (const id of this.#sources.keys()) this.#rebalance(id);
    await Promise.allSettled([...this.#sources.values()].map((source) => source.balancing));
  }

  #interval(): number {
    const timing = this.#membership.timing;
    return this.#signals.listening ? timing.pollMs : timing.fastPollMs;
  }

  /** Looks again at sources this server wants more of, until it has what it wants. */
  #schedulePoll(): void {
    if (this.#poll || this.#stopped) return;
    if (![...this.#sources.values()].some(wantsMore)) return;
    this.#poll = setTimeout(() => {
      this.#poll = null;
      for (const [id, source] of this.#sources) {
        if (wantsMore(source)) this.#rebalance(id);
      }
      this.#schedulePoll();
    }, this.#interval());
    this.#poll.unref();
  }
}

/** The lesser of two counts in each class; `counts` when there is no cap yet. */
function minOf(cap: ByClass | null, counts: ByClass): ByClass {
  const out = { ...counts };
  if (cap !== null) for (const c of WORK_CLASSES) out[c] = Math.min(cap[c], counts[c]);
  return out;
}

/** What a source's runs want of each class: those running and those waiting. */
function wantedOf(demand: SourceDemand): ByClass {
  const wanted = noneByClass();
  for (const c of WORK_CLASSES) wanted[c] = demand.running[c] + demand.waiting[c];
  return wanted;
}

/** Whether a source's runs want more places than this server holds there. */
function wantsMore(source: SharedSource): boolean {
  const { running, waiting } = source.demand;
  return WORK_CLASSES.some(
    (c) => waiting[c] > 0 && running[c] + waiting[c] > Math.max(source.held[c], running[c]),
  );
}

/** Whether this server holds more than its part and its statements use, which another server may be owed. */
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

/** Whether an error is PostgreSQL's for a lock not had within `lock_timeout` (SQLSTATE 55P03). */
function lockTimedOut(error: unknown): boolean {
  for (let current = error; typeof current === "object" && current !== null; ) {
    if ((current as { code?: unknown }).code === "55P03") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

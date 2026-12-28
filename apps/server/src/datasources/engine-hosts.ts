import { randomUUID } from "node:crypto";
import { type EngineEnd, HostGroup, type SourceEngineEnd } from "@novi/connectors";
import type { Clock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";

/** What an engine's exit says to do, beside its cause: nothing where only the engine knows why. */
export function engineAdvice({ cause }: EngineEnd): string {
  return cause === "memory"
    ? " The system ended it because no memory was left: give the server more, or have it do less at once."
    : "";
}

/** An engine's exit for the operator, without the work's key, paths, statements or values. */
export function engineWarning(
  logger: Logger,
  work:
    | "writing a synced copy"
    | "reading an uploaded file"
    | "creating sample data"
    | "combining data sources",
  datasourceId?: string,
) {
  return (end: EngineEnd) =>
    logger.warn(`An engine process ended while ${work}.${engineAdvice(end)}`, {
      datasourceId,
      cause: end.cause,
      signal: end.signal,
      code: end.code,
      waiting: end.waiting,
    });
}

/** The execution starter holds its lease through any outstanding stop. */
export interface EngineRun {
  runId: string;
  person: string;
  waiting(message: string | undefined): void;
}

// Keep repeated failures away from the shared host through a burst of
// retries, without making a single failure cost a person a host all day.
const APART_MS = 10 * 60_000;

/** One data source on this server, across settings and published copies. */
export class SourceHosts {
  readonly hosts = new HostGroup();
  readonly runs = new Map<string, EngineRun>();
  readonly #owners = new Map<string, { token: symbol; leases: number }>();
  readonly #apart = new Map<string, { key: string; until: number }>();
  readonly #clock: Clock;
  #timer?: NodeJS.Timeout;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** Keep an opaque identity only while this person has leases, including outstanding stops. */
  register(run: EngineRun): () => void {
    const owner = this.#owners.get(run.person) ?? { token: Symbol(), leases: 0 };
    owner.leases++;
    this.#owners.set(run.person, owner);
    this.runs.set(run.runId, run);
    return () => {
      this.runs.delete(run.runId);
      if (--owner.leases === 0) this.#owners.delete(run.person);
    };
  }

  owner(runId: string): symbol | undefined {
    const run = this.runs.get(runId);
    return run && this.#owners.get(run.person)?.token;
  }

  key(runId: string): string | undefined {
    const run = this.runs.get(runId);
    const apart = run && this.#apart.get(run.person);
    return apart && apart.until > this.#clock.now().getTime() ? apart.key : undefined;
  }

  /** Record everyone still running before a waiting statement can take a turn. */
  ended(end: SourceEngineEnd): number {
    const people = new Set<string>();
    for (const id of end.runIds) {
      const run = this.runs.get(id);
      if (run) people.add(run.person);
    }
    if (end.shared && people.size) {
      const now = this.#clock.now().getTime();
      for (const person of people) {
        const key = this.#apart.get(person)?.key ?? randomUUID();
        this.#apart.set(person, { key, until: now + APART_MS });
      }
      this.#schedule(now);
      this.hosts.changed();
    }
    return people.size;
  }

  // A download may still be waiting for a host when its time apart ends.
  #schedule(now: number): void {
    clearTimeout(this.#timer);
    let next = Infinity;
    for (const [person, { key, until }] of this.#apart) {
      // If a long cursor outlives the ten minutes, a later exit must reuse
      // its key. At most the group's two members can keep expired keys.
      if (until > now) next = Math.min(next, until);
      else if (!this.hosts.owns(key)) this.#apart.delete(person);
    }
    if (next < Infinity) {
      this.#timer = setTimeout(() => {
        this.#schedule(this.#clock.now().getTime());
        this.hosts.changed();
      }, next - now).unref();
    }
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#apart.clear();
  }
}

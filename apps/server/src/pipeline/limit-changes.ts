import { NoviError, newId } from "@novi/core";
import { eq, like, sql } from "drizzle-orm";
import { z } from "zod";
import { inIds } from "../db/arrays.ts";
import type { Database, Executor } from "../db/database.ts";
import { BUSY_MESSAGE } from "../db/errors.ts";
import { dataSources, servers, settings } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { RunGate } from "./limits.ts";
import type { SharedDeps } from "./pipeline.ts";

// An in-flight setting has a key of its own, even for two edits to the
// same source. Its creation time on the database clock never moves.
const PENDING = "source-limit-change/";
const pendingLimit = z.strictObject({
  version: z.literal(1),
  source: z.uuid(),
  acknowledged: z.array(z.string()),
});
const acknowledged = sql`(${settings.value} -> ${"acknowledged"}::text)`;
const expired = (ms: number) =>
  sql<boolean>`${settings.updatedAt} + make_interval(secs => ${ms / 1000}) <= now()`;

type Saved = { saved: { limit: number; revision: number } | null };

/**
 * Hold dispatch during a change of statement limit. This is work on the
 * rare save, so a run using a place the server already holds needs no trip
 * to the application database. Neither the source row nor a connection is
 * held while the writer waits for the other servers.
 *
 * Each live server pauses before acknowledging. The writer consumes the
 * edit in the transaction that saves the limit. A server resumes only
 * after it sees the edit gone and reads the committed limit. A writer
 * that died leaves an edit which any server can take away after one lease;
 * a late writer then cannot commit. A signal only hurries the next look.
 */
export class LimitChanges {
  readonly #gate: RunGate;
  readonly #shared: SharedDeps | null;
  readonly #paused = new Map<string, { source: string; resume: () => void }>();
  #rejoin: object | null = null;
  #reading: Promise<void> = Promise.resolve();
  #unsubscribe?: () => void;
  #stopped = false;

  constructor(gate: RunGate, shared: SharedDeps | null) {
    this.#gate = gate;
    this.#shared = shared;
    if (!shared) return;
    shared.membership.onRejoin(() => {
      this.#rejoin = {};
      gate.rejoining(true);
    });
    shared.membership.onBeat(async () => {
      await this.#refresh(shared);
      gate.renewed();
    });
  }

  /** After joining and before serving: even an edit already under way applies here. */
  async start(): Promise<void> {
    const shared = this.#shared;
    if (!shared) return;
    this.#unsubscribe = shared.signals.subscribe("novi_limits", () => {
      void this.#refresh(shared).catch(() =>
        shared.logger.warn(
          "Checking data source limits failed. The server will check again on its next heartbeat.",
        ),
      );
    });
    await this.#refresh(shared);
  }

  /** Stop listening and finish the read under way. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe?.();
    await this.#reading;
  }

  /** Run the same revision-checked update as for other changes, under the dispatch pause. */
  async save<T extends Saved>(
    db: Database,
    source: string,
    update: (tx: Executor) => Promise<T>,
  ): Promise<T> {
    const shared = this.#shared;
    if (!shared) {
      const resume = this.#gate.pause(source);
      try {
        const result = await transaction(db, update);
        if (result.saved) this.#gate.saved(source, result.saved.limit, result.saved.revision);
        return result;
      } finally {
        resume();
      }
    }
    const id = PENDING + newId(shared.clock.now().getTime());
    const { membership, signals } = shared;
    const { leaseMs, fastPollMs } = membership.timing;
    await db.insert(settings).values({
      key: id,
      value: pendingLimit.parse({ version: 1, source, acknowledged: [] }),
      updatedAt: sql`now()`,
    });
    let committed = false;
    try {
      await signals.publish("novi_limits", source);
      await this.#refresh(shared);
      for (;;) {
        // A server joining after this read sees either the pause or the saved
        // value before it can serve. A server rejoining reads all limits.
        const [edit] = await db
          .select({
            ready: sql<boolean>`not exists (select 1 from ${servers} where ${servers.expiresAt} > now() and not jsonb_exists(${acknowledged}, ${servers.id}))`,
            expired: expired(leaseMs),
          })
          .from(settings)
          .where(eq(settings.key, id));
        if (!edit || edit.expired || !membership.current)
          throw new NoviError("unavailable", BUSY_MESSAGE);
        if (edit.ready) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, fastPollMs)));
      }
      const result = await transaction(db, async (tx) => {
        const [permit] = await tx
          .delete(settings)
          .where(eq(settings.key, id))
          .returning({ id: settings.key });
        if (!permit) throw new NoviError("unavailable", BUSY_MESSAGE);
        return update(tx);
      });
      committed = true;
      return result;
    } finally {
      try {
        if (!committed) await db.delete(settings).where(eq(settings.key, id));
        await signals.publish("novi_limits", source);
        await this.#refresh(shared);
      } catch {
        shared.logger.warn(
          "A data source limit could not be checked after a save. The servers will check again on their next heartbeat.",
        );
      }
    }
  }

  /** Serialize the reads so a reply sent before a pause can never lift it. */
  #refresh(shared: SharedDeps): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const next = this.#reading.then(() => this.#read(shared));
    this.#reading = next.catch(() => {});
    return next;
  }

  async #read({ db, membership, limitOf }: SharedDeps): Promise<void> {
    const rejoin = this.#rejoin;
    const rows = await db
      .select({
        id: settings.key,
        value: settings.value,
        expired: expired(membership.timing.leaseMs),
      })
      .from(settings)
      .where(like(settings.key, `${PENDING}%`));
    const done = new Map(this.#paused);
    for (const row of rows) {
      if (row.expired) {
        await db.delete(settings).where(eq(settings.key, row.id));
        continue;
      }
      const edit = pendingLimit.parse(row.value);
      done.delete(row.id);
      // A lost answer can still mean the acknowledgement was written.
      // Stay paused on failure. The next read checks the row itself.
      if (!this.#paused.has(row.id)) {
        this.#paused.set(row.id, { source: edit.source, resume: this.#gate.pause(edit.source) });
      }
      if (!edit.acknowledged.includes(membership.id))
        await db
          .update(settings)
          .set({
            // Append under the row lock, preserving concurrent replies.
            value: sql`jsonb_set(${settings.value}, array[${"acknowledged"}::text], ${acknowledged} || to_jsonb(${membership.id}::text))`,
          })
          .where(eq(settings.key, row.id));
    }
    if (!done.size && !rejoin) return;
    const sources = await db
      .select({
        id: dataSources.id,
        engine: dataSources.engine,
        limit: dataSources.statementLimit,
        revision: dataSources.revision,
      })
      .from(dataSources)
      .where(
        rejoin
          ? undefined
          : inIds(
              dataSources.id,
              Array.from(done.values(), (entry) => entry.source),
            ),
      );
    for (const source of sources)
      this.#gate.saved(source.id, limitOf(source.engine, source.limit), source.revision);
    for (const [id, entry] of done) {
      this.#paused.delete(id);
      entry.resume();
    }
    if (rejoin && rejoin === this.#rejoin) {
      this.#rejoin = null;
      this.#gate.rejoining(false);
    }
  }
}

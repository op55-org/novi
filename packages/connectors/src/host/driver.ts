import { createHash } from "node:crypto";
import { type FormValue, NoviError } from "@novi/core/engine";
import { ResourcePool } from "../pool.ts";
import { CONFIRMED, RunControl, untilStopped } from "../run-control.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  IntrospectOptions,
  RunOptions,
  RunRequest,
} from "../types.ts";
import { restarted } from "./channel.ts";
import { type IdleHosts, idleHosts } from "./idle.ts";
import { oneProcessor } from "./memory.ts";
import { type EngineHost, GRACE_MS, HostLauncher, IDLE_MS } from "./process.ts";
import type { ServerCalls, Session, Source } from "./protocol.ts";
import { runHosted, type StatementLease, stopStream } from "./run.ts";
import { HostGroup, inTurn, type Rest, type SharedPool, Slot, type Start } from "./slots.ts";

/** One pool per data source. Exclusive hosts run a single operation at a time. */
export interface Hosting {
  entry: URL;
  languages: readonly string[];
  /** Check settings before admission. The driver's own checks run again inside each host. */
  configure(
    config: FormValue,
    context: ConnectContext,
  ): {
    exclusive?: number;
    /**
     * For a host its operations share: how many it works on at once (its
     * engine's connections). More wait here for one to end, where a run
     * that waits holds no room and no request to the host is running out
     * its time; unset where the host makes none wait.
     */
    atOnce?: number;
    nativeMb?: number;
    settings?: unknown;
  };
  idleMs?: number;
  /** The processes its own make room beside: the server's, unless a test gives others. */
  idle?: IdleHosts;
}

/** Register the public driver without importing its engine in the server. */
export function hostedDriver(driver: Omit<Driver, "connect">, hosting: Hosting): Driver {
  const { entry, idle = idleHosts, idleMs = IDLE_MS } = hosting;
  const launcher = new HostLauncher<Source>(entry, idle);
  return {
    ...driver,
    async connect(config, context) {
      const { exclusive, atOnce, nativeMb = 0, settings } = hosting.configure(config, context);
      // One data source's settings, without keeping what they hold: a restart delay is its own.
      const of = createHash("sha256").update(JSON.stringify(config)).digest("base64");
      const session: Session = {
        sourceTimeZone: context.sourceTimeZone,
        session: context.session,
        languages: Object.fromEntries(hosting.languages.map((id) => [id, context.syntax(id)])),
        workDirectory: context.workDirectory !== undefined,
      };
      return new HostedConnection(
        exclusive,
        atOnce,
        (slot, signal) => {
          const calls: ServerCalls = {
            resolveFile: (path) => context.resolveFile(path),
            resolveHost: (...args) => context.resolveHost(...args),
            async workDirectory() {
              if (!context.workDirectory)
                throw new NoviError("forbidden", "This data source has no work folder.");
              return context.workDirectory(slot.member);
            },
            report: (id, read) => slot.reports.get(id)?.(read),
          };
          return launcher.start(
            nativeMb,
            calls,
            (host) => host.pipe.call("connect", config, session, settings),
            {
              signal,
              of: slot.key === undefined ? of : `${of}:${slot.key}`,
              ended: (end) =>
                context.engineEnded?.({
                  ...end,
                  shared: exclusive === undefined,
                  apart: slot.key !== undefined,
                  runIds: [...slot.runs.values()],
                }),
            },
          );
        },
        (close) => idle.rest(close, idleMs),
        context,
      );
    },
  };
}

interface Lease extends StatementLease {
  host: EngineHost<Source>;
  pipe: EngineHost<Source>["pipe"];
}

class HostedConnection implements Connection {
  readonly #shared?: SharedPool;
  readonly #pool?: ResourcePool<Slot>;
  readonly #controls = new Set<RunControl>();
  #closed = false;

  constructor(
    exclusive: number | undefined,
    atOnce: number | undefined,
    start: Start,
    rest: Rest,
    context: ConnectContext,
  ) {
    if (exclusive === undefined) {
      this.#shared = {
        hosts: context.hosts ?? new HostGroup(),
        ordinary: new Slot(start, rest),
        free: atOnce ?? Infinity,
        start,
        rest,
        context,
      };
    } else {
      const next = oneProcessor() ? inTurn(start) : start;
      this.#pool = new ResourcePool(exclusive, {
        create: async () => new Slot(next, rest),
        destroy: (slot) => slot.close(true),
      });
    }
  }

  // Watch the run across all its leases, including waits for its first room.
  #control(options: RunOptions): RunControl {
    const control = new RunControl(options, () => this.#controls.delete(control));
    this.#controls.add(control);
    return control;
  }

  async #lease(control: RunControl, options?: RunOptions): Promise<Lease> {
    if (this.#closed) throw new NoviError("datasource-unavailable", "This data source was closed.");
    control.throwIfStopped();
    const shared = this.#shared;
    const owner = options && shared?.context.engineOwner?.(options.runId);
    let slot: Slot;
    if (shared)
      slot = await shared.hosts.acquire(shared, control, options?.runId, options?.place, owner);
    else if (this.#pool) {
      slot = await this.#pool.acquire(control);
      slot.reserve();
    } else throw new NoviError("internal", "This data source has no pool.");
    const opening = slot.take(control);
    let released = false;
    const give = () => {
      if (released) return;
      released = true;
      slot.give();
      this.#pool?.release(slot, true);
      if (shared) shared.hosts.release(shared, owner);
    };
    let host: EngineHost<Source>;
    const detach = control.onStop(() => {
      // A shared start belongs to the remaining waiters. Leave their count immediately.
      if (!slot.cancelOpening()) return give();
      options?.lingering?.(
        opening.then(
          () => CONFIRMED,
          () => CONFIRMED,
        ),
      );
    });
    try {
      host = await untilStopped(opening, control);
      // A stop after resolution may already have given back this turn.
      control.throwIfStopped();
      if (!host.available) throw restarted();
    } catch (error) {
      opening.then(give, give);
      throw error;
    } finally {
      detach();
    }
    // Another generation's host may have ended while this one opened.
    if (
      slot.stops ||
      (shared && options && slot.key !== shared.context.engineKey?.(options.runId))
    ) {
      give();
      return this.#lease(control, options);
    }
    const id = host.stream();

    const release = () => {
      // A dead cursor can return after its id has been reused in a replacement host.
      if (released) return;
      off();
      slot.runs.delete(id);
      slot.reports.delete(id);
      give();
    };
    const off = host.onExit(() => {
      control.dispose();
      release();
    });
    return {
      host,
      id,
      pipe: host.pipe,
      place: shared ? options?.place : undefined,
      release,
      begin: () => {
        // Exit can return the lease between opening and dispatch. A
        // replacement may already be using this stream number.
        if (released || !host.available) throw restarted();
        // A stop may arrive even between taking the first room and sending the request.
        if (slot.stops || options?.place?.current?.() === false) return false;
        if (options) slot.runs.set(id, options.runId);
        if (options?.reportRead) slot.reports.set(id, options.reportRead);
        return true;
      },
      stop: async (abort) => {
        if (abort && this.#pool) return host.kill();
        slot.stops++;
        shared?.hosts.changed();
        try {
          await stopStream(host, id, abort);
        } finally {
          slot.stops--;
          shared?.hosts.changed();
        }
      },
    };
  }

  async test() {
    const control = this.#control({
      runId: "test",
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    });
    try {
      const lease = await this.#lease(control);
      try {
        return await lease.host.within(30_000, lease.pipe.call("test"));
      } finally {
        lease.release();
      }
    } finally {
      control.dispose();
    }
  }

  async *introspect({ signal = new AbortController().signal, ...options }: IntrospectOptions = {}) {
    const control = this.#control({ runId: "list", signal, timeoutMs: Infinity });
    try {
      const lease = await this.#lease(control);
      let stopping: Promise<void> | undefined;
      control.onStop(() => {
        stopping = lease.stop(true).finally(lease.release);
      });
      try {
        for (;;) {
          control.throwIfStopped();
          const next = await untilStopped(
            lease.host.within(30_000, lease.pipe.call("list", lease.id, options)),
            control,
          );
          if (next.done) return;
          yield next.value;
        }
      } finally {
        if (!stopping) await lease.stop(false).finally(lease.release);
      }
    } finally {
      control.dispose();
    }
  }

  run(request: RunRequest, options: RunOptions) {
    return runHosted(
      (control) => this.#lease(control, options),
      request,
      options,
      this.#control(options),
    );
  }

  async close() {
    this.#closed = true;
    for (const control of this.#controls) {
      control.stop(
        "cancelled",
        new NoviError("datasource-unavailable", "This data source was closed."),
      );
    }
    this.#pool?.close();
    if (this.#shared) await this.#shared.hosts.close(this.#shared);
    await this.#pool?.drained(GRACE_MS * 2);
  }
}

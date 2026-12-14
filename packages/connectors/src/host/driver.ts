import { createHash } from "node:crypto";
import { type FormValue, NoviError } from "@novi/core/engine";
import { ResourcePool } from "../pool.ts";
import { CONFIRMED, RunControl, untilStopped } from "../run-control.ts";
import type {
  ConnectContext,
  Connection,
  Driver,
  IntrospectOptions,
  ReadReport,
  RunOptions,
  RunRequest,
} from "../types.ts";
import { type EngineHost, GRACE_MS, HostLauncher, IDLE_MS } from "./process.ts";
import type { ServerCalls, Session, Source } from "./protocol.ts";
import { runHosted, type StatementLease, stopStream } from "./run.ts";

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
}

/** Register the public driver without importing its engine in the server. */
export function hostedDriver(driver: Omit<Driver, "connect">, hosting: Hosting): Driver {
  const launcher = new HostLauncher<Source>(hosting.entry);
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
        (reports, signal) => {
          const calls: ServerCalls = {
            resolveFile: (path) => context.resolveFile(path),
            resolveHost: (...args) => context.resolveHost(...args),
            async workDirectory() {
              if (!context.workDirectory)
                throw new NoviError("forbidden", "This data source has no work folder.");
              return context.workDirectory();
            },
            report: (id, read) => reports.get(id)?.(read),
          };
          return launcher.start(
            nativeMb,
            calls,
            (host) => host.pipe.call("connect", config, session, settings),
            { signal, of, ended: context.engineEnded },
          );
        },
        hosting.idleMs ?? IDLE_MS,
      );
    },
  };
}

type Start = (reports: Map<number, ReadReport>, signal: AbortSignal) => Promise<EngineHost<Source>>;

/** A slot can outlive several processes. Never give an old operation a replacement process. */
class Slot {
  readonly #start: Start;
  readonly #idleMs: number;
  #current?: Promise<EngineHost<Source>>;
  #closing?: Promise<void>;
  #idle?: NodeJS.Timeout;
  #users = 0;
  #opening?: AbortController;
  #closed = false;
  readonly reports = new Map<number, ReadReport>();

  constructor(start: Start, idleMs: number) {
    this.#start = start;
    this.#idleMs = idleMs;
  }

  async take(control: RunControl): Promise<EngineHost<Source>> {
    clearTimeout(this.#idle);
    this.#users++;
    if (this.#closing) await this.#closing;
    control.throwIfStopped();
    if (this.#closed) throw new NoviError("datasource-unavailable", "This data source was closed.");
    if (!this.#current) {
      this.#opening = new AbortController();
      const current = this.#start(this.reports, this.#opening.signal);
      this.#current = current;
      const forget = () => {
        if (this.#current === current) this.#current = undefined;
      };
      current.then((host) => {
        this.#opening = undefined;
        host.onExit(forget);
      }, forget);
    }
    return this.#current;
  }

  give(): void {
    if (--this.#users === 0 && this.#current) {
      this.#idle = setTimeout(() => void this.close(), this.#idleMs).unref();
    }
  }

  /** A cancelled opener owns no statement. Only a sole waiter may cancel the start. */
  cancelOpening(): boolean {
    if (this.#users > 1) return false;
    this.#opening?.abort();
    return true;
  }

  async close(permanent = false): Promise<void> {
    if (permanent) this.#closed = true;
    this.#opening?.abort();
    clearTimeout(this.#idle);
    const current = this.#current;
    if (!current) return this.#closing;
    this.#current = undefined;
    this.#closing = current.then(
      async (host) => {
        await host.within(GRACE_MS, host.pipe.call("close")).catch(() => undefined);
        await host.kill();
      },
      () => undefined,
    );
    await this.#closing;
  }
}

interface Lease extends StatementLease {
  host: EngineHost<Source>;
  pipe: EngineHost<Source>["pipe"];
}

class HostedConnection implements Connection {
  readonly #shared?: Slot;
  readonly #pool?: ResourcePool<Slot>;
  /**
   * The turns at a shared host that works on so many operations at once
   * (`Hosting.atOnce`): a lease has one from before it reaches the host
   * until it is given back, so nothing sent to the host waits there.
   */
  readonly #turns?: ResourcePool<object>;
  readonly #controls = new Set<RunControl>();
  #closed = false;

  constructor(
    exclusive: number | undefined,
    atOnce: number | undefined,
    start: Start,
    idleMs: number,
  ) {
    if (exclusive === undefined) {
      this.#shared = new Slot(start, idleMs);
      if (atOnce !== undefined)
        this.#turns = new ResourcePool(atOnce, {
          create: async () => ({}),
          destroy: () => undefined,
        });
    } else
      this.#pool = new ResourcePool(exclusive, {
        create: async () => new Slot(start, idleMs),
        destroy: (slot) => slot.close(true),
      });
  }

  async #lease(control: RunControl, options?: RunOptions): Promise<Lease> {
    if (this.#closed) throw new NoviError("datasource-unavailable", "This data source was closed.");
    control.throwIfStopped();
    const turn = await this.#turns?.acquire(control);
    const slot = this.#shared ?? (await this.#pool?.acquire(control));
    if (!slot) throw new NoviError("internal", "This data source has no pool.");
    if (this.#closed || control.reason) {
      this.#pool?.release(slot, true);
      if (turn) this.#turns?.release(turn, true);
      control.throwIfStopped();
      throw new NoviError("datasource-unavailable", "This data source was closed.");
    }
    this.#controls.add(control);
    const opening = slot.take(control);
    let released = false;
    const give = () => {
      if (released) return;
      released = true;
      this.#controls.delete(control);
      slot.give();
      this.#pool?.release(slot, true);
      if (turn) this.#turns?.release(turn, true);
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
    } catch (error) {
      opening.then(give, give);
      throw error;
    } finally {
      detach();
    }
    const id = host.stream();
    if (options?.reportRead) slot.reports.set(id, options.reportRead);
    const release = () => {
      // A dead cursor can return after its id has been reused in a replacement host.
      if (released) return;
      off();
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
      release,
      stop: (abort) => (abort && this.#pool ? host.kill() : stopStream(host, id, abort)),
    };
  }

  async test() {
    const control = new RunControl({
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
    const control = new RunControl({ runId: "list", signal, timeoutMs: Infinity });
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
    return runHosted((control) => this.#lease(control, options), request, options);
  }

  async close() {
    this.#closed = true;
    for (const control of this.#controls) control.stop("cancelled");
    this.#turns?.close();
    this.#pool?.close();
    await this.#shared?.close(true);
    await this.#pool?.drained(GRACE_MS * 2);
  }
}

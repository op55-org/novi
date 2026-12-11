import {
  type Combiner,
  type CombiningDatabase,
  type Connection,
  type Driver,
  stoppedError,
} from "@novi/connectors";

/**
 * Points a run can be held at between two of its steps, for tests that
 * act while it is there: a data source's statement before it reaches the
 * engine, and the combining step's loading of an input and its statement.
 * A hold catches the next arrival at its point that matches (a statement's
 * text, where it gives one); a stop while
 * held ends that arrival as the engine would (`cancelled`), and is counted.
 */
export type HoldPoint =
  | { at: "statement"; text?: RegExp | undefined }
  | { at: "load" }
  | { at: "combine"; text?: RegExp | undefined };

export interface Held {
  /** Resolves when an arrival reaches the point, and waits there. */
  reached: Promise<void>;
  /** Lets it go on. */
  release(): void;
}

/** What the engines wrapped by a `Holds` saw. */
export interface Seen {
  /** Statements that reached an engine, combining steps' included. */
  started: number;
  /** Statements stopped while held or while their rows were read. */
  stopped: number;
  /** Combining databases opened, and closed. */
  opened: number;
  closed: number;
}

export interface Holds {
  hold(point: HoldPoint): Held;
  readonly seen: Seen;
  /** The driver, its statements passing the `statement` point. */
  driver(driver: Driver): Driver;
  /** The combiner, its loads and statements passing the `load` and `combine` points. */
  combiner(combiner: Combiner): Combiner;
}

interface Pending {
  point: HoldPoint;
  reach(): void;
  released: Promise<void>;
}

export function createHolds(): Holds {
  const pending: Pending[] = [];
  const seen: Seen = { started: 0, stopped: 0, opened: 0, closed: 0 };
  const matches = (point: HoldPoint, at: HoldPoint["at"], text: string) =>
    point.at === at && (point.at === "load" || (point.text?.test(text) ?? true));

  /** Waits where a hold catches this arrival; a stop meanwhile ends it. */
  const arrive = async (at: HoldPoint["at"], text: string, signal: AbortSignal | undefined) => {
    const index = pending.findIndex((each) => matches(each.point, at, text));
    if (index < 0) return;
    const [caught] = pending.splice(index, 1);
    if (caught === undefined) return;
    caught.reach();
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        seen.stopped++;
        reject(stoppedError("cancelled"));
      };
      if (signal?.aborted) {
        stop();
        return;
      }
      signal?.addEventListener("abort", stop, { once: true });
      void caught.released.then(() => {
        signal?.removeEventListener("abort", stop);
        if (signal?.aborted) stop();
        else resolve();
      });
    });
  };

  /** Counts a statement stopped while its rows are read. */
  const watched = (signal: AbortSignal) => {
    seen.started++;
    if (signal.aborted) {
      seen.stopped++;
      return;
    }
    signal.addEventListener("abort", () => seen.stopped++, { once: true });
  };

  /** `target` with `overrides` in place of its own members, the rest bound to it. */
  const wrap = <T extends object>(target: T, overrides: Partial<T>): T =>
    new Proxy(target, {
      get(object, property) {
        if (property in overrides) return overrides[property as keyof T];
        const value = Reflect.get(object, property, object);
        return typeof value === "function" ? value.bind(object) : value;
      },
    });

  return {
    seen,
    hold(point) {
      let reach = () => {};
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      pending.push({ point, reach, released });
      return { reached, release };
    },
    driver(driver) {
      return wrap(driver, {
        async connect(...args: Parameters<Driver["connect"]>) {
          const connection = await driver.connect(...args);
          return wrap<Connection>(connection, {
            async run(request, options) {
              await arrive("statement", String(request.text), options.signal);
              const handle = await connection.run(request, options);
              watched(options.signal);
              return handle;
            },
          });
        },
      });
    },
    combiner(combiner) {
      return wrap(combiner, {
        async open(options) {
          const database = await combiner.open(options);
          seen.opened++;
          let closed = false;
          return wrap<CombiningDatabase>(database, {
            async load(table, columns, rowCount, loadOptions) {
              await arrive("load", table, loadOptions.signal);
              return database.load(table, columns, rowCount, loadOptions);
            },
            async run(request, runOptions) {
              await arrive("combine", String(request.text), runOptions.signal);
              const handle = await database.run(request, runOptions);
              watched(runOptions.signal);
              return handle;
            },
            close() {
              if (!closed) {
                closed = true;
                seen.closed++;
              }
              database.close();
            },
          });
        },
      });
    },
  };
}

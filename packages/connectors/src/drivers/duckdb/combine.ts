import { NoviError } from "@novi/core/engine";
import { HostLauncher } from "../../host/process.ts";
import type { Statements } from "../../host/protocol.ts";
import { runHosted, stopStream } from "../../host/run.ts";
import { type RunControl, stoppedError } from "../../run-control.ts";
import type {
  Combiner,
  CombiningOptions,
  EngineEnd,
  LoadColumn,
  LoadedColumn,
} from "../../types.ts";

/** A combining host is never reused. All of its state lives exactly as long as the step. */
export interface Combination extends Statements {
  version(): string;
  open(options: CombiningOptions): Promise<void>;
  load(
    table: string,
    columns: readonly LoadColumn[],
    count: number,
    position: boolean,
  ): Promise<LoadedColumn[]>;
}

/** The combiner over DuckDB. Only the engine process imports the native binding. */
export function duckdbCombiner(): Combiner {
  const launcher = new HostLauncher<Combination>(new URL("./combining.ts", import.meta.url));
  let version: Promise<string> | undefined;
  const readVersion = async (ended?: (end: EngineEnd) => void) => {
    let name = "";
    const host = await launcher.start(
      0,
      {},
      async (child) => {
        name = await child.pipe.call("version");
      },
      { of: "version", ended },
    );
    await host.kill();
    return name;
  };
  return {
    // A fresh database with the default binary order, regardless of
    // the collation under which the source would have grouped the data.
    exactTextGrouping: true,
    inputType(base, time) {
      switch (base) {
        case "integer":
          return "BIGINT";
        case "decimal":
          return "DECIMAL(38, 9)";
        case "float":
          return "DOUBLE";
        case "boolean":
          return "BOOLEAN";
        case "date":
          return time === "instant" ? "TIMESTAMPTZ" : "DATE";
        case "datetime":
          return time === "date" ? "DATE" : time === "instant" ? "TIMESTAMPTZ" : "TIMESTAMP";
        case "time":
          return "TIME";
        default:
          return "VARCHAR";
      }
    },
    version(ended) {
      version ??= readVersion(ended).catch((error) => {
        version = undefined;
        throw error;
      });
      return version;
    },
    async open({ host: work, ...options }) {
      const host = await launcher.start(
        Math.ceil(options.memoryBytes / 1_048_576),
        {},
        (child) => child.pipe.call("open", options),
        { of: `step:${work?.of ?? JSON.stringify(options)}`, ended: work?.ended },
      );
      let active: RunControl | undefined;
      let closed = false;
      return {
        async load(table, columns, count, { signal, position }) {
          if (signal?.aborted) throw stoppedError("cancelled");
          const stop = () => void host.kill();
          signal?.addEventListener("abort", stop, { once: true });
          try {
            return await host.within(
              300_000,
              host.pipe.call("load", table, columns, count, position),
            );
          } catch (error) {
            if (signal?.aborted) throw stoppedError("cancelled");
            throw error;
          } finally {
            signal?.removeEventListener("abort", stop);
          }
        },
        run(request, options) {
          return runHosted(
            async (control) => {
              if (closed || active)
                throw new NoviError("internal", "A combining step runs one SQL statement.");
              active = control;
              const id = host.stream();
              return {
                id,
                pipe: host.pipe,
                stop: (abort) => stopStream(host, id, abort),
                release: () => {
                  active = undefined;
                },
              };
            },
            request,
            options,
          );
        },
        close() {
          if (closed) return;
          closed = true;
          active?.stop("cancelled");
          void host.kill();
        },
      };
    },
  };
}

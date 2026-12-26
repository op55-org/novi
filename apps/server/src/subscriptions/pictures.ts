import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { REPORT_LIMITS, type ResultSet, type Visualization } from "@novi/core";
import { fontCoverage } from "./fonts.ts";
import { BUILTIN_VISUALIZATIONS } from "./visualizations.ts";

/** An authorized answer and all presentation inputs. No markup crosses into the worker. */
export interface PictureRequest {
  title: string;
  result: ResultSet;
  choice: Visualization;
  locale: string;
}

/** Static content for the channel, with notices kept out of the pixels. */
export type Answer =
  /** What did not fit in the message; `rest` where it was not the last part. */
  | { kind: "omitted"; rest?: boolean }
  /** `title` is the one drawn in it: the chart's own, or the one it was asked for with. */
  | { kind: "picture"; title: string; content: Uint8Array; description: string; summary: string }
  | {
      kind: "table";
      /** A chart's own title and description, where the chart is told as this table. */
      title?: string;
      description?: string;
      lines: string[][];
      align: ("start" | "center" | "end")[];
      notes: string[];
    };

/** What the drawing thread is started with: plain values, since it shares no objects. */
export interface DrawingSetup {
  /** The characters the fonts hold (`fontCoverage`). */
  coverage: Uint8Array;
  /** The address of the module that lists the visualizations (`visualizations.ts`). */
  visualizations: string;
}

/** One lazy worker and bounded cache for a single sequential sending. */
export class Pictures {
  #worker: Worker | undefined;
  #cache = new Map<string, Answer>();
  #bytes = 0;
  #signal: AbortSignal;
  #visualizations: URL;
  constructor(signal: AbortSignal, visualizations = BUILTIN_VISUALIZATIONS) {
    this.#signal = signal;
    this.#visualizations = visualizations;
  }
  /** Called after authorization and the run, even for a cache hit. */
  async answer(input: PictureRequest): Promise<Answer> {
    this.#signal.throwIfAborted();
    const { runId: _, fromCache: _cached, durationMs: _elapsed, ...result } = input.result;
    const key = createHash("sha256")
      .update(serialize({ ...input, result }))
      .digest("hex");
    const known = this.#cache.get(key);
    if (known) return known;
    const setup: DrawingSetup = {
      coverage: fontCoverage(),
      visualizations: this.#visualizations.href,
    };
    this.#worker ??= new Worker(new URL("./drawing-thread.ts", import.meta.url), {
      execArgv: [],
      workerData: setup,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const worker = this.#worker;
    const part = await new Promise<Answer>((resolve, reject) => {
      const stop = () => {
        cleanup();
        this.#worker = undefined;
        const failed = () => reject(new Error("Drawing failed."));
        void worker.terminate().then(failed, failed);
      };
      const message = (value: Answer | null) => {
        cleanup();
        if (value) resolve(value);
        else reject(new Error("Drawing failed."));
      };
      // Includes loading the registry and native rasterizer on a cold worker.
      const deadline = setTimeout(stop, 5000);
      const cleanup = () => {
        clearTimeout(deadline);
        worker.off("message", message);
        worker.off("error", stop);
        worker.off("exit", stop);
        this.#signal.removeEventListener("abort", stop);
      };
      worker.once("message", message);
      worker.once("error", stop);
      worker.once("exit", stop);
      this.#signal.addEventListener("abort", stop, { once: true });
      try {
        worker.postMessage(input);
      } catch {
        stop();
      }
    });
    const bytes = serialize(part).length;
    if (this.#bytes + bytes <= REPORT_LIMITS.messageBytes) {
      this.#cache.set(key, part);
      this.#bytes += bytes;
    }
    return part;
  }
  /** Release the worker before the next job takes its place. */
  async close() {
    this.#cache.clear();
    await this.#worker?.terminate();
    this.#worker = undefined;
  }
}

import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { type IdleHosts, idleHosts } from "@novi/connectors";
import { REPORT_LIMITS, type ResultSet, type Visualization } from "@novi/core";
import { type HeldResultSet, plainResult } from "../pipeline/stream.ts";
import { fontCoverage } from "./fonts.ts";
import { BUILTIN_VISUALIZATIONS } from "./visualizations.ts";

/** An authorized answer and all presentation inputs. No markup crosses into the worker. */
export interface PictureRequest {
  title: string;
  result: ResultSet;
  choice: Visualization;
  locale: string;
}

/** One as its run holds the answer, which it does until the picture is drawn. */
type HeldRequest = Omit<PictureRequest, "result"> & { result: HeldResultSet };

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

/** What the drawing thread says: that it begins a drawing, then the drawing, or null where it failed. */
export type Said = typeof DRAWING_BEGINS | Answer | null;
export const DRAWING_BEGINS = "begins";

/** How long the drawing thread is waited for, in milliseconds, before it is ended. */
export interface DrawingLimits {
  /**
   * From asking for a drawing until the thread begins it: the thread's own start, and loading the
   * charts and the rasterizer the first time, which a small server takes long over.
   */
  startMs: number;
  /** One drawing, once begun: it ends one that would never end by itself. */
  drawingMs: number;
}

export const DRAWING_LIMITS: DrawingLimits = { startMs: 60_000, drawingMs: 15_000 };

/**
 * Bytes of memory a picture may need, all of it the server's own: where a container has less, the
 * system ends the server, and an idle engine process beside it can be the difference. The first
 * picture starts the thread, which with its charts, fonts and first drawings came to 50 to 65 MB
 * on Linux. Each after it needs its pixels: 1216 by 1920 of 4 bytes at most, held a second time as
 * they are written as a file.
 */
export const PICTURE_ROOM = { first: 64 * 1024 ** 2, next: 16 * 1024 ** 2 };

/** One lazy worker and bounded cache for a single sequential sending. */
export class Pictures {
  #worker: Worker | undefined;
  #cache = new Map<string, Answer>();
  #bytes = 0;
  #signal: AbortSignal;
  #visualizations: URL;
  #limits: DrawingLimits;
  #hosts: IdleHosts;
  constructor(
    signal: AbortSignal,
    {
      visualizations = BUILTIN_VISUALIZATIONS,
      limits = DRAWING_LIMITS,
      hosts = idleHosts,
    }: {
      visualizations?: URL;
      limits?: DrawingLimits;
      hosts?: IdleHosts;
    } = {},
  ) {
    this.#signal = signal;
    this.#visualizations = visualizations;
    this.#limits = limits;
    this.#hosts = hosts;
  }
  /** Whether a thread is there to draw the next part, which starts one where none is. */
  get running() {
    return this.#worker !== undefined;
  }
  /** Called after authorization and the run, even for a cache hit. */
  async answer(input: HeldRequest): Promise<Answer> {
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
    const counted = await this.#room();
    const part = await new Promise<Answer>((resolve, reject) => {
      // In the step that starts the thread: a sending cancelled before it would not end it.
      this.#signal.throwIfAborted();
      this.#worker ??= this.#start(setup);
      const worker = this.#worker;
      let stopped = false;
      // Word of a thread's failure can overtake a drawing it sent before,
      // which comes by its end at the latest.
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(limit);
        this.#worker = undefined;
        const failed = () => {
          cleanup();
          reject(new Error("Drawing failed."));
        };
        void worker.terminate().then(failed, failed);
      };
      const message = (said: Said) => {
        if (said === DRAWING_BEGINS) {
          if (stopped) return;
          // What it loaded is the system's to count from now on.
          counted();
          clearTimeout(limit);
          limit = setTimeout(stop, this.#limits.drawingMs);
          return;
        }
        cleanup();
        if (said) resolve(said);
        else reject(new Error("Drawing failed."));
      };
      let limit = setTimeout(stop, this.#limits.startMs);
      const cleanup = () => {
        clearTimeout(limit);
        worker.off("message", message);
        worker.off("error", stop);
        worker.off("exit", stop);
        this.#signal.removeEventListener("abort", stop);
      };
      worker.on("message", message);
      worker.once("error", stop);
      worker.once("exit", stop);
      this.#signal.addEventListener("abort", stop, { once: true });
      try {
        // Its values as the thread reads them, made for the message alone.
        const request: PictureRequest = { ...input, result: plainResult(input.result) };
        worker.postMessage(request);
      } catch {
        stop();
      }
    }).finally(counted);
    // One on its way as its sending was cancelled comes all the same.
    this.#signal.throwIfAborted();
    const bytes = serialize(part).length;
    if (this.#bytes + bytes <= REPORT_LIMITS.messageBytes) {
      this.#cache.set(key, part);
      this.#bytes += bytes;
    }
    return part;
  }
  /**
   * Ends idle engine processes until there is room for the next picture, or none is left: it is
   * drawn all the same then. Returns what ends the counting of that room.
   */
  async #room(): Promise<() => void> {
    for (;;) {
      const worker = this.#worker;
      const needed = worker ? PICTURE_ROOM.next : PICTURE_ROOM.first;
      const counted = this.#hosts.starting(needed, this.#signal);
      try {
        await this.#hosts.makeRoom(this.#signal);
      } catch (error) {
        counted();
        throw error;
      }
      if (this.#worker === worker) return counted;
      // The thread ended meanwhile, and another needs more than its next picture did.
      counted();
    }
  }
  /**
   * Starts the thread. It is listened to for as long as it lives: what fails
   * in it between two drawings (a visualization of a build's own may leave
   * work behind) ends the thread, and unheard would end the server. The next
   * part has a new one.
   */
  #start(setup: DrawingSetup): Worker {
    const worker = new Worker(new URL("./drawing-thread.ts", import.meta.url), {
      execArgv: [],
      workerData: setup,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    const ended = () => {
      if (this.#worker === worker) this.#worker = undefined;
    };
    worker.on("error", ended);
    worker.on("exit", ended);
    return worker;
  }
  /** Release the worker before the next job takes its place. */
  async close() {
    this.#cache.clear();
    await this.#worker?.terminate();
    this.#worker = undefined;
  }
}

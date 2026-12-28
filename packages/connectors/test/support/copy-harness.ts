import { writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { basename, join } from "node:path";
import type { FormValue, Json } from "@novi/core";
import {
  type CopyDeclaration,
  type DriverValue,
  type PassEnd,
  type PassOptions,
  runPass,
  type SyncedContext,
  type SyncedKind,
  syncedDriver,
  WorkingCopy,
} from "../../src/index.ts";
import { contextFor } from "./languages.ts";
import { TEST_RUN } from "./run-id.ts";

/** A published copy: what the server keeps between syncs. */
export interface Published {
  file: string;
  declaration: CopyDeclaration;
  marks: Record<string, Json>;
}

/**
 * Syncs a kind's source into copies in a folder, as the server does:
 * passes into a working copy, published under a new name when one
 * finishes; and asks questions of the published copy through the synced
 * engine.
 */
export class CopyHarness {
  readonly folder: string;
  readonly kind: SyncedKind;
  readonly config: FormValue;
  readonly service: SyncedContext;
  files?: Record<string, string>;
  published: Published | null = null;
  generation = 0;
  /** The working copy's memory limit, in megabytes; the store's own when absent. */
  memoryLimitMb: number | undefined;

  constructor(options: {
    folder: string;
    kind: SyncedKind;
    config: FormValue;
    service: SyncedContext;
    memoryLimitMb?: number;
  }) {
    this.folder = options.folder;
    this.kind = options.kind;
    this.config = options.config;
    this.service = options.service;
    this.memoryLimitMb = options.memoryLimitMb;
  }

  /** The working file of the sync in hand. */
  get workingFile(): string {
    return join(this.folder, `work-${this.generation + 1}.duckdb`);
  }

  /** One pass into the working copy; when it finishes, publishes it. */
  async pass(
    options: {
      signal?: AbortSignal;
      now?: () => number;
      until?: number;
      progress?: PassOptions["progress"];
    } = {},
  ): Promise<PassEnd> {
    const working = this.workingFile;
    const base = this.published;
    const open = (from: Parameters<typeof WorkingCopy.open>[0]["base"]) =>
      WorkingCopy.open({
        file: working,
        base: from,
        files: this.files,
        tempDirectory: this.folder,
        ...(this.memoryLimitMb === undefined ? {} : { memoryLimitMb: this.memoryLimitMb }),
      });
    const adds = this.kind.addsTo?.bind(this.kind);
    const copy =
      base !== null && adds
        ? // One made of files that cannot be gone on with is made from them.
          await open({
            ...base,
            name: basename(base.file),
            marks: adds(base.marks, this.service.files ?? []),
          }).catch(() => open(null))
        : await open(base);
    const connection = await this.kind.connect(this.config, this.service);
    try {
      const end = await runPass({
        connection,
        copy,
        signal: options.signal ?? new AbortController().signal,
        until: options.until ?? Number.POSITIVE_INFINITY,
        ...(options.now ? { now: options.now } : {}),
        ...(options.progress ? { progress: options.progress } : {}),
      });
      if (!end.finished) return end;
      const marks = await copy.marks();
      this.generation++;
      const file = join(this.folder, `copy-${this.generation}.duckdb`);
      const declaration = await copy.finish(basename(file));
      await rename(working, file);
      writeFileSync(`${file}.json`, JSON.stringify(declaration));
      this.published = { file, declaration, marks };
      return end;
    } finally {
      await copy.close();
      await connection.close();
    }
  }

  /** Rows of a statement on the published copy. */
  async query(text: string): Promise<DriverValue[][]> {
    const copy = this.published;
    const connection = await syncedDriver(this.kind).connect(this.config, {
      ...contextFor("duckdb"),
      synced: {
        copy: copy === null ? null : { file: copy.file, declaration: copy.declaration },
        service: this.service,
      },
    });
    try {
      const handle = await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 60_000 },
      );
      const out: DriverValue[][] = [];
      for await (const batch of handle.batches) out.push(...batch);
      return out;
    } finally {
      await connection.close();
    }
  }

  /** The first value of the first row. */
  async value(text: string): Promise<DriverValue | undefined> {
    return (await this.query(text))[0]?.[0];
  }
}

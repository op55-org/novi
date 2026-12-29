import type { FormValue, NativeSyntax, SessionNeeds } from "@novi/core";
import type {
  ConnectContext,
  Connection,
  IntrospectedTable,
  IntrospectOptions,
  RowBatch,
  RunEnd,
  RunHandle,
  RunOptions,
  RunRead,
  RunRequest,
} from "../types.ts";

/** Capabilities given to a child. No service, credentials for other sources, or server settings. */
export interface ServerCalls {
  resolveFile: ConnectContext["resolveFile"];
  resolveHost: ConnectContext["resolveHost"];
  workDirectory(): Promise<string>;
  report(id: number, read: RunRead): void;
}

/** The serializable part of the context. Functions are calls in the reverse direction. */
export interface Session {
  sourceTimeZone: string;
  session: SessionNeeds;
  languages: Record<string, NativeSyntax>;
  workDirectory: boolean;
}

/**
 * What a host answers when asked for a run's next rows: rows, or a part of
 * a file's text (`RowBatch.fileText`), and the bytes they count for
 * (`batchBytes`), the bytes its next row needs (`rowBytes`) where the room it
 * was told has not got them, or how the rows ended.
 */
export type NextRows = { rows: RowBatch; bytes: number } | { wants: number } | { end: RunEnd };

/** One cursor per id. Only next() asks the driver for a batch. */
export interface Statements {
  /** Opens the statement. Its rows stay in the host until `next` asks for them. */
  run(
    id: number,
    request: RunRequest,
    options: Omit<RunOptions, "signal" | "lingering" | "reportRead" | "room">,
  ): Promise<Pick<RunHandle, "columns" | "engineId">>;
  /**
   * The next rows: those of the driver's batch that fit `room`, the bytes
   * the server's run has room for now; what is left of the batch stays in
   * the host for the next call. Where the first of them does not fit,
   * none leaves the host and the answer says what it needs, for the run
   * to ask for; with `granted`, that row is handed over whatever the room.
   */
  next(id: number, room: number, granted: boolean): Promise<NextRows>;
  stop(id: number, abort: boolean): Promise<void>;
}

/** The methods of a driver's pool as its host receives them. */
export interface Source extends Statements {
  connect(config: FormValue, session: Session, settings: unknown): Promise<void>;
  test: Connection["test"];
  list(
    id: number,
    options: Omit<IntrospectOptions, "signal">,
  ): Promise<IteratorResult<IntrospectedTable[]>>;
  close: Connection["close"];
}

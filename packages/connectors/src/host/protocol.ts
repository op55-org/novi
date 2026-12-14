import type { FormValue, NativeSyntax, SessionNeeds } from "@novi/core";
import type {
  ConnectContext,
  Connection,
  DriverValue,
  IntrospectedTable,
  IntrospectOptions,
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

/** One cursor per id. Only next() asks the driver for a batch. */
export interface Statements {
  run(
    id: number,
    request: RunRequest,
    options: Omit<RunOptions, "signal" | "lingering" | "reportRead">,
  ): Promise<Omit<RunHandle, "batches">>;
  next(id: number): Promise<IteratorResult<DriverValue[][], RunEnd>>;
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

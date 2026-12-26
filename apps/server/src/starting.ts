import { MigrationError, SchemaError } from "./db/database.ts";
import { DataDirectoryError } from "./platform/data-dir.ts";

/**
 * A step of starting Novi that failed, said for whoever runs it: what Novi
 * was doing and to what, why (the common causes in words), what it left,
 * and what to do. Never a password or a whole connection string.
 */
export class StartError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StartError";
  }
}

/** Errors that already say all of that themselves. */
export function saysEnough(error: unknown): error is Error {
  return (
    error instanceof StartError ||
    error instanceof DataDirectoryError ||
    error instanceof SchemaError ||
    error instanceof MigrationError
  );
}

/** One step of starting. */
export interface StartStep {
  /** What Novi was doing, to what: "connecting to the database at db:5432/novi". */
  doing: string;
  /** Why it failed and what to do, in words, from the error. */
  cause: (error: unknown) => string;
  /** What the failure left: "Nothing was changed." */
  left: string;
}

/** Runs `work`; a failure that does not say enough itself becomes a `StartError` saying `step`. */
export async function startStep<T>(step: StartStep, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (saysEnough(error)) throw error;
    throw new StartError(
      `Novi could not start: ${step.doing} failed: ${step.cause(error)} ${step.left}`,
      {
        cause: error,
      },
    );
  }
}

const codeOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : null;

/**
 * The error's own words, as a sentence. The file system's end with the call
 * and the path it failed at, which may be a part of a folder that is not to
 * be shown; the step names the folder.
 */
export function ownWords(error: unknown): string {
  const said = error instanceof Error ? error.message : String(error);
  const at =
    error instanceof Error && "path" in error && "syscall" in error
      ? said.lastIndexOf(`, ${String(error.syscall)}`)
      : -1;
  const message = at < 0 ? said : said.slice(0, at);
  return `${message}.`.replace(/\.\.$/, ".");
}

/** Why a directory or file could not be used, and what to do. */
export function fileFailure(error: unknown): string {
  switch (codeOf(error)) {
    case "EACCES":
    case "EPERM":
      return "the user Novi runs as may not write there. Give that user the directory, or set NOVI_DATA_DIR to one it may write.";
    case "ENOSPC":
      return "the disk is full. Free some space, then start Novi again.";
    case "EROFS":
      return "the file system is read-only. Make it writable, or set NOVI_DATA_DIR to a directory on one that is.";
    case "ENOTDIR":
    case "EEXIST":
      return "part of that path is a file, not a directory. Check NOVI_DATA_DIR.";
    default:
      return ownWords(error);
  }
}

/** Why the server could not listen on `host:port`, and what to do. */
export function listenFailure(error: unknown): string {
  switch (codeOf(error)) {
    case "EADDRINUSE":
      return "another process is listening on that port. Stop it, or set NOVI_PORT to a free port.";
    case "EACCES":
      return "this user may not listen on that port: ports below 1024 need extra rights. Set NOVI_PORT to 1024 or higher.";
    case "EADDRNOTAVAIL":
      return "this machine has no such address. Set NOVI_HOST to one of its addresses, or to 0.0.0.0 for all of them.";
    // The error's own words repeat the name.
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "the name could not be looked up. Set NOVI_HOST to one of this machine's addresses, or to 0.0.0.0 for all of them.";
    default:
      return ownWords(error);
  }
}

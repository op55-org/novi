import { randomBytes } from "node:crypto";
import type { Connection } from "tedious";

/**
 * What a live test makes on a SQL Server, and how all of it is removed
 * again. It signs in by itself, over a connection that says it writes: the
 * driver's own say they only read, which a listener or Azure may answer
 * from a copy where nothing can be made.
 */

export interface SqlServerAddress {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** As the driver's form has it: the certificate is checked unless the address says not to. */
  tls: "verify" | "require";
}

/**
 * The server `NOVI_TEST_SQLSERVER_URL` names:
 * `mssql://user:password@host:1433/database`. Its certificate is checked,
 * unless the address ends with exactly `?trust=1`.
 */
export function readAddress(address: string): SqlServerAddress {
  const url = new URL(address);
  return {
    host: url.hostname,
    port: Number(url.port || 1433),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    tls: url.searchParams.get("trust") === "1" ? "require" : "verify",
  };
}

/** A password nobody can guess, with the kinds of characters a server's policy asks for. */
export const randomPassword = (): string => `Aa1-${randomBytes(24).toString("base64url")}`;

/** A name nothing else on the server has. */
export const randomName = (what: string): string => `${what}_${randomBytes(6).toString("hex")}`;

/** A connection to a server, signed in as the user its address names. */
export class SqlServerAdmin {
  readonly #address: SqlServerAddress;
  #connection: Promise<Connection> | null = null;
  /** What removes each thing made, or that may have been, the last first. */
  #removals: string[] = [];

  constructor(address: SqlServerAddress) {
    this.#address = address;
  }

  async #open(): Promise<Connection> {
    const { host, port, database, user, password, tls } = this.#address;
    const client = await import("tedious");
    const connection = new client.Connection({
      server: host,
      authentication: { type: "default", options: { userName: user, password } },
      options: {
        port,
        database,
        encrypt: true,
        trustServerCertificate: tls === "require",
        readOnlyIntent: false,
        requestTimeout: 60_000,
      },
    });
    // One that is lost is opened again by what needs it next.
    connection.on("end", () => {
      this.#connection = null;
    });
    connection.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      connection.connect((error) => (error ? reject(error) : resolve()));
    });
    return connection;
  }

  /** Runs a statement, `@p1` on bound to `values`, and gives its rows. */
  async rows(text: string, values: readonly string[] = []): Promise<unknown[][]> {
    this.#connection ??= this.#open();
    const connection = await this.#connection.catch((error: unknown) => {
      this.#connection = null;
      throw error;
    });
    const { Request, TYPES } = await import("tedious");
    const rows: unknown[][] = [];
    await new Promise<void>((resolve, reject) => {
      const request = new Request(text, (error) => (error ? reject(error) : resolve()));
      request.on("row", (cells: { value: unknown }[]) => {
        rows.push(cells.map(({ value }) => value));
      });
      values.forEach((value, index) => {
        request.addParameter(`p${index + 1}`, TYPES.NVarChar, value);
      });
      connection.execSql(request);
    });
    return rows;
  }

  /**
   * Makes something with `create`. What removes it is kept before it is
   * made: a statement whose answer was lost may have made it.
   */
  async make(create: string, remove: string): Promise<void> {
    this.#removals.unshift(remove);
    await this.rows(create);
  }

  /**
   * Removes everything made, the last first, each whatever became of the
   * others, and closes. What could not be is tried once more after `waitMs`:
   * a login is not dropped while a connection of its is ending. Rejects with
   * what is then still there, by the statement that removes it.
   */
  async close(waitMs = 2_000): Promise<void> {
    let left = await this.#remove(this.#removals.splice(0));
    if (left.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      left = await this.#remove(left.map(({ statement }) => statement));
    }
    (await this.#connection?.catch(() => null))?.close();
    if (left.length > 0) {
      throw new AggregateError(
        left.map(({ error }) => error),
        `Still on the server, to be removed with: ${left.map(({ statement }) => statement).join("; ")}`,
      );
    }
  }

  /** Runs each of `statements`, and gives those that failed. */
  async #remove(statements: readonly string[]): Promise<{ statement: string; error: unknown }[]> {
    const failed: { statement: string; error: unknown }[] = [];
    for (const statement of statements) {
      await this.rows(statement).catch((error: unknown) => failed.push({ statement, error }));
    }
    return failed;
  }
}

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Databricks workspace on this machine, stood in for by the few answers a
 * test needs: a sign-in, and a statement's state with its result, through
 * the workspace alone. How the driver reads the API, and what the API
 * refuses, is `packages/connectors/test/databricks.test.ts`'s to hold.
 */

const CLIENT = "5b1c-client";
export const SECRET = "dose-77aa-the-client-secret";
export const TOKEN = "eyJ-the-token-of-the-principal";
/** What a sign-in carries in its header, after `Basic`. */
export const BASIC = Buffer.from(`${CLIENT}:${SECRET}`).toString("base64").replace(/=+$/, "");

const SIGNED_IN = { status: 200, body: { access_token: TOKEN, expires_in: 3600 } };

/** A statement as it was sent. */
export interface Sent {
  text: string;
  /** Its bound values, by their names. */
  values: Record<string, string | null>;
}

/** A result that arrives with the statement's state. */
export const result = (
  columns: readonly (readonly [name: string, type: string])[],
  rows: readonly (readonly (string | null)[])[],
) => ({
  status: { state: "SUCCEEDED" },
  manifest: {
    format: "JSON_ARRAY",
    schema: {
      column_count: columns.length,
      columns: columns.map(([name, type], position) => ({ name, position, type_text: type })),
    },
    total_chunk_count: rows.length === 0 ? 0 : 1,
    total_row_count: rows.length,
    truncated: false,
  },
  result:
    rows.length === 0
      ? {}
      : { chunk_index: 0, row_offset: 0, row_count: rows.length, data_array: rows },
});

/** A statement that failed. */
export const failed = (code: string, message: string, sqlState?: string) => ({
  status: {
    state: "FAILED",
    ...(sqlState === undefined ? {} : { sql_state: sqlState }),
    error: { error_code: code, message },
  },
});

export class DatabricksWorkspace {
  /** What it answers a sign-in with. */
  signIn: { status: number; body: object } = SIGNED_IN;
  /** What it says of a statement asked about. */
  statement: (sent: Sent) => object = () => result([["it", "STRING"]], [["1"]]);
  readonly #server: https.Server;
  readonly #certificate: string;

  private constructor(key: string, certificate: string) {
    this.#certificate = certificate;
    const taken: Sent[] = [];
    this.#server = https.createServer({ key, cert: certificate }, async (request, response) => {
      let body = "";
      for await (const piece of request) body += piece;
      const answer = (status: number, said: object) =>
        response
          .writeHead(status, { "Content-Type": "application/json" })
          .end(JSON.stringify(said));
      if (request.url === "/oidc/v1/token") {
        answer(this.signIn.status, this.signIn.body);
        return;
      }
      if (request.method === "POST" && request.url === "/api/2.0/sql/statements") {
        const { statement, parameters = [] } = JSON.parse(body) as {
          statement: string;
          parameters?: { name: string; value?: string }[];
        };
        taken.push({
          text: statement,
          values: Object.fromEntries(parameters.map(({ name, value }) => [name, value ?? null])),
        });
        answer(200, { statement_id: `01ef-${taken.length}`, status: { state: "PENDING" } });
        return;
      }
      const number = /01ef-(\d+)$/.exec(request.url ?? "")?.[1];
      const sent = taken[Number(number) - 1];
      answer(
        200,
        sent === undefined ? {} : { statement_id: `01ef-${number}`, ...this.statement(sent) },
      );
    });
  }

  static async start(): Promise<DatabricksWorkspace> {
    const folder = mkdtempSync(join(tmpdir(), "novi-databricks-"));
    const [key, certificate] = [join(folder, "key"), join(folder, "cert")];
    try {
      const request =
        "req -x509 -newkey rsa:2048 -nodes -subj /CN=novi-test -days 1 -addext subjectAltName=IP:127.0.0.1";
      execFileSync("openssl", [...request.split(" "), "-keyout", key, "-out", certificate], {
        stdio: "ignore",
      });
      const made = new DatabricksWorkspace(
        readFileSync(key, "utf8"),
        readFileSync(certificate, "utf8"),
      );
      await new Promise<void>((resolve) => made.#server.listen(0, "127.0.0.1", resolve));
      return made;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** The settings of a data source that reads it, results through the workspace. */
  get settings() {
    const { port } = this.#server.address() as AddressInfo;
    return {
      host: `127.0.0.1:${port}`,
      warehouse: "abcdef0123456789",
      signIn: "principal",
      clientId: CLIENT,
      clientSecret: SECRET,
      results: "workspace",
      caCertificate: this.#certificate,
    };
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}

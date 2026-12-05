import { type Engine, engineSchema } from "@novi/core";

/**
 * The engines a Novi server offers, as `GET /api/v1/engines` answered from
 * a server with the built-in drivers. Tests render these real forms, so a
 * change to a driver's form is a change these tests see once this file is
 * taken again from a running server.
 */
export const ENGINES: Engine[] = engineSchema.array().parse([
  {
    id: "postgres",
    displayName: "PostgreSQL",
    form: {
      sections: [
        {
          controls: [
            {
              key: "host",
              kind: "text",
              label: "Host",
              help: "The database server's name or address, as Novi's server reaches it.",
              placeholder: "db.example.com",
              required: true,
            },
            {
              key: "port",
              kind: "number",
              label: "Port",
              min: 1,
              max: 65535,
              integer: true,
              default: 5432,
            },
            {
              key: "database",
              kind: "text",
              label: "Database name",
              required: true,
            },
            {
              key: "user",
              kind: "text",
              label: "User name",
              help: "Use an account that can only read. Novi never writes, but an account that cannot makes sure.",
              required: true,
            },
            {
              key: "password",
              kind: "secret",
              label: "Password",
            },
          ],
        },
        {
          title: "Security",
          controls: [
            {
              key: "tls",
              kind: "choice",
              label: "Encryption (TLS)",
              options: [
                {
                  value: "verify",
                  label: "Encrypted and verified",
                  help: "Checks that the server's certificate is valid for this host. The safest choice.",
                },
                {
                  value: "require",
                  label: "Encrypted",
                  help: "Encrypts the connection without checking the server's certificate.",
                },
                {
                  value: "disable",
                  label: "Off",
                  help: "Only for servers on a network you trust.",
                },
              ],
              default: "require",
            },
            {
              key: "caCertificate",
              kind: "secret",
              multiline: true,
              label: "CA certificate",
              help: "The certificate of the authority that signed the server's certificate, in PEM format (it starts with -----BEGIN CERTIFICATE-----). Leave it empty to trust the usual public authorities.",
              visibleWhen: {
                key: "tls",
                in: ["verify"],
              },
            },
          ],
        },
        {
          title: "Limits",
          controls: [
            {
              key: "maxConnections",
              kind: "number",
              label: "Connections at most",
              help: "How many connections Novi may open to this database at once.",
              min: 1,
              max: 50,
              integer: true,
              default: 5,
              advanced: true,
            },
          ],
        },
      ],
    },
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
  },
  {
    id: "mysql",
    displayName: "MySQL / MariaDB",
    form: {
      sections: [
        {
          description:
            "Experimental: this connection has not yet been tested against a MySQL or MariaDB server. It needs MySQL 5.7.8 or MariaDB 10.2.4, or later.",
          controls: [
            {
              key: "host",
              kind: "text",
              label: "Host",
              help: "The database server's name or address, as Novi's server reaches it.",
              placeholder: "db.example.com",
              required: true,
            },
            {
              key: "port",
              kind: "number",
              label: "Port",
              min: 1,
              max: 65535,
              integer: true,
              default: 3306,
            },
            {
              key: "database",
              kind: "text",
              label: "Database name",
              required: true,
            },
            {
              key: "user",
              kind: "text",
              label: "User name",
              help: "Use an account that can only read. Novi never writes, but an account that cannot makes sure.",
              required: true,
            },
            {
              key: "password",
              kind: "secret",
              label: "Password",
            },
          ],
        },
        {
          title: "Security",
          controls: [
            {
              key: "tls",
              kind: "choice",
              label: "Encryption (TLS)",
              options: [
                {
                  value: "verify",
                  label: "Encrypted and verified",
                  help: "Checks that the server's certificate is valid for this host. The safest choice.",
                },
                {
                  value: "require",
                  label: "Encrypted",
                  help: "Encrypts the connection without checking the server's certificate.",
                },
                {
                  value: "disable",
                  label: "Off",
                  help: "Only for servers on a network you trust.",
                },
              ],
              default: "require",
            },
            {
              key: "caCertificate",
              kind: "secret",
              multiline: true,
              label: "CA certificate",
              help: "The certificate of the authority that signed the server's certificate, in PEM format (it starts with -----BEGIN CERTIFICATE-----). Leave it empty to trust the usual public authorities.",
              visibleWhen: {
                key: "tls",
                in: ["verify"],
              },
            },
          ],
        },
        {
          title: "Limits",
          controls: [
            {
              key: "maxConnections",
              kind: "number",
              label: "Connections at most",
              help: "How many connections Novi may open to this database at once.",
              min: 1,
              max: 50,
              integer: true,
              default: 5,
              advanced: true,
            },
          ],
        },
      ],
    },
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
  },
  {
    id: "sqlite",
    displayName: "SQLite",
    form: {
      sections: [
        {
          controls: [
            {
              key: "path",
              kind: "text",
              label: "Database file",
              help: "The full path of the SQLite file on Novi's server, such as /data/shop.db. It must be in a folder the server's operator allows. Novi opens it read-only.",
              placeholder: "/data/shop.db",
              required: true,
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Queries at once",
              help: "How many queries may read the file at the same time. Each runs in a background thread of its own.",
              min: 1,
              max: 16,
              integer: true,
              default: 2,
              advanced: true,
            },
          ],
        },
      ],
    },
    capabilities: {
      structured: true,
      native: true,
      schemas: false,
      foreignKeys: true,
      cancellation: "disconnect",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
  },
  {
    id: "duckdb",
    displayName: "DuckDB",
    form: {
      sections: [
        {
          description:
            "Give a DuckDB database file, data files, or both. Novi opens everything read-only, and queries cannot read any other file.",
          controls: [
            {
              key: "path",
              kind: "text",
              label: "Database file",
              help: "The full path of a DuckDB database file on Novi's server, such as /data/analytics.duckdb. Leave it empty to query only the data files below.",
              placeholder: "/data/analytics.duckdb",
            },
            {
              key: "dataFiles",
              kind: "text",
              multiline: true,
              label: "Data files",
              help: "CSV, Parquet, or JSON files to query as tables, one full path per line. Each becomes a table named after its file: /data/sales.csv becomes sales.",
              placeholder: "/data/sales.csv\n/data/events.parquet",
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Queries at once",
              help: "How many queries may run at the same time.",
              min: 1,
              max: 16,
              integer: true,
              default: 2,
              advanced: true,
            },
            {
              key: "memoryLimitMb",
              kind: "number",
              label: "Memory limit (MB)",
              help: "The most memory this data source's queries may use together. A query that needs more fails instead of slowing the server.",
              min: 64,
              max: 1048576,
              integer: true,
              default: 2048,
              advanced: true,
            },
          ],
        },
      ],
    },
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      cancellation: "confirmed",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
    },
  },
]);

/** One engine of the fixture by id. */
export function engine(id: string): Engine {
  const found = ENGINES.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`No engine ${id} in the fixture.`);
  return found;
}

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
              required: true,
            },
            {
              key: "password",
              kind: "secret",
              label: "Password",
            },
            {
              key: "tls",
              kind: "choice",
              label: "Encryption (TLS)",
              options: [
                {
                  value: "verify",
                  label: "Encrypted and verified",
                },
                {
                  value: "require",
                  label: "Encrypted, not verified",
                },
                {
                  value: "disable",
                  label: "Off",
                  help: "Only on a network you trust.",
                },
              ],
              default: "require",
            },
            {
              key: "caCertificate",
              kind: "secret",
              multiline: true,
              label: "CA certificate",
              help: "In PEM form. Leave empty to trust the public authorities.",
              visibleWhen: {
                key: "tls",
                in: ["verify"],
              },
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Connections at once",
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
            "Experimental. Needs MySQL 8.0.17 or later, or MariaDB, with its time zone tables loaded.",
          controls: [
            {
              key: "host",
              kind: "text",
              label: "Host",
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
              required: true,
            },
            {
              key: "password",
              kind: "secret",
              label: "Password",
            },
            {
              key: "tls",
              kind: "choice",
              label: "Encryption (TLS)",
              options: [
                {
                  value: "verify",
                  label: "Encrypted and verified",
                },
                {
                  value: "require",
                  label: "Encrypted, not verified",
                },
                {
                  value: "disable",
                  label: "Off",
                  help: "Only on a network you trust.",
                },
              ],
              default: "require",
            },
            {
              key: "caCertificate",
              kind: "secret",
              multiline: true,
              label: "CA certificate",
              help: "In PEM form. Leave empty to trust the public authorities.",
              visibleWhen: {
                key: "tls",
                in: ["verify"],
              },
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Connections at once",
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
              placeholder: "/data/shop.db",
              required: true,
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Queries at once",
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
          controls: [
            {
              key: "path",
              kind: "text",
              label: "Database file",
              placeholder: "/data/analytics.duckdb",
            },
            {
              key: "dataFiles",
              kind: "text",
              multiline: true,
              label: "Data files",
              help: "CSV, Parquet, or JSON, one path per line.",
              placeholder: "/data/sales.csv\n/data/events.parquet",
            },
            {
              key: "maxConnections",
              kind: "number",
              label: "Queries at once",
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

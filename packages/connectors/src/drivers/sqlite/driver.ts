import {
  type FormSpec,
  type FormValue,
  NoviError,
  SQL_LANGUAGE,
  SQLITE_FUNCTIONS,
} from "@novi/core/engine";
import { integerSetting, requiredText } from "../../config.ts";
import { hostedDriver } from "../../host/driver.ts";
import { type ConnectContext, DEFAULT_STATEMENT_LIMIT, type Driver } from "../../types.ts";

/** The connection form. What its settings mean is in "Connecting data sources" in docs/running.md. */
const form: FormSpec = {
  sections: [
    {
      controls: [
        {
          key: "path",
          kind: "text",
          label: "File on the server that runs Novi",
          help: "The path of a SQLite file in one of the folders below.",
          serverPath: true,
          required: true,
        },
        {
          key: "maxConnections",
          kind: "number",
          label: "Connections at most",
          min: 1,
          max: 16,
          integer: true,
          default: 2,
          advanced: true,
        },
      ],
    },
  ],
};

/** SQLite files, one synchronous connection per host. */
export function sqliteDriver(): Driver {
  return hostedDriver(
    {
      id: "sqlite",
      displayName: "SQLite",
      experimental: false,
      form,
      // A file each server opens, which may be on storage they share.
      defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
      statementLimitPerServer: false,
      // A column whose type name says nothing of its values (UUID, STRING) is read by them, and a
      // person's own SQL is refused where a value does not fit its column's number type.
      readingRevision: 2,
      capabilities: {
        structured: true,
        native: true,
        schemas: false,
        foreignKeys: true,
        cancellation: "confirmed",
        readOnly: "connection",
        binds: true,
        limits: { time: false, rows: false, bytes: false, read: false },
        billsByRead: false,
        resumesListing: true,
      },
    },
    {
      entry: new URL("./engine.ts", import.meta.url),
      languages: [SQL_LANGUAGE],
      configure: (config, context) => ({ exclusive: readSettings(config, context).size }),
    },
  );
}

/** Settings checked both on admitting a pool and on opening each member. */
export function readSettings(config: FormValue, context: ConnectContext) {
  const path = requiredText(config, "path", "Enter the path of the SQLite file.");
  const size = integerSetting(config, "maxConnections", 2, {
    min: 1,
    max: 16,
    label: "Connections at most",
  });
  const missing = (context.session.functions ?? []).filter(
    (name) =>
      !Object.hasOwn(SQLITE_FUNCTIONS.scalar, name) &&
      !Object.hasOwn(SQLITE_FUNCTIONS.aggregate, name),
  );
  if (missing.length > 0) {
    throw new NoviError(
      "unsupported",
      `The SQLite driver cannot register the functions its dialect needs: ${missing.join(", ")}.`,
    );
  }

  return { path, size };
}

import type { ConnectionOptions } from "node:tls";
import type { FormControl, FormSpec, FormValue } from "@novi/core";
import {
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "../config.ts";

/**
 * The connection form of database servers reached by host and port with a
 * user name and password (PostgreSQL, MySQL, Redshift), and how its value
 * is read. What its settings mean is in "Connecting data sources" in
 * docs/running.md, not on the form.
 */

/** Safest first, as the form lists them. */
const TLS_MODES = ["verify", "require", "disable"] as const;
export type TlsMode = (typeof TLS_MODES)[number];

/**
 * Every engine starts at encrypted and verified. A source saved without a
 * choice before this was the default had one written for it when the
 * application database was migrated, so it keeps what it was saved with.
 */
const DEFAULT_TLS: TlsMode = "verify";

const TLS_LABELS: Readonly<Record<TlsMode, string>> = {
  verify: "Encrypted and verified",
  require: "Encrypted, certificate not checked",
  disable: "Off (trusted networks only)",
};

/** The controls of a connection's encryption, read as `tls` and `caCertificate`. */
const tlsControls = (modes: readonly TlsMode[]): FormControl[] => [
  {
    key: "tls",
    kind: "choice",
    label: "Encryption (TLS)",
    options: modes.map((value) => ({ value, label: TLS_LABELS[value] })),
    default: DEFAULT_TLS,
  },
  {
    key: "caCertificate",
    kind: "secret",
    multiline: true,
    label: "CA certificate (PEM)",
    visibleWhen: { key: "tls", in: ["verify"] },
    // Needed only where the server's certificate is not signed by a public authority.
    advanced: true,
  },
];

/** The same, for an engine whose servers may be reached in the clear. */
export const TLS_CONTROLS = tlsControls(TLS_MODES);

/** The control of how many connections a source opens, read as `maxConnections`. */
export const connectionsControl = (connections = 5): FormControl => ({
  key: "maxConnections",
  kind: "number",
  label: "Connections at most",
  min: 1,
  max: 50,
  integer: true,
  default: connections,
  advanced: true,
});

/** What differs between engines on the form: defaults and examples. */
export interface ServerFormOptions {
  port: number;
  /** An example host, shown in the empty field. */
  host?: string;
  /** An example database name, shown in the empty field. */
  database?: string;
  /** The most connections the pool opens, until an administrator chooses; 5 when absent. */
  connections?: number;
  /**
   * Set where every server the engine reads can encrypt, so the form has no
   * choice that would send the password and the data in the clear.
   */
  alwaysEncrypted?: true;
}

/** The ways to connect an engine's form offers. */
const modesOf = ({ alwaysEncrypted }: ServerFormOptions): readonly TlsMode[] =>
  alwaysEncrypted === true ? TLS_MODES.filter((mode) => mode !== "disable") : TLS_MODES;

/** The connection form, with an engine's defaults. */
export function serverForm(options: ServerFormOptions): FormSpec {
  return {
    sections: [
      {
        controls: [
          {
            key: "host",
            kind: "text",
            label: "Host",
            placeholder: options.host ?? "db.example.com",
            required: true,
          },
          {
            key: "port",
            kind: "number",
            label: "Port",
            min: 1,
            max: 65_535,
            integer: true,
            default: options.port,
          },
          {
            key: "database",
            kind: "text",
            label: "Database name",
            ...(options.database === undefined ? {} : { placeholder: options.database }),
            required: true,
          },
          {
            key: "user",
            kind: "text",
            label: "User name",
            placeholder: "novi_reader",
            required: true,
          },
          { key: "password", kind: "secret", label: "Password" },
        ],
      },
      { controls: tlsControls(modesOf(options)) },
      { controls: [connectionsControl(options.connections)] },
    ],
  };
}

/** The settings a server connection form gives. */
export interface ServerSettings {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | undefined;
  tls: TlsMode;
  ca: string | undefined;
  size: number;
}

/** Reads and checks a server connection form's value, with the engine's defaults. */
export function readServerSettings(config: FormValue, options: ServerFormOptions): ServerSettings {
  return {
    host: requiredText(config, "host", "Enter the host of the database server."),
    port: integerSetting(config, "port", options.port, {
      min: 1,
      max: 65_535,
      label: "The port",
    }),
    database: requiredText(config, "database", "Enter the name of the database."),
    user: requiredText(config, "user", "Enter the user name Novi signs in with."),
    password: secretSetting(config, "password"),
    tls: choiceSetting(config, "tls", modesOf(options), DEFAULT_TLS),
    ca: textSetting(config, "caCertificate"),
    size: integerSetting(config, "maxConnections", options.connections ?? 5, {
      min: 1,
      max: 50,
      label: "Connections at most",
    }),
  };
}

/** Node's TLS options for a mode: none, encrypted only, or encrypted and verified. */
export function tlsOptions(settings: ServerSettings): ConnectionOptions | false {
  if (settings.tls === "disable") return false;
  if (settings.tls === "require") return { rejectUnauthorized: false };
  return settings.ca === undefined
    ? { rejectUnauthorized: true }
    : { rejectUnauthorized: true, ca: settings.ca };
}

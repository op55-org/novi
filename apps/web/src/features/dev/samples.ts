import type { FormSpec } from "@novi/core";

/**
 * A connection form as a PostgreSQL driver would describe it, for the
 * gallery and the tests: required text, a number with bounds, a secret, a
 * choice with help, and advanced settings, one shown only when another is on.
 */
export const connectionSpec: FormSpec = {
  sections: [
    {
      title: "Connection",
      description:
        "Where the database is, and the account Novi reads it with. Use an account that can only read.",
      controls: [
        { kind: "text", key: "host", label: "Host", placeholder: "db.example.com", required: true },
        {
          kind: "number",
          key: "port",
          label: "Port",
          default: 5432,
          min: 1,
          max: 65535,
          integer: true,
          required: true,
        },
        {
          kind: "text",
          key: "database",
          label: "Database",
          placeholder: "analytics",
          required: true,
        },
        { kind: "text", key: "user", label: "User", required: true },
        { kind: "secret", key: "password", label: "Password" },
        {
          kind: "choice",
          key: "sslMode",
          label: "SSL mode",
          default: "require",
          options: [
            { value: "disable", label: "Off", help: "Only on a private network you trust." },
            {
              value: "require",
              label: "Required",
              help: "Encrypts the connection without checking the certificate.",
            },
            {
              value: "verify-ca",
              label: "Verify the authority",
              help: "Also checks who signed the server's certificate.",
            },
            {
              value: "verify-full",
              label: "Verify fully",
              help: "Also checks the certificate names this host.",
            },
          ],
        },
      ],
    },
    {
      title: "Options",
      controls: [
        {
          kind: "text",
          key: "schemas",
          label: "Schemas",
          help: "Separate several with commas. Leave it empty to read every schema the account can see.",
          placeholder: "public, sales",
        },
        {
          kind: "number",
          key: "timeoutSeconds",
          label: "Connection timeout",
          help: "Seconds to wait for the database to answer.",
          default: 10,
          min: 1,
          max: 120,
          integer: true,
          advanced: true,
        },
        {
          kind: "toggle",
          key: "sshTunnel",
          label: "Connect through an SSH tunnel",
          help: "For databases reachable only through a bastion host.",
          advanced: true,
        },
        {
          kind: "text",
          key: "sshHost",
          label: "SSH host",
          required: true,
          advanced: true,
          visibleWhen: { key: "sshTunnel", in: [true] },
        },
        {
          kind: "secret",
          key: "sshKey",
          label: "SSH private key",
          multiline: true,
          required: true,
          advanced: true,
          visibleWhen: { key: "sshTunnel", in: [true] },
        },
      ],
    },
  ],
};

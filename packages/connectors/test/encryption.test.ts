import type { FormControl } from "@novi/core";
import { describe, expect, it } from "vitest";
import { tlsMessage } from "../src/errors.ts";
import {
  clickhouseDriver,
  duckdbDriver,
  influxdbDriver,
  mariadbDriver,
  mysqlDriver,
  postgresDriver,
  redshiftDriver,
  sqliteDriver,
  sqlserverDriver,
  trinoDriver,
} from "../src/index.ts";
import { contextFor } from "./support/languages.ts";

/** Every engine that connects over a network starts encrypted and verified. */

const drivers = [
  clickhouseDriver(),
  duckdbDriver(),
  influxdbDriver(),
  mariadbDriver(),
  mysqlDriver(),
  postgresDriver(),
  redshiftDriver(),
  sqliteDriver(),
  sqlserverDriver(),
  trinoDriver(),
];

const control = (driver: (typeof drivers)[number], key: string): FormControl | undefined =>
  driver.form.sections.flatMap((section) => section.controls).find((each) => each.key === key);

describe("a new data source's encryption", () => {
  const networked = drivers.filter((driver) => control(driver, "tls") !== undefined);

  it("is offered by every engine reached over a network", () => {
    expect(networked.map((driver) => driver.id).sort()).toEqual([
      "clickhouse",
      "influxdb",
      "mariadb",
      "mysql",
      "postgres",
      "redshift",
      "sqlserver",
      "trino",
    ]);
  });

  it.each(networked.map((driver) => [driver.id, driver] as const))(
    "starts at encrypted and verified on %s",
    (_, driver) => {
      const tls = control(driver, "tls");
      expect(tls && "default" in tls ? tls.default : undefined).toBe("verify");
      // The authority's certificate is needed only for a private one.
      expect(control(driver, "caCertificate")).toMatchObject({ advanced: true });
    },
  );

  it.each([
    ["clickhouse", "verify, require, disable"],
    ["influxdb", "verify, require, disable"],
    ["mariadb", "disable, require, verify"],
    ["mysql", "disable, require, verify"],
    ["postgres", "disable, require, verify"],
    ["redshift", "disable, require, verify"],
  ])("is refused on %s when it is none of those it offers, which it names", async (id, choices) => {
    const driver = networked.find((each) => each.id === id);
    const settings = {
      host: "db.example.com",
      database: "shop",
      user: "novi",
      password: "s3cret",
      token: "s3cret",
      tls: "maybe",
    };
    await expect(driver?.connect(settings, contextFor(id))).rejects.toMatchObject({
      code: "invalid-request",
      message: `The setting "tls" must be one of: ${choices}.`,
    });
  });
});

describe("a certificate that cannot be verified", () => {
  const failure = (code: string) => tlsMessage(Object.assign(new Error(code), { code }));

  it.each([
    [
      "SELF_SIGNED_CERT_IN_CHAIN",
      /not signed by an authority Novi trusts/,
      /Paste the certificate/,
    ],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", /not signed by an authority/, /Paste the certificate/],
    ["ERR_TLS_CERT_ALTNAME_INVALID", /different host name/, /name on the certificate/],
    ["CERT_HAS_EXPIRED", /expired/, /Renew it/],
  ])("%s says what failed and both ways on", (code, what, fix) => {
    const message = failure(code);
    expect(message).toMatch(what);
    expect(message).toMatch(fix);
    expect(message).toContain("“Encrypted, certificate not checked”");
    expect(message).toMatch(/anyone in the path could pose as the server/);
  });

  it("says so when the server offers no encryption", () => {
    expect(failure("HANDSHAKE_NO_SSL_SUPPORT")).toMatch(
      /does not accept encrypted connections.*“Off \(trusted networks only\)”.*in the clear/,
    );
  });
});

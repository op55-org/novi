import type { FormControl } from "@novi/core";
import { describe, expect, it } from "vitest";
import { tlsMessage } from "../src/errors.ts";
import * as connectors from "../src/index.ts";
import type { Driver } from "../src/types.ts";
import { REGISTERED } from "./engines/index.ts";

/** Every engine that connects over a network starts encrypted and verified. */

/** The drivers of the engines the server registers: the package exports each as its id and `Driver`. */
const drivers = REGISTERED.map(({ id }): Driver => {
  const make = (connectors as Record<string, unknown>)[`${id}Driver`];
  if (typeof make !== "function") throw new Error(`The package exports no ${id}Driver.`);
  return make();
});

const control = (driver: Driver, key: string): FormControl | undefined =>
  driver.form.sections.flatMap((section) => section.controls).find((each) => each.key === key);

describe("a new data source's encryption", () => {
  const networked = drivers.filter((driver) => control(driver, "host") !== undefined);

  it("is offered by every engine reached over a network", () => {
    expect(networked.length).toBeGreaterThan(0);
    for (const driver of networked) {
      expect({ id: driver.id, offered: control(driver, "tls") !== undefined }).toEqual({
        id: driver.id,
        offered: true,
      });
    }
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

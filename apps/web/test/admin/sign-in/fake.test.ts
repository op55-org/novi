import { type FormValue, type ProviderCheck, signInProviderRoutes } from "@novi/core";
import { describe, expect, it } from "vitest";
import { CERTIFICATE, NEXT_CERTIFICATE } from "./certificates.ts";
import { FakeSignInNovi, SAML_METADATA } from "./fake.ts";

/**
 * The fake refuses of a certificates field what the server refuses
 * (`apps/server/test/saml-admin.test.ts`, "takes nothing of a certificates
 * field that is not certificates throughout"), so no test of a screen
 * passes on what a server would not take.
 */

const base64Of = (pem: string) => pem.replace(/-----[A-Z ]+-----|\s/g, "");
const pemOf = (base64: string) =>
  `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----`;
/** The bytes of several, one after another, in one base64. */
const joined = (...pems: string[]) => btoa(pems.map((pem) => atob(base64Of(pem))).join(""));

const both = `${CERTIFICATE}\n${NEXT_CERTIFICATE}`;
const refused: [name: string, certificates: string][] = [
  ["nothing", " "],
  ["words", "The one of last year"],
  ["a second one cut short", `${CERTIFICATE}\n${NEXT_CERTIFICATE.slice(0, -30)}`],
  ["words beside one", `${CERTIFICATE}\nThe next one follows.`],
  ["two in one block", pemOf(joined(CERTIFICATE, NEXT_CERTIFICATE))],
  ["two in one, bare", joined(CERTIFICATE, NEXT_CERTIFICATE)],
  [
    "one and a piece of the next in one block",
    pemOf(btoa(atob(joined(CERTIFICATE, NEXT_CERTIFICATE)).slice(0, -5))),
  ],
  ["one with a sign among it", pemOf(base64Of(CERTIFICATE).replace(/^.{4}/, "$&*"))],
  ["a whole sequence of bytes that is no certificate", pemOf("MAA=")],
  [
    "one with a sign of it changed",
    pemOf(base64Of(CERTIFICATE).replace(/.(?=.{300}$)/, (sign) => (sign === "A" ? "B" : "A"))),
  ],
  ["one without its end", pemOf(btoa(atob(base64Of(CERTIFICATE)).slice(0, -1)))],
  [
    "a private key beside one",
    `${CERTIFICATE}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----`,
  ],
];

describe("the fake's certificates field", () => {
  const settingsWith = (certificates: string): FormValue => ({
    source: "entered",
    ...SAML_METADATA.says,
    certificates,
    startsThere: false,
  });
  const send = async (api: FakeSignInNovi, method: string, path: string, body: unknown) => {
    const response = await api.fetch(`https://novi.example.com${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const checkOf = async (api: FakeSignInNovi, certificates: string) =>
    (
      await send(api, "POST", signInProviderRoutes.check.path, {
        type: "saml",
        settings: settingsWith(certificates),
      })
    ).body as ProviderCheck;
  const acme = (api: FakeSignInNovi) =>
    api.addProvider({ name: "Acme", type: "saml", settings: settingsWith(both), secrets: {} });

  it.each(refused)("refuses %s, and keeps what was saved", async (_name, certificates) => {
    const api = new FakeSignInNovi();
    const { id } = acme(api);
    expect((await checkOf(api, certificates)).ok).toBe(false);
    const answer = await send(api, "PATCH", `/api/v1/sign-in-providers/${id}`, {
      revision: 1,
      settings: settingsWith(certificates),
    });
    expect(answer).toMatchObject({
      status: 400,
      body: { error: { details: { field: "certificates" } } },
    });
    expect(api.providers.get(id)).toMatchObject({
      revision: 1,
      settings: { certificates: both },
    });
  });

  it.each([
    ["one", CERTIFICATE, CERTIFICATE],
    ["one, bare", base64Of(NEXT_CERTIFICATE), NEXT_CERTIFICATE],
    ["two, one of them twice", `${both}\n${CERTIFICATE}`, both],
  ])("takes %s", async (_name, certificates, kept) => {
    const api = new FakeSignInNovi();
    const { id } = acme(api);
    expect(await checkOf(api, certificates)).toEqual({ ok: true });
    const answer = await send(api, "PATCH", `/api/v1/sign-in-providers/${id}`, {
      revision: 1,
      settings: settingsWith(certificates),
    });
    expect(answer.status).toBe(200);
    expect(api.providers.get(id)?.settings.certificates).toBe(kept);
  });
});

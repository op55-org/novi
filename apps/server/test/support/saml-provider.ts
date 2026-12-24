import { randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  type Asked,
  BEARER,
  DSIG,
  encodeResponse,
  escapeText,
  PERSISTENT,
  readAsked,
  type Said,
  SAMLP,
  type SamlKey,
  type SignedPart,
  type Signing,
  STATUS,
  samlKey,
  signingWith,
  writeResponse,
} from "./saml-xml.ts";

/**
 * A SAML 2.0 identity provider of Novi's own, for tests and walkthroughs,
 * as strict as a real one: it answers only an application registered with
 * it, only at the address registered, and by a form the browser posts. It
 * publishes metadata, signs with a key made for the run, and listens on a
 * loopback port of its own over plain http.
 *
 * Who signs in is chosen by `approveAs` (tests) or, when nobody is chosen,
 * on a page that lists the provider's people (walkthroughs). `say`,
 * `signing`, `signs`, and `tamper` make it answer as a broken or hostile
 * provider would, or as someone between it and Novi.
 */

export interface SamlPerson {
  nameId: string;
  /** The name ID's format; persistent when absent. */
  format?: string;
  attributes: Record<string, string | readonly string[]>;
}

/** An application registered with the provider. */
export interface SamlApplication {
  entityId: string;
  callback: string;
}

export interface SamlTestProvider {
  issuer: string;
  metadataUrl: string;
  signOnUrl: string;
  /** Where someone starts at the provider: the first application's tile. */
  startUrl: string;
  /** What it signs with, and publishes. */
  key: SamlKey;
  people: SamlPerson[];
  applications: SamlApplication[];
  approveAs(person: SamlPerson | null): void;
  /** What the next answers say instead of the truth. */
  say: Partial<Said>;
  /** How the next answers are signed instead of properly. */
  signing: Partial<Signing>;
  signs: SignedPart;
  /** What is done to an answer once it is signed. */
  tamper: ((xml: string) => string) | null;
  /** What its metadata address answers instead of its metadata. */
  metadata: ((response: ServerResponse) => void) | null;
  /** The `RelayState` sent with an answer nobody asked for. */
  ownRelayState: string | null;
  /** Everything as it should be again. */
  behave(): void;
  /** Every request it received, by path. */
  requests: string[];
  /** Every response it wrote, for tests that look for them where they must not be. */
  issued: string[];
  /** The answer as it would post it, about `person`, to a request or to none. */
  answer(person: SamlPerson, asked: Asked | null): { xml: string; relayState: string | null };
  /** What an answer about `person` says when nothing is wrong. */
  truth(person: SamlPerson, asked: Asked | null): Said;
  close(): Promise<void>;
}

const MINUTE = 60_000;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const newId = () => `_${randomBytes(16).toString("hex")}`;

/** Its metadata, naming `keys` as what it signs with. */
export function metadataXml(input: {
  issuer: string;
  signOnUrl: string;
  keys: readonly SamlKey[];
}): string {
  const keys = input.keys.map(
    (key) =>
      `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="${DSIG}"><ds:X509Data><ds:X509Certificate>
${(key.base64.match(/.{1,64}/g) ?? []).join("\n")}
</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Of the tests' provider -->
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeHtml(input.issuer)}">
  <md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="${SAMLP}">
    ${keys.join("\n    ")}
    <md:NameIDFormat>${PERSISTENT}</md:NameIDFormat>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escapeHtml(`${input.signOnUrl}/post`)}"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${escapeHtml(input.signOnUrl)}"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;
}

function page(response: ServerResponse, status: number, title: string, body: string): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  response.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>${title}</title></head><body>${body}</body></html>`,
  );
}

/** Starts a provider on a loopback port, named in its addresses as `host`. */
export async function startSamlProvider(options: {
  applications: SamlApplication[];
  people?: SamlPerson[];
  host?: string;
  port?: number;
}): Promise<SamlTestProvider> {
  const sockets = new Set<Socket>();
  let chosen: SamlPerson | null = null;

  const provider: SamlTestProvider = {
    issuer: "",
    metadataUrl: "",
    signOnUrl: "",
    startUrl: "",
    key: samlKey(),
    people: options.people ?? [],
    applications: options.applications,
    approveAs(person) {
      chosen = person;
    },
    say: {},
    signing: {},
    signs: "assertion",
    tamper: null,
    metadata: null,
    ownRelayState: null,
    behave() {
      provider.say = {};
      provider.signing = {};
      provider.signs = "assertion";
      provider.tamper = null;
      provider.metadata = null;
      provider.ownRelayState = null;
    },
    requests: [],
    issued: [],
    truth(person, asked) {
      const application = provider.applications.find(
        (each) => asked === null || each.entityId === asked.issuer,
      );
      if (!application) throw new Error("No such application is registered.");
      const now = Date.now();
      return {
        responseId: newId(),
        status: [`${STATUS}Success`],
        destination: application.callback,
        responseIssuer: provider.issuer,
        responseInResponseTo: asked?.id ?? null,
        assertionId: newId(),
        version: "2.0",
        issuer: provider.issuer,
        audiences: [[application.entityId]],
        conditions: "",
        notBefore: now - 5 * MINUTE,
        notOnOrAfter: now + 5 * MINUTE,
        confirmations: [
          {
            method: BEARER,
            recipient: application.callback,
            inResponseTo: asked?.id ?? null,
            notBefore: null,
            notOnOrAfter: now + 5 * MINUTE,
          },
        ],
        nameId: escapeText(person.nameId),
        nameIdFormat: person.format ?? PERSISTENT,
        signedIn: true,
        sessionEnds: null,
        attributes: person.attributes,
        typedValues: false,
      };
    },
    answer(person, asked) {
      const written = writeResponse(
        { ...provider.truth(person, asked), ...provider.say },
        provider.signs,
        signingWith(provider.key, provider.signing),
      );
      const xml = provider.tamper ? provider.tamper(written) : written;
      provider.issued.push(xml);
      return { xml, relayState: asked ? asked.relayState : provider.ownRelayState };
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };

  /** Posts an answer through the browser, at once where it runs scripts. */
  const post = (response: ServerResponse, person: SamlPerson, asked: Asked | null) => {
    const { xml, relayState } = provider.answer(person, asked);
    const callback = asked?.callback ?? provider.applications[0]?.callback ?? "";
    const field = (name: string, value: string) =>
      `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
    page(
      response,
      200,
      "Test provider: signing in",
      `<form method="post" action="${escapeHtml(callback)}">${field("SAMLResponse", encodeResponse(xml))}${relayState === null ? "" : field("RelayState", relayState)}<button>Continue</button></form><script>document.forms[0].submit()</script>`,
    );
  };

  const signOn = (response: ServerResponse, url: URL, asked: Asked | null) => {
    const pick = url.searchParams.get("person");
    const person = pick === null ? chosen : provider.people.find((each) => each.nameId === pick);
    if (person) {
      post(response, person, asked);
      return;
    }
    const items = provider.people.map((each) => {
      const next = new URL(url);
      next.searchParams.set("person", each.nameId);
      const label = String(each.attributes.displayName ?? each.nameId);
      return `<li><a href="${escapeHtml(`${next.pathname}${next.search}`)}">${escapeHtml(label)}</a> <span>${escapeHtml(String(each.attributes.email ?? ""))}</span></li>`;
    });
    page(
      response,
      200,
      "Test provider: sign in",
      `<h1>Sign in to the test provider</h1><ul>${items.join("")}</ul>`,
    );
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", provider.issuer || "http://127.0.0.1");
    provider.requests.push(url.pathname);
    if (request.method !== "GET") return page(response, 405, "Test provider", "Not that way.");
    if (url.pathname === "/metadata") {
      if (provider.metadata) return provider.metadata(response);
      response.writeHead(200, { "content-type": "application/samlmetadata+xml" });
      response.end(metadataXml({ ...provider, keys: [provider.key] }));
      return;
    }
    if (url.pathname === "/start") return signOn(response, url, null);
    if (url.pathname === "/sso") {
      let asked: Asked;
      try {
        asked = readAsked(url.href);
      } catch {
        return page(response, 400, "Test provider", "Not a request.");
      }
      const known = provider.applications.some(
        (each) => each.entityId === asked.issuer && each.callback === asked.callback,
      );
      // An unknown application, or another address than its own, is never answered.
      if (!known || !/^[A-Za-z_]/.test(asked.id) || asked.destination !== provider.signOnUrl) {
        return page(response, 400, "Test provider", "Unknown application or address.");
      }
      return signOn(response, url, asked);
    }
    page(response, 404, "Test provider", "Nothing here.");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve));
  const { port } = server.address() as AddressInfo;
  provider.issuer = `http://${host}:${port}/metadata`;
  provider.metadataUrl = provider.issuer;
  provider.signOnUrl = `http://${host}:${port}/sso`;
  provider.startUrl = `http://${host}:${port}/start`;
  return provider;
}

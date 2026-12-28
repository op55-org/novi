import type { HostLookup } from "@novi/connectors";
import {
  type FormSpec,
  type FormValue,
  hasControlCharacters,
  isNoviError,
  type Json,
  NoviError,
} from "@novi/core";
import type { Services } from "../../services.ts";
import { cannotPostBack } from "../cookies.ts";
import { mayReach, namesLoopback, outboundCause, outboundFor } from "../outbound.ts";
import type { RedirectProvider } from "../providers.ts";
import { type Certificate, CertificateError, readCertificates } from "./certificates.ts";
import { type AttributeNames, identityOf } from "./identity.ts";
import type { Metadata, Published } from "./metadata.ts";
import { SAML_PROBLEMS, untrusted } from "./problems.ts";
import { entityIdOf, noviMetadata, signOnAddress } from "./request.ts";

/**
 * SAML 2.0's web browser sign-on, with Novi as the service provider: an
 * unsigned request by the redirect binding, and a signed response the
 * browser posts back. What a response is held to is in `response.ts` and
 * `signature.ts`.
 *
 * An encrypted assertion is refused, in words that say what to turn off.
 * It reaches Novi over TLS through the browser of the person it is about,
 * and holds nothing that person may not know; reading one would take
 * another library, a private key to keep, and block ciphers (CBC) whose
 * padding can be guessed at by asking.
 */

/** The most characters of metadata read. A tenant's own is a tenth of it; a federation's list is far over. */
const MAX_METADATA = 1024 * 1024;

/** This kind's `type`. */
export const SAML_TYPE = "saml";

/** The settings are read from the provider's metadata, or entered: what is saved is always the latter. */
const FORM: FormSpec = {
  sections: [
    {
      controls: [
        {
          kind: "choice",
          key: "source",
          label: "Provider's settings",
          options: [
            { value: "address", label: "Read its metadata at an address" },
            { value: "document", label: "Read its metadata, pasted" },
            { value: "entered", label: "As entered here" },
          ],
          default: "address",
          required: true,
        },
        {
          kind: "text",
          key: "metadataUrl",
          label: "Metadata address",
          placeholder: "https://login.example.com/metadata",
          required: true,
          visibleWhen: { key: "source", in: ["address"] },
        },
        {
          kind: "text",
          key: "metadata",
          label: "Metadata",
          placeholder: "<EntityDescriptor …",
          multiline: true,
          required: true,
          visibleWhen: { key: "source", in: ["document"] },
        },
        {
          kind: "text",
          key: "signOnUrl",
          label: "Sign-on address",
          placeholder: "https://login.example.com/sso",
          required: true,
          visibleWhen: { key: "source", in: ["entered"] },
        },
        {
          kind: "text",
          key: "issuer",
          label: "Issuer",
          required: true,
          visibleWhen: { key: "source", in: ["entered"] },
        },
        {
          kind: "text",
          key: "certificates",
          label: "Signing certificate",
          help: "Two or more while the provider changes from one to the next.",
          placeholder: "-----BEGIN CERTIFICATE-----",
          multiline: true,
          required: true,
          visibleWhen: { key: "source", in: ["entered"] },
        },
        { kind: "text", key: "emailAttribute", label: "Email attribute", advanced: true },
        { kind: "text", key: "nameAttribute", label: "Name attribute", advanced: true },
        {
          kind: "text",
          key: "subjectAttribute",
          label: "Identifier attribute",
          help: "The name ID when empty. It must never change for a person.",
          advanced: true,
        },
        {
          kind: "toggle",
          key: "startsThere",
          label: "People can start at the provider",
          help: "Anyone who can sign in there can then make another person's browser sign in as them.",
          default: false,
          advanced: true,
        },
      ],
    },
  ],
};

export interface SamlOptions {
  /** The longest reading metadata may take, in milliseconds. */
  timeoutMs?: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
}

const invalid = (field: string, message: string) =>
  new NoviError("invalid-request", message, { details: { field } });

const textIn = (value: Json | undefined): string => (typeof value === "string" ? value.trim() : "");

/** An address of the provider's, held to where Novi and its people may be sent. */
function readAddress(
  services: Pick<Services, "config">,
  field: string,
  label: string,
  value: Json | undefined,
): string {
  const text = textIn(value);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid(field, `Enter the ${label}, which starts with https://.`);
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") {
    throw invalid(field, `The ${label} has no user name, password, or fragment.`);
  }
  if (!mayReach(services, url)) {
    throw invalid(
      field,
      url.protocol === "http:" && namesLoopback(url.hostname)
        ? `The ${label} is reached over https. For a provider on this machine, the operator can set NOVI_SIGN_IN_LOOPBACK_HTTP=true.`
        : `The ${label} starts with https://.`,
    );
  }
  return url.href;
}

function readCertificateText(value: Json | undefined): Certificate[] {
  try {
    return readCertificates(textIn(value));
  } catch (error) {
    if (error instanceof CertificateError) throw invalid("certificates", error.message);
    throw error;
  }
}

/** An entity ID as it is kept: SAML allows 1024 characters. */
function readIssuer(value: Json | undefined): string {
  const issuer = textIn(value);
  if (issuer === "") throw invalid("issuer", "Enter the provider's entity ID, its issuer.");
  if (issuer.length > 1024 || hasControlCharacters(issuer)) {
    throw invalid("issuer", "This is not an entity ID a provider could have.");
  }
  return issuer;
}

/** The settings as they are used: always those kept, never read from metadata again. */
function readKept(services: Pick<Services, "config">, value: FormValue): Published {
  return {
    signOnUrl: readAddress(services, "signOnUrl", "sign-on address", value.signOnUrl),
    issuer: readIssuer(value.issuer),
    certificates: readCertificateText(value.certificates),
  };
}

const WANTS_SIGNED_REQUESTS =
  "This provider's metadata asks for signed requests, which Novi does not send. Have the provider take unsigned requests from Novi, then try it; a provider that cannot will refuse everyone.";

const NAME_KEYS = ["emailAttribute", "nameAttribute", "subjectAttribute"] as const;

function readName(key: (typeof NAME_KEYS)[number], value: Json | undefined): string | null {
  const name = textIn(value);
  if (name.length > 256 || hasControlCharacters(name)) {
    throw invalid(key, "An attribute's name is at most 256 characters, on one line.");
  }
  return name === "" ? null : name;
}

const namesIn = (value: FormValue): AttributeNames => ({
  email: readName("emailAttribute", value.emailAttribute),
  name: readName("nameAttribute", value.nameAttribute),
  subject: readName("subjectAttribute", value.subjectAttribute),
});

/** A SAML 2.0 provider, with its limits. */
export function createSamlProvider(options: SamlOptions = {}): RedirectProvider {
  const limits = {
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: MAX_METADATA,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  };

  /** What is published at `value`'s metadata address, in words when it is not there. */
  async function fetchMetadata(services: Services, value: Json | undefined): Promise<string> {
    const url = readAddress(services, "metadataUrl", "metadata address", value);
    const { host } = new URL(url);
    let response: Response;
    try {
      response = await outboundFor(services, limits).fetch(url, {
        headers: { accept: "application/samlmetadata+xml, application/xml, text/xml" },
      });
    } catch (error) {
      const outbound = outboundCause(error);
      if (outbound) throw invalid("metadataUrl", outbound.message);
      throw error;
    }
    if (!response.ok) {
      throw invalid(
        "metadataUrl",
        `${host} answered ${response.status} at this address, not with metadata. Check the address.`,
      );
    }
    return response.text();
  }

  /** The provider's settings, from wherever the form says they come. Entered by hand they say nothing of requests. */
  async function readSettings(services: Services, value: FormValue): Promise<Metadata> {
    if (value.source === "entered") {
      return { ...readKept(services, value), wantsSignedRequests: false };
    }
    const pasted = value.source === "document";
    const { MetadataError, readMetadata } = await import("./metadata.ts");
    const text = pasted ? textIn(value.metadata) : await fetchMetadata(services, value.metadataUrl);
    try {
      const published = readMetadata(text, MAX_METADATA);
      const signOnUrl = readAddress(services, "", "sign-on address", published.signOnUrl);
      return { ...published, issuer: readIssuer(published.issuer), signOnUrl };
    } catch (error) {
      const field = pasted ? "metadata" : "metadataUrl";
      if (error instanceof MetadataError) throw invalid(field, error.message);
      if (isNoviError(error)) throw invalid(field, `In this metadata: ${error.message}`);
      throw error;
    }
  }

  return {
    shape: "redirect",
    type: SAML_TYPE,
    displayName: "SAML",
    form: FORM,
    // A name ID is unique at its issuer; another attribute names people by other words.
    identifies: ["issuer", "subjectAttribute"],
    // Here alone it is decided whether a saved provider can sign people in: where they are sent is
    // allowed by the operator's settings as they are now, and its page can send them back.
    cannotUse: ({ config }, settings) => {
      try {
        const page = readAddress({ config }, "signOnUrl", "sign-on address", settings.signOnUrl);
        return cannotPostBack(config, "SAML", new URL(page));
      } catch (error) {
        if (isNoviError(error)) return error.message;
        throw error;
      }
    },
    // SAML has no word for it.
    verifiesAddresses: false,
    registration: (addresses) => [
      { label: "Assertion consumer service address", value: addresses.callback },
      { label: "Entity ID, and metadata address", value: entityIdOf(addresses) },
    ],
    metadata: (addresses) => ({
      contentType: "application/samlmetadata+xml; charset=utf-8",
      body: noviMetadata(addresses),
    }),
    answers: { by: "form", state: "RelayState" },
    startsThere: (settings) => settings.startsThere === true,
    problems: SAML_PROBLEMS,

    async normalize(services, value) {
      const read = await readSettings(services, value);
      const names = namesIn(value);
      const settings: FormValue = {
        source: "entered",
        signOnUrl: read.signOnUrl,
        issuer: read.issuer,
        certificates: read.certificates.map((certificate) => certificate.pem).join("\n"),
        ...(names.email === null ? {} : { emailAttribute: names.email }),
        ...(names.name === null ? {} : { nameAttribute: names.name }),
        ...(names.subject === null ? {} : { subjectAttribute: names.subject }),
        startsThere: value.startsThere === true,
      };
      // Kept all the same: a provider may publish it and still except an application.
      return read.wantsSignedRequests ? { settings, doubt: WANTS_SIGNED_REQUESTS } : { settings };
    },

    // Reading the settings read all there is to ask: a provider says no more until someone signs in.
    check: async () => ({ ok: true }),

    async begin(services, provider, attempt) {
      const { signOnUrl } = readKept(services, provider.settings);
      return {
        redirectUrl: signOnAddress({
          signOnUrl,
          addresses: provider.addresses,
          requestId: requestIdOf(attempt),
          relayState: attempt.state,
          at: services.clock.now(),
        }),
      };
    },

    async complete(services, provider, answer, attempt) {
      const { issuer, certificates } = readKept(services, provider.settings);
      const encoded = answer.form.get("SAMLResponse");
      if (encoded === undefined) throw untrusted("malformed");
      const { readResponse } = await import("./response.ts");
      const assertion = readResponse(encoded, {
        issuer,
        certificates,
        audience: entityIdOf(provider.addresses),
        callback: provider.addresses.callback,
        requestId: attempt ? requestIdOf(attempt) : null,
        at: answer.at,
      });
      return identityOf(assertion, namesIn(provider.settings));
    },
  };
}

/** A request's ID, kept as the attempt's nonce: XML wants an ID to begin with a letter or `_`. */
const requestIdOf = (attempt: { nonce: string }): string => `_${attempt.nonce}`;

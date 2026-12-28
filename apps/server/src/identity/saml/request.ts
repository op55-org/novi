import { deflateRawSync } from "node:zlib";
import type { ProviderAddresses } from "../providers.ts";
import { escapeXml, SAML, SAML_METADATA, SAMLP } from "./names.ts";

/**
 * What Novi says: the request that sends someone to the provider, and
 * Novi's own metadata. Requests are not signed. All a request asks is that
 * the provider answer at an address it already has registered, and an
 * answer is believed for its own signature and for the browser that asked;
 * so Novi keeps no signing key.
 */

export const HTTP_POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
export const HTTP_REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";

/** Novi's entity ID at a provider: the address its metadata is at, as is the custom. */
export const entityIdOf = (addresses: ProviderAddresses): string => addresses.metadata;

/**
 * Where to send the browser to sign in: the provider's sign-on address with
 * an authentication request (the HTTP redirect binding), named `requestId`,
 * which the answer must repeat.
 */
export function signOnAddress(input: {
  signOnUrl: string;
  addresses: ProviderAddresses;
  requestId: string;
  relayState: string;
  at: Date;
}): string {
  const attributes = {
    ID: input.requestId,
    Version: "2.0",
    IssueInstant: input.at.toISOString().replace(/\.\d+Z$/, "Z"),
    Destination: input.signOnUrl,
    AssertionConsumerServiceURL: input.addresses.callback,
    ProtocolBinding: HTTP_POST,
  };
  const written = Object.entries(attributes)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join("");
  const request = `<samlp:AuthnRequest xmlns:samlp="${SAMLP}" xmlns:saml="${SAML}"${written}><saml:Issuer>${escapeXml(entityIdOf(input.addresses))}</saml:Issuer><samlp:NameIDPolicy AllowCreate="true"/></samlp:AuthnRequest>`;
  const url = new URL(input.signOnUrl);
  url.searchParams.set("SAMLRequest", deflateRawSync(request).toString("base64"));
  url.searchParams.set("RelayState", input.relayState);
  return url.href;
}

/** Novi's metadata: who it is, and where a provider's page posts the answer. */
export function noviMetadata(addresses: ProviderAddresses): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="${SAML_METADATA}" entityID="${escapeXml(entityIdOf(addresses))}">
  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${SAMLP}">
    <md:AssertionConsumerService Binding="${HTTP_POST}" Location="${escapeXml(addresses.callback)}" index="0" isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>
`;
}

import { type Certificate, CertificateError, certificatesOf } from "./certificates.ts";
import type { XmlElement } from "./library.ts";
import { HTTP_REDIRECT } from "./request.ts";
import {
  attributeOf,
  childrenOf,
  DSIG,
  everyElement,
  isNamed,
  parseXml,
  SAML_METADATA,
  SAMLP,
  textOf,
  XmlError,
} from "./xml.ts";

/**
 * Reading an identity provider's metadata, pasted or fetched: its entity
 * ID, where it signs people in, and the certificates it signs with. What
 * is read is shown to the administrator and saved; the document is not
 * kept, and is not read again until they ask. It is believed for where the
 * administrator got it: a signature on it is not looked at.
 */

/** What a provider is set up with, however it was entered. */
export interface Published {
  issuer: string;
  signOnUrl: string;
  certificates: Certificate[];
}

/** What metadata says, which is a little more than what is kept. */
export interface Metadata extends Published {
  /** Whether the provider says it takes signed requests only. */
  wantsSignedRequests: boolean;
}

/** Why a document is not metadata Novi can use, in words for an administrator. */
export class MetadataError extends Error {}

/** The most characters of metadata read. A tenant's own is a tenth of it; a federation's list is far over. */
export const MAX_METADATA = 1024 * 1024;

/** Reads what `text` says of the one provider in it. Throws a `MetadataError`. */
export function readMetadata(text: string): Metadata {
  let root: XmlElement;
  try {
    root = parseXml(text.trim(), MAX_METADATA);
  } catch (error) {
    if (!(error instanceof XmlError)) throw error;
    throw new MetadataError(
      error.problem === "too-large"
        ? "This metadata is larger than Novi reads. Use the metadata of your provider alone, not a federation's."
        : "This is not SAML metadata. Get the identity provider's metadata, an XML document that begins with EntityDescriptor.",
    );
  }
  const providers = (
    isNamed(root, SAML_METADATA, "EntitiesDescriptor")
      ? everyElement(root, SAML_METADATA, "EntityDescriptor")
      : isNamed(root, SAML_METADATA, "EntityDescriptor")
        ? [root]
        : []
  ).flatMap((entity) =>
    childrenOf(entity, SAML_METADATA, "IDPSSODescriptor")
      .filter((role) =>
        (attributeOf(role, "protocolSupportEnumeration") ?? "").split(/\s+/).includes(SAMLP),
      )
      .map((role) => ({ entity, role })),
  );
  const [provider, ...others] = providers;
  if (!provider) {
    throw new MetadataError(
      "This metadata describes no SAML 2.0 identity provider. Get the identity provider's own metadata, not an application's.",
    );
  }
  if (others.length > 0) {
    throw new MetadataError(
      "This metadata describes several identity providers. Use the metadata of the one people sign in at.",
    );
  }
  const issuer = attributeOf(provider.entity, "entityID")?.trim();
  if (!issuer) throw new MetadataError("This metadata does not say the provider's entity ID.");
  const signOnUrl = childrenOf(provider.role, SAML_METADATA, "SingleSignOnService")
    .find((service) => attributeOf(service, "Binding") === HTTP_REDIRECT)
    ?.getAttribute("Location");
  if (!signOnUrl) {
    throw new MetadataError(
      "This provider offers no sign-on address for the HTTP redirect binding, which Novi sends people to it by.",
    );
  }
  const encoded = childrenOf(provider.role, SAML_METADATA, "KeyDescriptor")
    // A key without a use is for signing too.
    .filter((descriptor) => (attributeOf(descriptor, "use") ?? "signing") === "signing")
    // The key's own certificate comes first; those of a chain after it sign nothing here.
    .flatMap((descriptor) => everyElement(descriptor, DSIG, "X509Certificate").slice(0, 1))
    .map((element) => textOf(element) ?? "");
  if (encoded.length === 0) {
    throw new MetadataError("This metadata holds no certificate the provider signs with.");
  }
  try {
    return {
      issuer,
      signOnUrl: signOnUrl.trim(),
      certificates: certificatesOf(encoded),
      // An XML boolean.
      wantsSignedRequests: ["true", "1"].includes(
        attributeOf(provider.role, "WantAuthnRequestsSigned")?.trim() ?? "",
      ),
    };
  } catch (error) {
    if (error instanceof CertificateError) {
      throw new MetadataError(`In this metadata: ${error.message}`);
    }
    throw error;
  }
}

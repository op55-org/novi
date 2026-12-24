import { createRequire } from "node:module";

/**
 * The two packages that read and verify XML, typed here by what this
 * folder uses of them. Their own types bring the browser's (`lib="dom"`)
 * into every file of the server, where `fetch`, `Response`, and the rest
 * are Node's.
 */

const load = createRequire(import.meta.url);

/** A node as the parser makes it. */
export interface XmlNode {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly firstChild: XmlNode | null;
  readonly nextSibling: XmlNode | null;
}

export interface XmlAttribute {
  readonly name: string;
  readonly localName: string | null;
  readonly value: string;
}

export interface XmlElement extends XmlNode {
  readonly localName: string;
  readonly namespaceURI: string | null;
  readonly attributes: ArrayLike<XmlAttribute>;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
}

type OnError = (message: string) => never;

export const { DOMParser } = load("@xmldom/xmldom") as {
  DOMParser: new (options: {
    errorHandler: { warning: OnError; error: OnError; fatalError: OnError };
  }) => {
    parseFromString(text: string, type: "text/xml"): { documentElement: XmlElement | null };
  };
};

interface SignatureAlgorithm {
  verifySignature(text: string, key: string, value: string): boolean;
}

export interface Verifier {
  CanonicalizationAlgorithms: Record<string, new () => unknown>;
  HashAlgorithms: Record<string, new () => unknown>;
  SignatureAlgorithms: Record<string, new () => SignatureAlgorithm>;
  /** The canonical text of a node by itself, by `transforms`. */
  getCanonXml(transforms: string[], node: XmlNode): string;
  loadSignature(signature: XmlNode): void;
  /** False when a digest is another; throws when the signature's value does not verify. */
  checkSignature(xml: string): boolean;
  /** The canonical text of each reference, once the signature is verified. */
  getSignedReferences(): string[];
}

export const { SignedXml } = load("xml-crypto") as {
  SignedXml: new (options: { publicCert?: string; getCertFromKeyInfo: () => null }) => Verifier;
};

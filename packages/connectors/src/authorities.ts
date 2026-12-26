import { getCACertificates } from "node:tls";

/**
 * What a connection trusts where an administrator gave a certificate
 * authority to trust beside the usual ones (PEM), as `ca` takes it: `ca`
 * replaces everything Node trusts by default, so that goes first. That is
 * its bundled authorities, the system's where Node runs with
 * `--use-system-ca`, and those of the file `NODE_EXTRA_CA_CERTS` names
 * ("tls.getCACertificates([type])" in Node's documentation).
 */
export const trustedBeside = (authority: string): string[] => [
  ...getCACertificates("default"),
  authority,
];

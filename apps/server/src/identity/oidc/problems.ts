/**
 * What a trial can find wrong with an OpenID Connect provider's answer, in
 * words for the administrator who ran it.
 */
export const OIDC_PROBLEMS = {
  signature: "The ID token's signature does not verify against the issuer's keys.",
  "unknown-key": "The ID token is signed with a key the issuer does not publish.",
  unsigned:
    "The ID token is not signed, or is signed with a shared secret, which Novi does not accept.",
  issuer: "The response names another issuer than the one set here.",
  audience: "The ID token is for another client. Check the client ID.",
  nonce: "The ID token does not belong to this sign-in.",
  "token-expired": "The ID token has expired or is not valid yet. Check the server's clock.",
  client: "The provider refused the client ID or secret.",
  code: "The provider refused the sign-in's code. Check that the callback address is registered exactly as shown.",
  subject: "The provider's user information is about someone else.",
  "no-id-token": "The provider sent no ID token. Check that the scopes include openid.",
  malformed: "A response from the provider is not what the protocol says it is.",
} as const;

export type OidcProblem = keyof typeof OIDC_PROBLEMS;

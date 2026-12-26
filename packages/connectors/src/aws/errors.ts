/**
 * What AWS refused of a request's signing, in words for the person who
 * chose the key, by the error type every service answers with (Common Error
 * Types in each API reference); undefined for an error of another kind.
 */
export function signingProblem(type: string): string | undefined {
  switch (type) {
    case "UnrecognizedClientException":
    case "InvalidClientTokenId":
    case "MissingAuthenticationTokenException":
    case "MissingAuthenticationToken":
      return "AWS did not recognize the access key. Check the access key ID, and that the key is active.";
    case "InvalidSignatureException":
    case "SignatureDoesNotMatch":
    case "IncompleteSignature":
    case "IncompleteSignatureException":
      return "AWS refused the request's signature. Check the secret access key.";
    case "ExpiredTokenException":
    case "ExpiredToken":
      return "The AWS credentials have expired. Give the source a current access key, or check the server's role.";
    default:
      return undefined;
  }
}

/** What the protocol calls each refusal Novi makes (OAuth 2.1, 3.2.4; RFC 7591, 3.2.2; RFC 8707, 2). */
export type RefusalCode =
  | "invalid_client"
  | "invalid_client_metadata"
  | "invalid_grant"
  | "invalid_redirect_uri"
  | "invalid_request"
  | "invalid_scope"
  | "invalid_target"
  | "unsupported_grant_type";

/** A refusal of what an app sent, as it is answered: `message` is for the app's developer. */
export class OAuthRefusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "OAuthRefusal";
    this.code = code;
  }
}

import type { SignInFailure, TrialProblem } from "@novi/core";
import { t } from "../../i18n/index.ts";

/**
 * Why a sign-in through a provider did not sign someone in, in Novi's own
 * words for the person who tried: what happened, and what to do. `name` is
 * the provider's name as the sign-in page shows it, when known. Nothing the
 * provider sent is ever part of it.
 */
export function failureWords(failure: SignInFailure, name: string | undefined): string {
  const provider = name ?? t("your organization's provider");
  // The same at the start of a sentence, where the words without a name need a capital.
  const Provider = name ?? t("Your organization's provider");
  switch (failure) {
    case "cancelled":
      return t("Signing in with {provider} was cancelled.", { provider });
    case "refused":
      return t(
        "{Provider} did not sign you in. Try again, and if it happens again, tell an administrator.",
        { Provider },
      );
    case "change-password":
      return t(
        "{Provider} wants your password changed before you sign in with it. Change it there, then sign in here with the new one.",
        { Provider },
      );
    case "expired":
      return t("That sign-in took too long. Start again.");
    case "used":
      return t("That sign-in was already used. Start again.");
    case "other-browser":
      return t("That sign-in was started in another browser or window. Start again here.");
    case "changed":
      return t("The settings for {provider} changed while you were signing in. Start again.", {
        provider,
      });
    case "unavailable":
      return t("That way of signing in is not available any more. Ask an administrator.");
    case "unreachable":
      return t(
        "Novi could not reach {provider}. Try again in a moment, and if it goes on, tell an administrator.",
        { provider },
      );
    case "invalid-response":
      return t(
        "{Provider} answered in a way Novi cannot trust, so you are not signed in. Tell an administrator.",
        { Provider },
      );
    case "deactivated":
      return t("Your account is deactivated. Ask an administrator to reactivate it.");
    // Also what the sign-in page is told for every refusal by the provider's rules, whether or
    // not an account has the address: the words must not say which.
    case "not-admitted":
      return t(
        "{Provider} signed you in, but that does not give you an account here. Ask an administrator to add you, or to connect your account to {provider}.",
        { Provider, provider },
      );
    case "account-exists":
      return t(
        "An account here already has your email address, and is not connected to {provider}. Ask an administrator to let existing accounts sign in through it.",
        { provider },
      );
    case "unverified-email":
      return t(
        "{Provider} did not say your email address is verified, so Novi cannot use it. Ask an administrator.",
        { Provider },
      );
    case "domain-not-named":
      return t(
        "Accounts with your email address's domain do not sign in through {provider} here. Ask an administrator.",
        { provider },
      );
    case "already-connected":
      return t(
        "The account with your email address is connected to someone else at {provider}. Ask an administrator.",
        { provider },
      );
    case "no-email":
      return t(
        "{Provider} did not give your email address, which a new account needs. Ask an administrator.",
        { Provider },
      );
    case "rate-limited":
      return t("Too many attempts to sign in from here. Wait a few minutes, then try again.");
    case "interrupted":
      return t("Novi could not finish signing you in. Start again.");
  }
}

/** What a trial found wrong, for the administrator who ran it. */
export function problemWords(problem: TrialProblem): string {
  switch (problem) {
    case "signature":
      return t("The ID token's signature does not verify against the issuer's keys.");
    case "unknown-key":
      return t("The ID token is signed with a key the issuer does not publish.");
    case "unsigned":
      return t(
        "The ID token is not signed, or is signed with a shared secret, which Novi does not accept.",
      );
    case "issuer":
      return t("The response names another issuer than the one set here.");
    case "audience":
      return t("The ID token is for another client. Check the client ID.");
    case "nonce":
      return t("The ID token does not belong to this sign-in.");
    case "token-expired":
      return t("The ID token has expired or is not valid yet. Check the server's clock.");
    case "client":
      return t("The provider refused the client ID or secret.");
    case "code":
      return t(
        "The provider refused the sign-in's code. Check that the callback address is registered exactly as shown.",
      );
    case "subject":
      return t("The provider's user information is about someone else.");
    case "no-id-token":
      return t("The provider sent no ID token. Check that the scopes include openid.");
    case "malformed":
      return t("A response from the provider is not what the protocol says it is.");
  }
}

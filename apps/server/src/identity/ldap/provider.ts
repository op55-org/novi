import type { HostLookup } from "@novi/connectors";
import { type CredentialsProvider, SignInError } from "../providers.ts";
import type { ConnectionLimits } from "./connection.ts";
import { assertAccountPassword, FORM, readSettings, writeSettings } from "./settings.ts";

/**
 * A directory (LDAP), through `ldapts`: people sign in on Novi's own page
 * with the name and password they have there.
 *
 * Novi finds the one entry a name belongs to with an account of its own
 * and then binds as that entry with the password typed: the directory says
 * whether it is right, and Novi never reads or keeps one. Each sign-in is
 * one connection, closed when it ends (`connection.ts`); what is asked on
 * it is in `directory.ts`, and an exchange whole in `exchange.ts`, which
 * loads with the first one: a server without a directory never loads
 * `ldapts`.
 *
 * What it tells the rules of who gets in: the entry's id as the subject;
 * its name and address; and as claims, `dn`, `groups` (each group's
 * distinguished name), the attributes people sign in with, and any
 * attribute a rule or a mapping names. A directory does not say whether an
 * address is verified, so it does not count as one unless the
 * administrator vouches for it.
 */

/** This kind's `type`. */
export const LDAP_TYPE = "ldap";

export interface LdapOptions {
  /** The longest one sign-in's exchange with the directory may take, in milliseconds. */
  timeoutMs?: number;
  /** The most bytes the directory may send in it. */
  maxBytes?: number;
  /** Refused sign-ins are answered after a whole number of these, in milliseconds. */
  refusalTakesMs?: number;
  /** Name resolution, for tests; the system's when absent. */
  lookup?: HostLookup;
}

/** A directory, with its limits. */
export function createLdapProvider(options: LdapOptions = {}): CredentialsProvider {
  const limits: ConnectionLimits = {
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 4 * 1024 * 1024,
    lookup: options.lookup,
  };

  return {
    shape: "credentials",
    type: LDAP_TYPE,
    displayName: "LDAP",
    nameLabel: "User name",
    refusalTakesMs: options.refusalTakesMs ?? 1000,
    form: FORM,
    // The ids offered are unique everywhere, so a directory that moves to another address, or
    // another copy of it, gives the same people the same ones.
    identifies: ["idAttribute"],
    // Where Novi's own password goes, and how safely it gets there.
    resetOn: ["host", "port", "security", "caCertificate"],
    // A directory says what an address is, not whether it is verified.
    verifiesAddresses: false,

    async normalize(_services, value, secrets) {
      const settings = await readSettings(value);
      if (settings.bindDn === null) delete secrets.bindPassword;
      else assertAccountPassword(secrets.bindPassword);
      return { settings: writeSettings(settings) };
    },

    async check(services, value, secrets) {
      try {
        const settings = await readSettings(value);
        const { check } = await import("./exchange.ts");
        const problem = await check(
          services.config.allowedHosts,
          settings,
          secrets.bindPassword,
          limits,
        );
        return problem === null ? { ok: true } : { ok: false, problem };
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        return {
          ok: false,
          problem: error.said ?? "The directory cannot be used as it is set up.",
        };
      }
    },

    async authenticate(services, provider, typed, guess) {
      const settings = await readSettings(provider.settings);
      const { signIn } = await import("./exchange.ts");
      return signIn(services.config.allowedHosts, settings, provider, limits, typed, guess);
    },
  };
}

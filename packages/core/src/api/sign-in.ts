import { z } from "zod";
import { formSpecSchema, formValueSchema, secretStateSchema } from "../form.ts";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { hasControlCharacters } from "../sort-key.ts";
import { jsonSchema } from "../types.ts";
import {
  attributeNameSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  normalizeEmail,
  okSchema,
  userAttributesSchema,
} from "./common.ts";

/**
 * Signing in through a provider (single sign-on), and how administrators
 * set such providers up. A provider's kind (its protocol) declares its own
 * settings form and which of three shapes it has (`PROVIDER_SHAPES`);
 * everything else here is the same for every kind.
 *
 * - **redirect**: a sign-in begins with `authRoutes.startProvider`, which
 *   answers with where to send the browser. The provider sends the browser
 *   back to `/auth/<slug>/callback` (by a redirect, or by a form it posts,
 *   as its kind says), which the server answers with a redirect: to the
 *   path the person was going to, signed in, or to
 *   `/auth/sign-in?failed=<kind>&provider=<id>`, where `kind` is one of
 *   `SIGN_IN_FAILURES`.
 * - **credentials**: the sign-in page asks for a name and a password and
 *   sends them to `authRoutes.signInThrough`.
 * - **per-request**: each request says by itself who it is from.
 *   `authRoutes.status` says that this one does, and the page goes on with
 *   `authRoutes.continueThrough`, which begins the session.
 *
 * What a provider sent is never repeated to anyone.
 */

/** How a kind of provider signs people in. */
export const PROVIDER_SHAPES = ["redirect", "credentials", "per-request"] as const;
export const providerShapeSchema = z.enum(PROVIDER_SHAPES);
export type ProviderShape = z.infer<typeof providerShapeSchema>;

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/**
 * Why a sign-in through a provider did not sign someone in, as the sign-in
 * page and a trial say it, in Novi's own words for each:
 *
 * | Kind | Means |
 * | --- | --- |
 * | `cancelled` | The person declined at the provider. |
 * | `refused` | The provider answered with an error, or did not take the name and password. |
 * | `change-password` | The provider wants the person's password changed before it is used. |
 * | `expired` | No such attempt, or it ran out of time. |
 * | `used` | The attempt was already completed once. |
 * | `other-browser` | It was started in another browser or window. |
 * | `started-elsewhere` | It was started at the provider, and people start here. |
 * | `changed` | The provider's settings changed while it was under way. |
 * | `unavailable` | The provider is turned off or no longer exists. |
 * | `unreachable` | Novi could not reach the provider. |
 * | `invalid-response` | What came back did not pass Novi's checks. |
 * | `deactivated` | The account is deactivated. |
 * | `not-admitted` | The provider's rules do not give this person an account. |
 * | `account-exists` | An account has the address, and is not joined to this provider. |
 * | `unverified-email` | The provider did not say the address is verified. |
 * | `domain-not-named` | The address's domain is not one the provider names. |
 * | `already-connected` | The account with the address is joined to someone else at this provider. |
 * | `no-email` | The provider gave no email address, which a new account needs. |
 * | `rate-limited` | Too many attempts from this address. |
 * | `interrupted` | Novi could not finish it (another change met it); starting again works. |
 *
 * The sign-in page is told `not-admitted` for every refusal by the
 * provider's rules of who gets in (`account-exists`, `already-connected`,
 * `unverified-email`, `domain-not-named`, and `deactivated` for an account
 * found by its address), so the words never say whether an account has the
 * address; a trial shows each as it is.
 */
export const SIGN_IN_FAILURES = [
  "cancelled",
  "refused",
  "change-password",
  "expired",
  "used",
  "other-browser",
  "started-elsewhere",
  "changed",
  "unavailable",
  "unreachable",
  "invalid-response",
  "deactivated",
  "not-admitted",
  "account-exists",
  "unverified-email",
  "domain-not-named",
  "already-connected",
  "no-email",
  "rate-limited",
  "interrupted",
] as const;
export const signInFailureSchema = z.enum(SIGN_IN_FAILURES);
export type SignInFailure = z.infer<typeof signInFailureSchema>;

/**
 * What a trial found wrong with a response that did not pass the checks
 * (`invalid-response`), or with reaching the provider, or doubtful in one
 * that did, for the administrator who ran it. Each kind of provider names its own problems
 * and says each in Novi's words, never the provider's text.
 */
export const trialProblemSchema = z.strictObject({
  /** The kind's name for it, as the server's log has it. */
  name: z.string(),
  /** What it is and what to do, as a sentence. */
  words: z.string(),
});
export type TrialProblem = z.infer<typeof trialProblemSchema>;

// ---------------------------------------------------------------------------
// Where to return
// ---------------------------------------------------------------------------

/**
 * The longest path to return to after signing in that is kept: room for
 * the longest request of an app to connect (`MAX_CONNECT_QUERY`), which
 * its page carries through the sign-in.
 */
export const MAX_RETURN_PATH = 4_096;

/** The stand-in origin a return path is resolved against, as a browser on this site would. */
const HERE = "https://novi.invalid";

/**
 * In a path, what a browser, a router, or a proxy may read as a slash, or
 * drop on decoding: a backslash, an encoded slash or backslash, an encoded
 * control character.
 */
const LEAVING = /\\|%(?:2f|5c|[01][0-9a-f]|7f)/i;

/** The path of a path with a query or fragment. */
const pathOf = (text: string) => text.split(/[?#]/, 1)[0] ?? "";

/** `%XX` of a character that needs no encoding (RFC 3986's unreserved), decoded as URL normalization does. */
const decodeUnreserved = (text: string) =>
  text.replace(/%([0-9a-f]{2})/gi, (encoded, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return /[A-Za-z0-9._~-]/.test(char) ? char : encoded;
  });

/**
 * The path to return to after signing in, if `next` is one: a path of this
 * site and nothing else, never a sign-in or setup page (which would send
 * the person round again). Anything else is undefined, so a crafted link
 * cannot send someone to another site.
 *
 * The path is resolved as a browser resolves it (`.` and `..` segments,
 * encoded unreserved characters such as `%2e`), and refused when what
 * results could be read as another host anywhere: it starts with `//`, or
 * holds a backslash, an encoded slash or backslash, or an encoded control
 * character, which a later decoding could turn into one. What it answers
 * is its own answer again, so checking twice changes nothing.
 */
export function safeReturnPath(next: unknown): string | undefined {
  if (typeof next !== "string" || next.length === 0 || next.length > MAX_RETURN_PATH) {
    return undefined;
  }
  // Blanks and control characters are dropped by the URL parser: `/\t/host` is `//host`.
  if (hasControlCharacters(next) || /\s/.test(next)) return undefined;
  const text = decodeUnreserved(next);
  if (!text.startsWith("/") || text.startsWith("//") || text.includes("\\")) return undefined;
  if (LEAVING.test(pathOf(text))) return undefined;
  let url: URL;
  try {
    url = new URL(text, HERE);
  } catch {
    return undefined;
  }
  if (url.origin !== HERE || url.username !== "" || url.password !== "") return undefined;
  // `/.//host` resolves to the path `//host`, which as a location is another host.
  if (url.pathname.startsWith("//") || LEAVING.test(url.pathname)) return undefined;
  if (url.pathname.startsWith("/auth/") || url.pathname === "/auth") return undefined;
  if (url.pathname === "/setup" || url.pathname.startsWith("/setup/")) return undefined;
  const path = `${url.pathname}${url.search}${url.hash}`;
  // Read again as a location, it must be exactly itself on this site.
  if (new URL(path, `${HERE}/a/b`).href !== url.href || path.length > MAX_RETURN_PATH) {
    return undefined;
  }
  return path;
}

// ---------------------------------------------------------------------------
// A provider's rules
// ---------------------------------------------------------------------------

/** The name of a claim, as the provider writes it (`email`, `groups`, `https://example.com/roles`). */
export const claimNameSchema = z
  .string()
  .trim()
  .min(1, "Name a claim.")
  .max(256)
  .refine((name) => !hasControlCharacters(name), "A claim's name holds no control characters.");

/** A domain of email addresses, compared without regard to ASCII case: `example.com`. */
export const emailDomainSchema = z
  .string()
  .trim()
  .transform(normalizeEmail)
  .pipe(
    z
      .string()
      .max(253)
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/,
        "Enter a domain such as example.com.",
      ),
  );

/**
 * Who gets in through a provider without an identity there yet.
 *
 * - `newPeople`: who gets a new account: anyone the provider signs in;
 *   only addresses in `domains`, and only when the provider says the
 *   address is verified; or no one.
 * - `requiredClaim`: a claim that must hold a value (equal it, or list it)
 *   for anyone to sign in through the provider, at every sign-in.
 * - `existingAccounts`: whether someone whose verified address belongs to
 *   an account joins that account, when its domain is in `domains` and the
 *   account has no identity at the provider yet. It cannot be on without
 *   domains.
 * - `vouches`: whether the provider's addresses at `domains` count as
 *   verified when it does not say whether they are (as Entra ID never
 *   does); one it says is not verified is not. Whoever can set an address
 *   at the provider can then sign in as it. It cannot be on without
 *   domains.
 *
 * An address that does not count as verified is proof of nothing: it is
 * never matched to an account, and a new account keeps it as unverified.
 */
export const admissionSchema = z
  .strictObject({
    newPeople: z.enum(["anyone", "domains", "none"]),
    domains: z
      .array(emailDomainSchema)
      .max(100)
      .refine((all) => new Set(all).size === all.length, "Name each domain once."),
    requiredClaim: z
      .strictObject({ claim: claimNameSchema, value: z.string().min(1).max(1000) })
      .nullable(),
    existingAccounts: z.boolean(),
    vouches: z.boolean().default(false),
  })
  .refine((rules) => rules.newPeople !== "domains" || rules.domains.length > 0, {
    message: "Name at least one domain, or let anyone the provider signs in get an account.",
    path: ["domains"],
  })
  .refine((rules) => !rules.existingAccounts || rules.domains.length > 0, {
    message: "Name the domains whose addresses may join their accounts.",
    path: ["domains"],
  })
  .refine((rules) => !rules.vouches || rules.domains.length > 0, {
    message: "Name the domains whose addresses the provider vouches for.",
    path: ["domains"],
  });
export type Admission = z.infer<typeof admissionSchema>;
/** Admission rules as a request may give them: `vouches` may be left out (false). */
export type AdmissionInput = z.input<typeof admissionSchema>;

/** What a new provider starts with: no new people, nobody joined by address. */
export const DEFAULT_ADMISSION: Admission = {
  newPeople: "none",
  domains: [],
  requiredClaim: null,
  existingAccounts: false,
  vouches: false,
};

/** How long a sign-in through a new provider lasts, in hours, before the person is sent to it again. */
export const DEFAULT_SESSION_HOURS = 168;

/** How long a sign-in through a provider may be set to last, in hours: from one hour to a year. */
export const sessionHoursSchema = z.number().int().min(1).max(8760);

/** A claim's value that puts people in a group: the claim equals it, or lists it. */
export const groupMappingSchema = z.strictObject({
  claim: claimNameSchema,
  value: z.string().min(1).max(1000),
  groupId: idSchema,
});
export type GroupMapping = z.infer<typeof groupMappingSchema>;

/** A claim whose value becomes one of a person's attributes. */
export const attributeMappingSchema = z.strictObject({
  claim: claimNameSchema,
  attribute: attributeNameSchema,
});
export type AttributeMapping = z.infer<typeof attributeMappingSchema>;

const groupMappingsSchema = z
  .array(groupMappingSchema)
  .max(500)
  .refine(
    (all) =>
      new Set(all.map((m) => JSON.stringify([m.claim, m.value, m.groupId]))).size === all.length,
    "Map each value to a group once.",
  );

const attributeMappingsSchema = z
  .array(attributeMappingSchema)
  .max(100)
  .refine(
    (all) => new Set(all.map((m) => m.attribute)).size === all.length,
    "Give each attribute one claim.",
  );

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/**
 * What an administrator copies into the provider to register Novi there,
 * in the order it is shown: for OpenID Connect, its callback address.
 */
export const registrationSchema = z.array(
  z.strictObject({ label: z.string().min(1).max(120), value: z.string() }),
);
export type Registration = z.infer<typeof registrationSchema>;

/** A kind of provider this server can use, and the form its settings are entered in. */
export const signInProviderKindSchema = z.strictObject({
  type: z.string(),
  displayName: z.string(),
  shape: providerShapeSchema,
  /** What a kind that takes a name and a password calls the name; absent for the others. */
  prompt: z.strictObject({ name: z.string() }).optional(),
  form: formSpecSchema,
  /** The address a new provider of this kind is given: its callback is `/auth/<slug>/callback`. */
  slug: z.string(),
  /** What to register at a new provider of this kind; empty for one that is told nothing of Novi. */
  registration: registrationSchema,
});
export type SignInProviderKind = z.infer<typeof signInProviderKindSchema>;

/** A provider in the list of providers. */
export const signInProviderSummarySchema = z.strictObject({
  id: idSchema,
  type: z.string(),
  typeName: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  /** How many people sign in through it. */
  people: z.number().int().min(0),
});
export type SignInProviderSummary = z.infer<typeof signInProviderSummarySchema>;

/** A provider as its page shows it. */
export const signInProviderSchema = z.strictObject({
  ...signInProviderSummarySchema.shape,
  /** False when this server has no implementation of its kind. */
  typeAvailable: z.boolean(),
  slug: z.string(),
  /** What to register at the provider; empty for a kind that is told nothing of Novi. */
  registration: registrationSchema,
  /** Its kind's form's value, without the secret ones. */
  settings: formValueSchema,
  /** Whether each secret setting of its kind's form has a value, and can be read. */
  secrets: z.record(z.string(), secretStateSchema),
  admission: admissionSchema,
  /** Each mapping with its group's name; null when the group no longer exists. */
  groupMappings: z.array(groupMappingSchema.extend({ groupName: z.string().nullable() })),
  attributeMappings: z.array(attributeMappingSchema),
  /**
   * How long a sign-in through it lasts, in hours, before the person is
   * sent to it again (and it says again who they are and what they are
   * given). Never longer than every session's own lifetime.
   */
  sessionHours: sessionHoursSchema,
  /**
   * Raised by each saved change (not by enabling it). A change names the
   * revision it was based on, and one based on an older one is refused.
   */
  revision: z.number().int().min(1),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export type SignInProvider = z.infer<typeof signInProviderSchema>;

/**
 * Why a change was refused when people can sign in through the provider
 * now and no one could with the settings given: `details.reason` of the
 * `conflict` refusal. Its message says why; sent again with
 * `evenIfUnusable`, the change is saved.
 */
export const SETTINGS_UNUSABLE = "unusable";

/** What a check of a provider's settings found, in words for the administrator. */
export const providerCheckSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), problem: z.string() }),
]);
export type ProviderCheck = z.infer<typeof providerCheckSchema>;

/** Someone a sign-in would act on, as a trial and the requirement's check name them. */
export const accountRefSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  email: z.string(),
});
export type AccountRef = z.infer<typeof accountRefSchema>;

/** What Novi would do with what a provider said, as a trial shows it. */
export const trialDecisionSchema = z.discriminatedUnion("admitted", [
  z.strictObject({
    admitted: z.literal(true),
    /** Their account: the one they have, one their address joins, or a new one. */
    account: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("existing"), user: accountRefSchema }),
      z.strictObject({ kind: z.literal("joined"), user: accountRefSchema }),
      z.strictObject({
        kind: z.literal("created"),
        name: z.string(),
        email: z.string(),
        /** False when the address does not count as verified: the account keeps it as unverified. */
        emailVerified: z.boolean(),
      }),
    ]),
    /** The groups the provider would put them in. */
    groups: z.array(z.strictObject({ id: idSchema, name: z.string() })),
    /** The attributes it would give them; mapped attributes not listed would be removed. */
    attributes: userAttributesSchema,
    /** Mapped attributes the claims held no usable value for. */
    removedAttributes: z.array(z.string()),
    /** Whether Administrators would be kept although the claims no longer give it, as the last administrator. */
    keptAdministrator: z.boolean(),
  }),
  z.strictObject({
    admitted: z.literal(false),
    failure: signInFailureSchema,
    /** The account the refusal is about, when there is one. */
    user: accountRefSchema.nullable(),
  }),
]);
export type TrialDecision = z.infer<typeof trialDecisionSchema>;

/**
 * What a trial showed. It is answered once, to the administrator who ran
 * it, and stored nowhere.
 */
export const trialAnswerSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("failed"),
    failure: signInFailureSchema,
    problem: trialProblemSchema.nullable(),
    /** What was wrong in the kind's own words, where no shared problem says it. */
    said: z.string().optional(),
  }),
  z.strictObject({
    status: z.literal("signed-in"),
    /** Who the provider says they are. */
    identity: z.strictObject({
      subject: z.string(),
      email: z.string().nullable(),
      /** What the provider says of the address: verified, not, or nothing (null). */
      emailVerified: z.boolean().nullable(),
      name: z.string().nullable(),
    }),
    /** Every claim the provider gave, by name. */
    claims: z.array(z.strictObject({ name: z.string(), value: jsonSchema })),
    /** What to mend at the provider although the answer is good, in its kind's words. */
    warnings: z.array(trialProblemSchema),
    decision: trialDecisionSchema,
  }),
]);
export type TrialAnswer = z.infer<typeof trialAnswerSchema>;

/** The longest name and password a kind that takes them is given. */
export const MAX_TYPED_NAME = 256;
export const MAX_TYPED_PASSWORD = 1024;

/**
 * Characters that show nothing, as the inside of a regular expression's
 * brackets: the preparation of names and passwords drops them (RFC 4518,
 * 2.2; RFC 4013, 2.1). Control and format characters, those Unicode says to
 * ignore, the Mongolian soft hyphen, and the object replacement character.
 */
export const UNSEEN_CHARACTERS = String.raw`\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u1806\uFFFC`;
const SHOWS = new RegExp(`[^\\s${UNSEEN_CHARACTERS}]`, "u");

/**
 * Whether a password can be sent on to a provider that checks it, a
 * person's or that of an account Novi has there: it holds a character that
 * shows, and nothing a provider would stop at. RFC 4513 calls a bind with
 * an empty password unauthenticated, and directories answer it as success;
 * one that prepares a password drops the characters that show nothing,
 * which can leave none; and one written in C may end it at a NUL. One of
 * blanks alone is not empty by either document, but is no one's password,
 * and refusing it costs nobody anything. A lone half of a surrogate pair
 * has no octets of its own to send.
 */
export function canSendPassword(password: string): boolean {
  return !/[\p{Surrogate}\0]/u.test(password) && SHOWS.test(password);
}

/** Where to send the browser to sign in at a provider. */
export const redirectSchema = z.strictObject({ redirectUrl: z.string() });

const providerBodyShape = {
  name: entityNameSchema,
  /**
   * Its kind's form's value. A secret left out keeps its stored value;
   * null clears it. The settings that say whose subjects its people's
   * identities are (for OpenID Connect, the issuer and the client ID) do
   * not change while anyone has one.
   */
  settings: formValueSchema,
  admission: admissionSchema,
  groupMappings: groupMappingsSchema,
  attributeMappings: attributeMappingsSchema,
  sessionHours: sessionHoursSchema,
};

/** Why a provider cannot be turned off or deleted now. */
export const providerRefusalSchema = z.enum(["required", "last-administrator"]);
export type ProviderRefusal = z.infer<typeof providerRefusalSchema>;

/**
 * What turning a provider off, or deleting it, would do, for the
 * administrator to confirm. Counted when asked; the change acts on what
 * there is when it is made.
 */
export const providerImpactSchema = z.strictObject({
  /** People with a session begun through it, which either ends. */
  signedOut: z.number().int().min(0),
  /** Whether the session asking is one of them: confirming signs the administrator out too. */
  endsYourSession: z.boolean(),
  /**
   * People with an identity there and no other way in: no password they
   * may use, no other provider they can sign in through. None while it is
   * no way in itself.
   */
  loseWayIn: z.number().int().min(0),
  /** Memberships it gave, which deleting it removes, and the groups they are in. */
  memberships: z.number().int().min(0),
  groups: z.array(z.strictObject({ id: idSchema, name: z.string() })),
  /** Attributes it gave, which deleting it removes. */
  attributes: z.number().int().min(0),
  /**
   * Why turning it off, or deleting it, is refused now, when it is:
   * `required`, it is the last provider people can sign in through while
   * single sign-on is required; `last-administrator`, no administrator who
   * can sign in would be left. Null when it is not.
   */
  refused: z.strictObject({
    turnOff: providerRefusalSchema.nullable(),
    delete: providerRefusalSchema.nullable(),
  }),
});
export type ProviderImpact = z.infer<typeof providerImpactSchema>;

/** The provider's revision on the administrator's page, whose settings they mean to try. */
const triedRevision = z.number().int().min(1);

export const signInProviderRoutes = {
  kinds: defineRoute({
    method: "GET",
    path: "/api/v1/sign-in-provider-kinds",
    access: "admin",
    response: z.strictObject({ kinds: z.array(signInProviderKindSchema) }),
    summary: "The kinds of sign-in provider this server can use, with their settings forms.",
  }),
  list: defineRoute({
    method: "GET",
    path: "/api/v1/sign-in-providers",
    access: "admin",
    response: z.strictObject({ providers: z.array(signInProviderSummarySchema) }),
    summary: "Every sign-in provider, by name.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/sign-in-providers/:id",
    access: "admin",
    params: idParamsSchema,
    response: signInProviderSchema,
    summary: "One sign-in provider with its settings, but never its secrets.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/sign-in-providers",
    access: "admin",
    body: z.strictObject({
      type: z.string().min(1).max(64),
      /** The address its kind offered (`kinds`); refused when another provider took it since. */
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      ...providerBodyShape,
      admission: admissionSchema.optional(),
      groupMappings: groupMappingsSchema.optional(),
      attributeMappings: attributeMappingsSchema.optional(),
      sessionHours: sessionHoursSchema.optional(),
    }),
    response: signInProviderSchema,
    summary: "Adds a sign-in provider, turned off until it is enabled.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/sign-in-providers/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      /** The revision read; refused with `conflict` when someone changed it since. */
      revision: z.number().int().min(1),
      name: providerBodyShape.name.optional(),
      settings: providerBodyShape.settings.optional(),
      admission: providerBodyShape.admission.optional(),
      groupMappings: providerBodyShape.groupMappings.optional(),
      attributeMappings: providerBodyShape.attributeMappings.optional(),
      sessionHours: providerBodyShape.sessionHours.optional(),
      /** Saves settings no one could sign in with, for an administrator who was told so (`SETTINGS_UNUSABLE`). */
      evenIfUnusable: z.boolean().optional(),
    }),
    response: signInProviderSchema,
    summary:
      "Changes what it is given of a sign-in provider, leaving the rest. Refused with `conflict` when someone changed it since `revision`; when it would change whose subjects its identities are while anyone has one; when mapping nothing to Administrators, or settings no one could sign in with, would leave no administrator who can sign in; when such settings are for the only provider people can sign in through while single sign-on is required; and, unless `evenIfUnusable`, when people can sign in through it and could not with the settings given (`details.reason` is `unusable`).",
  }),
  impact: defineRoute({
    method: "GET",
    path: "/api/v1/sign-in-providers/:id/impact",
    access: "admin",
    params: idParamsSchema,
    response: providerImpactSchema,
    summary:
      "What turning a provider off or deleting it would do now: who is signed out, who loses their way in, what memberships and attributes go, and whether it is refused.",
  }),
  setEnabled: defineRoute({
    method: "PUT",
    path: "/api/v1/sign-in-providers/:id/enabled",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({ enabled: z.boolean() }),
    response: signInProviderSchema,
    summary:
      "Turns a provider on or off for signing in. Turning it off ends the sessions begun through it. Refused for the last one enabled while single sign-on is required, and when no administrator who can sign in would be left.",
  }),
  delete: defineRoute({
    method: "DELETE",
    path: "/api/v1/sign-in-providers/:id",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary:
      "Deletes a provider with its people's identities there, the sessions begun through it, and the groups and attributes it gave. Refused for the last one enabled while single sign-on is required, and when no administrator who can sign in would be left.",
  }),
  check: defineRoute({
    method: "POST",
    path: "/api/v1/sign-in-providers/check",
    access: "admin",
    body: z.strictObject({
      type: z.string().min(1).max(64),
      settings: formValueSchema,
      /** The saved provider the settings are a change of: its stored secrets stand in for those left out. */
      saved: z.strictObject({ id: idSchema, revision: z.number().int().min(1) }).optional(),
    }),
    response: providerCheckSchema,
    summary:
      "Asks a provider about itself with these settings, and says in words what is wrong. Refused with `conflict` when someone changed the saved provider since `revision`.",
  }),
  startTrial: defineRoute({
    method: "POST",
    path: "/api/v1/sign-in-providers/:id/trial",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({ revision: triedRevision }),
    response: redirectSchema,
    summary:
      "Begins a sign-in through a saved provider, enabled or not, that starts no session and changes nothing. Refused with `conflict` when someone changed the provider since `revision`.",
  }),
  tryHere: defineRoute({
    method: "POST",
    path: "/api/v1/sign-in-providers/:id/trial/here",
    access: "admin",
    params: idParamsSchema,
    /** The name and password to try, for a kind that takes them; neither for one that reads the request. */
    body: z.strictObject({
      revision: triedRevision,
      name: z.string().max(MAX_TYPED_NAME).optional(),
      password: z.string().max(MAX_TYPED_PASSWORD).optional(),
    }),
    response: trialAnswerSchema,
    summary:
      "Tries a saved provider that sends the browser nowhere, enabled or not, with the name and password typed or with what this request carries, and says what Novi would do. Starts no session and changes nothing; counted against the limits a sign-in is. Refused with `conflict`, before anything is asked of the provider, when someone changed it since `revision`.",
  }),
  completeTrial: defineRoute({
    method: "POST",
    path: "/api/v1/sign-in-providers/:id/trial/complete",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      /** What the callback handed the page in the address's fragment. */
      response: z.string().min(1).max(16_384),
    }),
    response: trialAnswerSchema,
    summary:
      "Completes a trial begun by the same administrator, and says what came back and what Novi would do with it. Works once.",
  }),
};

// ---------------------------------------------------------------------------
// Requiring single sign-on
// ---------------------------------------------------------------------------

/**
 * Whether single sign-on is required, which turns password sign-in,
 * invitation links, and reset links off for everyone (the server's
 * recovery command still makes a link that works).
 */
export const signInSettingsSchema = z.strictObject({
  required: z.boolean(),
  /** Raised by each change; a change names the revision it read. */
  revision: z.number().int().min(0),
  /**
   * Why this administrator cannot turn the requirement on now: there is
   * no provider people can sign in through (enabled, and one this server
   * can use), or this session did not begin through one. Null when they
   * can, or it is on.
   */
  cannotRequire: z.enum(["no-provider", "not-through-provider"]).nullable(),
  /**
   * Active people who could not sign in were it required, as far as Novi
   * can tell: no identity at a provider people can sign in through, and
   * no such provider that joins their address. The first of them, and how many in all.
   */
  stranded: z.strictObject({
    people: z.array(accountRefSchema),
    total: z.number().int().min(0),
  }),
});
export type SignInSettings = z.infer<typeof signInSettingsSchema>;

export const signInSettingsRoutes = {
  get: defineRoute({
    method: "GET",
    path: "/api/v1/sign-in-settings",
    access: "admin",
    response: signInSettingsSchema,
    summary: "Whether single sign-on is required, and who could not sign in were it.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/sign-in-settings",
    access: "admin",
    body: z.strictObject({ revision: z.number().int().min(0), required: z.boolean() }),
    response: signInSettingsSchema,
    summary:
      "Requires single sign-on, or stops requiring it. Turning it on needs an enabled provider and a session begun through one.",
  }),
};

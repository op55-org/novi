import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import {
  emailSchema,
  entityNameSchema,
  givenPasswordSchema,
  idParamsSchema,
  instantSchema,
  linkTokenSchema,
  newPasswordSchema,
  okSchema,
  userAttributesSchema,
} from "./common.ts";
import {
  MAX_RETURN_PATH,
  MAX_TYPED_NAME,
  MAX_TYPED_PASSWORD,
  providerShapeSchema,
  redirectSchema,
} from "./sign-in.ts";

/**
 * Health, setup, sign-in, and the signed-in person.
 *
 * Every request that changes something (sign-in and sign-out included) must
 * carry `Origin` equal to the site's own origin and the header
 * `X-Novi-Request: 1`; others are refused with `forbidden`. A session lives
 * in an `HttpOnly` cookie the server sets; clients never handle its token.
 */

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export const healthRoutes = {
  live: defineRoute({
    method: "GET",
    path: "/api/v1/health/live",
    access: "public",
    response: z.strictObject({ status: z.literal("live") }),
    summary: "Says the process is up.",
  }),
  ready: defineRoute({
    method: "GET",
    path: "/api/v1/health/ready",
    access: "public",
    response: z.strictObject({ status: z.literal("ready") }),
    summary:
      "Says the server can serve: its database answers and has the schema this release expects. Answers `unavailable` otherwise.",
  }),
};

// ---------------------------------------------------------------------------
// The signed-in person
// ---------------------------------------------------------------------------

export const groupSummarySchema = z.strictObject({ id: idSchema, name: z.string() });
export type GroupSummary = z.infer<typeof groupSummarySchema>;

/** A provider someone signs in through, as they see it. */
const ownProviderSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  /** What signing in through it again asks; null when this server has no such kind any more. */
  shape: providerShapeSchema.nullable(),
});

/** Who is signed in, and what they may do in the app's chrome. */
export const meSchema = z.strictObject({
  user: z.strictObject({
    id: idSchema,
    email: z.string(),
    name: z.string(),
    /** Their attributes, which row policies read. Only administrators change them. */
    attributes: userAttributesSchema,
    personalCollectionId: idSchema,
    lastSignInAt: instantSchema.nullable(),
  }),
  /** Their groups, Everyone included. */
  groups: z.array(groupSummarySchema),
  isAdmin: z.boolean(),
  /** Which administration screens to offer. */
  can: z.strictObject({
    uploadFiles: z.boolean().optional(),
    manageDataSources: z.boolean(),
    managePeople: z.boolean(),
    managePermissions: z.boolean(),
    manageSettings: z.boolean(),
  }),
  /** Whether Novi can send reports: only then is anything to subscribe to offered. */
  delivery: z.boolean(),
  /** When this session ends at the latest, whatever activity there is. */
  sessionExpiresAt: instantSchema,
  /** How they sign in. */
  signIn: z.strictObject({
    /** Whether they have a password of their own, and may change it here. */
    canChangePassword: z.boolean(),
    /** Whether they have a password they may sign in with now. */
    password: z.boolean(),
    /** The providers they can sign in through now. */
    providers: z.array(ownProviderSchema),
    /**
     * The provider this session began through; null for a password or a one-time link. Not
     * among `providers` when they could not sign in through it again.
     */
    sessionProvider: ownProviderSchema.nullable(),
  }),
});
export type Me = z.infer<typeof meSchema>;

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

/** A way to sign in that the sign-in page offers. */
export const signInMethodSchema = z.strictObject({
  /** `password`, or a configured provider's id. */
  id: z.string(),
  name: z.string(),
  /**
   * `credentials`: a form posted to `signIn` (Novi's own email and
   * password) or, with a `prompt`, to `signInThrough`. `redirect`: the
   * browser goes to the provider and back. `per-request`: this request says
   * who it is from, and `continueThrough` signs them in.
   */
  shape: providerShapeSchema,
  /** What a provider that takes a name and a password calls the name; absent for Novi's own. */
  prompt: z.strictObject({ name: z.string() }).optional(),
  /**
   * On a `per-request` method: the page goes on with it at once
   * (`continueThrough`), with nothing to press. Absent for someone who
   * signed out in this browser, who is offered it instead.
   */
  arriving: z.literal(true).optional(),
});
export type SignInMethod = z.infer<typeof signInMethodSchema>;

export const authStatusSchema = z.strictObject({
  /** True until the first administrator is created with the setup link. */
  setupRequired: z.boolean(),
  signedIn: z.boolean(),
  siteName: z.string(),
  /** The provider that says by itself who this request is from, if one does, comes first. */
  methods: z.array(signInMethodSchema),
  /**
   * Who is signed in, as `meRoutes.get` answers them, so a page opens on
   * one answer; absent when no session is active.
   */
  me: meSchema.optional(),
});
export type AuthStatus = z.infer<typeof authStatusSchema>;

/** What a one-time link is for, shown before someone chooses a password. */
export const linkInfoSchema = z.strictObject({
  kind: z.enum(["invitation", "password-reset"]),
  email: z.string(),
  name: z.string(),
  expiresAt: instantSchema,
  /** How many of the person's tokens for agents still let one in: what using it offers to revoke. */
  liveTokens: z.number().int().min(0),
});

export const authRoutes = {
  status: defineRoute({
    method: "GET",
    path: "/api/v1/auth/status",
    access: "public",
    response: authStatusSchema,
    summary:
      "Whether setup is needed, whether a session is active, and the ways to sign in, the provider that says by itself who the request is from among them. Signs no one in and writes nothing.",
  }),
  setup: defineRoute({
    method: "POST",
    path: "/api/v1/setup",
    access: "public",
    body: z.strictObject({
      /** The token from the setup link the server printed at its first start. */
      token: linkTokenSchema,
      email: emailSchema,
      name: entityNameSchema,
      password: newPasswordSchema,
      siteName: entityNameSchema.optional(),
    }),
    response: meSchema,
    summary:
      "Creates the first administrator and signs them in. Works once: setup closes in the same transaction.",
  }),
  signIn: defineRoute({
    method: "POST",
    path: "/api/v1/auth/sign-in",
    access: "public",
    body: z.strictObject({
      email: z.string().trim().min(1).max(254),
      password: givenPasswordSchema,
    }),
    response: meSchema,
    summary:
      "Signs in with an email and password and sets a new session cookie. Limited per account and per address.",
  }),
  startProvider: defineRoute({
    method: "POST",
    path: "/api/v1/auth/providers/:id/start",
    access: "public",
    params: idParamsSchema,
    body: z.strictObject({
      /** The path to return to once signed in; anything that is not a path of this site is ignored. */
      next: z.string().max(MAX_RETURN_PATH).optional(),
    }),
    response: redirectSchema,
    summary:
      "Begins a sign-in through an enabled provider: answers with where to send the browser, and binds the attempt to this browser with a cookie. Limited per address.",
  }),
  signInThrough: defineRoute({
    method: "POST",
    path: "/api/v1/auth/providers/:id/sign-in",
    access: "public",
    params: idParamsSchema,
    body: z.strictObject({
      name: z.string().trim().min(1).max(MAX_TYPED_NAME),
      password: z.string().min(1).max(MAX_TYPED_PASSWORD),
    }),
    response: meSchema,
    summary:
      "Signs in with a name and password an enabled provider checks, and sets a new session cookie. Limited per name, per person, and per address.",
  }),
  continueThrough: defineRoute({
    method: "POST",
    path: "/api/v1/auth/providers/:id/continue",
    access: "public",
    params: idParamsSchema,
    body: z.strictObject({
      /**
       * Whether the person pressed something to go on. A page that goes on
       * by itself says false, and someone who signed out in this browser
       * then stays signed out.
       */
      asked: z.boolean(),
    }),
    response: meSchema,
    summary:
      "Signs in whoever an enabled provider that reads each request says this one is from, and sets a new session cookie. Refused with `conflict` for someone who signed out in this browser and did not ask to go on.",
  }),
  signOut: defineRoute({
    method: "POST",
    path: "/api/v1/auth/sign-out",
    access: "public",
    response: okSchema,
    summary:
      "Ends this browser's session, if it has one. A session begun through a provider ends here only, not at the provider.",
  }),
  signOutEverywhere: defineRoute({
    method: "POST",
    path: "/api/v1/auth/sign-out-everywhere",
    access: "user",
    // Sent with no body, it revokes the person's tokens too.
    body: z.strictObject({ revokeTokens: z.boolean().default(true) }).prefault({}),
    response: okSchema,
    summary:
      "Ends every session of the signed-in person, this one included, and revokes their tokens for agents unless `revokeTokens` is false.",
  }),
  inspectLink: defineRoute({
    method: "POST",
    path: "/api/v1/auth/link",
    access: "public",
    body: z.strictObject({ token: linkTokenSchema }),
    response: linkInfoSchema,
    summary: "Says what an invitation or password reset link is for, without using it.",
  }),
  completeLink: defineRoute({
    method: "POST",
    path: "/api/v1/auth/link/complete",
    access: "public",
    body: z.strictObject({
      token: linkTokenSchema,
      password: newPasswordSchema,
      /** Whether their tokens for agents are revoked too; they are unless this is false. */
      revokeTokens: z.boolean().default(true),
    }),
    response: meSchema,
    summary:
      "Sets a password from an invitation or reset link, ends the person's other sessions, signs them in, and revokes their tokens for agents unless `revokeTokens` is false.",
  }),
};

export const meRoutes = {
  get: defineRoute({
    method: "GET",
    path: "/api/v1/me",
    access: "user",
    response: meSchema,
    summary: "The signed-in person, their groups, and what they may administer.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/me",
    access: "user",
    body: z.strictObject({ name: entityNameSchema }),
    response: meSchema,
    summary: "Changes the signed-in person's name.",
  }),
  changePassword: defineRoute({
    method: "PUT",
    path: "/api/v1/me/password",
    access: "user",
    body: z.strictObject({
      currentPassword: givenPasswordSchema,
      newPassword: newPasswordSchema,
      /** Whether their tokens for agents are revoked too; they are unless this is false. */
      revokeTokens: z.boolean().default(true),
    }),
    response: meSchema,
    summary:
      "Changes the signed-in person's password, ends all their sessions, starts a new one here, and revokes their tokens for agents unless `revokeTokens` is false.",
  }),
};

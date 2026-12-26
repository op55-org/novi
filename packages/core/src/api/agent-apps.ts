import { z } from "zod";
import { agentScopeSchema, appKindSchema } from "../agents.ts";
import { MAX_REDIRECT_ADDRESSES, redirectAddressProblem } from "../app-addresses.ts";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { accessTokenSchema, tokenPolicySchema } from "./agents.ts";
import { entityNameSchema, idParamsSchema, instantSchema, okSchema } from "./common.ts";

/**
 * Apps that connect by signing in: the page where a person answers one that
 * asks, and the apps an administrator registers by hand. What an app itself
 * calls is the protocol's (`/oauth/…`), never under `/api/`.
 */

/** The web app's page where a person answers an app that asks to connect. */
export const CONNECT_PATH = "/connect";

/** The longest request of an app that is taken: its query, as sent. */
export const MAX_CONNECT_QUERY = 3_000;

/**
 * An app's request as its page's address carries it: the query it came
 * with in base64url, after `r.`. Opaque to the page, which hands it back
 * whole, so what the app sent (its `state` above all) is read once, by the
 * server, exactly as it was sent.
 */
export const connectRequestSchema = z.string().regex(/^r\.[A-Za-z0-9_-]{1,4000}$/);

/** Where an app's answer goes, shown before it is sent. */
const sendToSchema = z.strictObject({
  /** The host, apart from the rest, so one that only looks like another is seen. */
  host: z.string(),
  /** The whole address. */
  address: z.string(),
  /** Whether it is on the computer the person is using. */
  thisComputer: z.boolean(),
});

/** What the page shows of an app's request, once the app and its address are known to go together. */
export const connectQuestionSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ask"),
    /** What an answer names: this request, shown to this person in this session, for half an hour. */
    ticket: z.string(),
    app: z.strictObject({
      /** What it calls itself: its own claim, or an administrator's word for one they registered. */
      name: z.string(),
      kind: appKindSchema,
      /** The address that identifies it (a `document` app's); null for the others. */
      address: z.string().nullable(),
    }),
    sendTo: sendToSchema,
    /** What it may be given: what it asked for, as far as the installation and the person allow. */
    scopes: z.array(agentScopeSchema),
    /**
     * The connection the person has with it already, as their account page
     * lists it: allowing this one ends that one. Null where there is none.
     */
    connected: accessTokenSchema.nullable(),
    policy: tokenPolicySchema,
  }),
  z.strictObject({
    state: z.literal("refused"),
    /** What the app calls itself. */
    app: z.string(),
    /** What is wrong with the request, for the person. */
    message: z.string(),
    sendTo: sendToSchema,
    /** The address that tells the app, for the person to follow. */
    location: z.string(),
  }),
]);
export type ConnectQuestion = z.infer<typeof connectQuestionSchema>;

export const connectRoutes = {
  read: defineRoute({
    method: "POST",
    path: "/api/v1/agents/connect",
    body: z.strictObject({ request: connectRequestSchema }),
    response: connectQuestionSchema,
    summary:
      "What an app that asks to connect asks for. One that is not known, or names an address that is not its own, is refused here and told nothing.",
  }),
  answer: defineRoute({
    method: "POST",
    path: "/api/v1/agents/connect/answer",
    body: z.strictObject({
      ticket: z.string().min(1).max(20_000),
      /** What the person allows, as they would choose for a token; null to decline. */
      allow: z
        .strictObject({
          scopes: z.array(agentScopeSchema).max(10),
          dataSourceIds: z.array(idSchema).min(1).max(100).nullable().optional(),
          collectionIds: z.array(idSchema).min(1).max(100).nullable().optional(),
          expiresInDays: z.number().int().min(1).max(365).optional(),
          /** As making a token asks (`tokenRoutes.create`). */
          password: z.string().min(1).max(256).optional(),
        })
        .nullable(),
    }),
    /** Where to send the person: the app's own address, with the answer. */
    response: z.strictObject({ location: z.string() }),
    summary:
      "Allows an app what the person chose, after they show it is them as making a token asks, in place of the connection they have with it, or declines it. Declining keeps nothing and ends nothing.",
  }),
};

/** The most apps an administrator may register. */
export const MAX_REGISTERED_APPS = 100;

/** An address an app may be sent back to, as an administrator writes it. */
export const redirectAddressSchema = z
  .string()
  .trim()
  .superRefine((address, context) => {
    const problem = redirectAddressProblem(address);
    if (problem !== null) context.addIssue({ code: "custom", message: problem });
  });

/** An app an administrator registered. */
export const registeredAppSchema = z.strictObject({
  /** Its identifier too: the `client_id` the app is set up with. */
  id: idSchema,
  name: z.string(),
  /** The addresses it may be sent back to. */
  addresses: z.array(z.string()),
  /** Whether it proves itself with a secret. */
  secret: z.boolean(),
  createdAt: instantSchema,
  /** How many people have it connected now. */
  people: z.number().int().min(0),
});
export type RegisteredApp = z.infer<typeof registeredAppSchema>;

export const agentAppAdminRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/agents/apps",
    access: "admin",
    response: z.strictObject({ apps: z.array(registeredAppSchema) }),
    summary: "The apps administrators registered, by name.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/agents/apps",
    access: "admin",
    body: z.strictObject({
      name: entityNameSchema,
      addresses: z.array(redirectAddressSchema).min(1).max(MAX_REDIRECT_ADDRESSES),
      /** Whether it is to prove itself with a secret: for an app that runs on a server and can keep one. */
      secret: z.boolean(),
    }),
    response: z.strictObject({
      app: registeredAppSchema,
      /** The secret, shown once: only its hash is kept. Null for an app without one. */
      secret: z.string().nullable(),
    }),
    summary: "Registers an app by hand. Its secret, when it has one, is in this answer alone.",
  }),
  remove: defineRoute({
    method: "DELETE",
    path: "/api/v1/agents/apps/:id",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary: "Removes a registered app, and disconnects everyone who connected it, at once.",
  }),
};

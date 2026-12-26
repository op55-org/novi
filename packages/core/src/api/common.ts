import { z } from "zod";
import { idSchema } from "../ids.ts";
import { linkDestination } from "../link-destination.ts";
import { heldAsName } from "../names.ts";
import { textUse } from "../storable.ts";

/**
 * Pieces every area of the API shares. Each area's contracts are in a file
 * of their own (`auth.ts`, `questions.ts`, ...); all paths start with
 * `/api/v1/`.
 */

/** The answer of a route that changes something and has nothing else to say. */
export const okSchema = z.strictObject({ ok: z.literal(true) });
export type Ok = z.infer<typeof okSchema>;

/** An instant as ISO 8601 text, as every response writes times. */
export const instantSchema = z.iso.datetime({ offset: true });

/**
 * Where a list goes on: the `nextCursor` of the part before, given back as
 * it came. The client never reads or makes one.
 */
export const cursorSchema = z.string().min(1).max(2048);

/**
 * The query of a list read a part at a time: from where the part before
 * ended, and how many things at most.
 */
export const partQueryShape = {
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};

/**
 * What a part of a list says besides its things: where the next part
 * starts, or null at the end. A part may hold fewer things than asked, or
 * none, while `nextCursor` is not null (the server judged as many as one
 * request may and found fewer the person may see): the list ends only when
 * it is null.
 */
export const partShape = { nextCursor: cursorSchema.nullable() };

/**
 * Words to search names for. A NUL is refused here, before anything is
 * read: PostgreSQL's text holds none, so no name has one, and a statement
 * with one in it fails.
 */
export const searchWordsSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (words) => !words.includes("\0"),
    "The words hold a hidden character (NUL) that no name can hold. Take it out and search again",
  );

/** A route parameter that is an id. */
export const idParamsSchema = z.strictObject({ id: idSchema });

/** The revision seen as current and the earlier version chosen from its history. */
export const restoreVersionSchema = z.strictObject({
  revision: z.number().int().positive(),
  version: z.number().int().positive().max(2147483647),
});
/** What the reader confirmed in History, shared by questions and dashboards. */
export type RestoreVersion = z.infer<typeof restoreVersionSchema>;

/** A person as other people see them on content: who made it, who changed it. */
export const personSummarySchema = z.strictObject({
  id: idSchema,
  name: z.string(),
});
export type PersonSummary = z.infer<typeof personSummarySchema>;

/**
 * A name people type for something they make: a collection, a question, a
 * group. It holds only characters that are shown, in the direction they
 * are written (`names.ts`), which lists can show and order.
 */
export const entityNameSchema = placeNameSchema("A name");

/** A name as `entityNameSchema` holds it, a refusal of its characters naming `what` it is. */
export function placeNameSchema(what: string) {
  return heldAsName(
    z.string().trim().min(1, "A name is needed.").max(255, "A name can be at most 255 characters."),
    what,
  );
}

/** A description people type; empty text is stored as none. */
export const descriptionSchema = z
  .string()
  .trim()
  .max(10_000, "A description can be at most 10,000 characters.")
  .nullable()
  .transform((text) => (text === null || text === "" ? null : text));

/**
 * An email address as Novi compares and keeps it: ASCII letters in lower
 * case, nothing else changed. An address holding anything but printable
 * ASCII (a letter that only looks like a Latin one, as the Kelvin sign `K`
 * does `K`, or a domain Novi does not read) is kept and compared exactly as
 * given: Unicode's lower case of some such letters is an ASCII letter
 * (`"K".toLowerCase()` is `"k"`), which would let one address pass for
 * another. The one normalizer for addresses: accounts, invitations,
 * sign-in, and what a sign-in provider claims all go through it.
 */
export function normalizeEmail(address: string): string {
  if (!/^[\x21-\x7e]*$/.test(address)) return address;
  return address.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/**
 * An email address of the kind Novi takes: ASCII, with a domain of named
 * labels (`name@example.com`), compared without regard to ASCII case. What
 * a sign-in provider claims is held to it as an invitation is.
 */
export const emailSchema = z
  .email("Enter an email address such as name@example.com.")
  .max(254)
  .transform(normalizeEmail);

/**
 * A password someone chooses. The upper limit bounds the work of hashing it.
 * No other rules: length is what makes a password strong.
 */
export const newPasswordSchema = z
  .string()
  .min(8, "A password needs at least 8 characters.")
  .max(256, "A password can be at most 256 characters.");

/**
 * A password Novi asks for to check it, never to keep it. One that no
 * password can be is wrong like any other, and is told so in those words.
 */
export const givenPasswordSchema = textUse("password", z.string().min(1).max(256));

/** A one-time token from a link (setup, invitation, password reset). */
export const linkTokenSchema = z
  .string()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "This link is not complete. Copy the whole link and try again.");

/**
 * The values of a user's attributes, which row policies read
 * (`{ "region": "EMEA", "accounts": [12, 40] }`). A list stands for several
 * values: a policy comparing with it matches any of them.
 */
export const attributeValueSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string().max(1000), z.number()])).max(1000),
]);
export type AttributeValue = z.infer<typeof attributeValueSchema>;

/** The name of a user attribute: what a row policy and a sign-in provider's mapping write it as. */
export const attributeNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, "Attribute names are letters, digits, _, . and -.");

export const userAttributesSchema = z
  .record(attributeNameSchema, attributeValueSchema)
  .refine((attributes) => Object.keys(attributes).length <= 100, {
    message: "A person can have at most 100 attributes.",
  });
export type UserAttributes = z.infer<typeof userAttributesSchema>;

/**
 * A link people may follow from content (a link card, a field display):
 * `http`, `https`, or `mailto` only.
 */
export const safeUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .refine((text) => linkDestination(text) !== null, {
    message: "Links must start with http://, https://, or mailto:.",
  });

import { z } from "zod";
import { idSchema } from "../ids.ts";

/**
 * Deleting for good, which nothing takes back: a question, a dashboard, or
 * a collection in the trash, and a person who was deactivated. Each is
 * asked for twice. The preview says what goes with the thing and what
 * holds it, and carries a seal of that account, its names included; the
 * deletion names the revision and the seal it was shown, and is refused
 * with `conflict` when either no longer says what the server finds, so what
 * was confirmed is what is deleted.
 */

const count = z.number().int().min(0);

/** The most things of one kind a preview names; the others are in its count. */
export const DELETION_NAMES = 5;

/**
 * Things of one kind: how many, and the first of those the person may see,
 * by name. One they may not see is in the count and nowhere else.
 */
export const countedThingsSchema = z.strictObject({
  count,
  named: z.array(z.strictObject({ id: idSchema, name: z.string() })).max(DELETION_NAMES),
});
export type CountedThings = z.infer<typeof countedThingsSchema>;

/** Whether the person may not see some of these: fewer are named than there are, and than ever would be. */
export const someUnseen = ({ count, named }: CountedThings): boolean =>
  named.length < Math.min(count, DELETION_NAMES);

/** What deleting something for good takes with it, and what stands in its way. */
export const deletionAccountSchema = z.strictObject({
  /**
   * What a collection holds at any depth, or a dashboard's own questions;
   * none for a question. A question a dashboard that goes no longer shows
   * is part of its history, and counted there.
   */
  inside: z.strictObject({ collections: count, dashboards: count, questions: count }),
  /**
   * Questions taken off their dashboard, kept only for its history, that
   * are built on what goes: they could never run again.
   */
  leftOff: count,
  /** Dashboards that stay and lose the cards that show a question that goes. */
  dashboards: countedThingsSchema,
  /** The cards they lose. */
  cards: count,
  /** Subscriptions to what goes, each named by whose it is, only to who may stop it. */
  subscriptions: countedThingsSchema,
  /** Open public links to what goes, named (label and reference) only to who manages them. */
  publicLinks: countedThingsSchema,
  /** Agents' drafts that would replace what goes, or that show it or read it; a person's own named. */
  drafts: countedThingsSchema,
  /** Agents' live tokens limited to collections that all go, and to no other: they are revoked. */
  tokens: count,
  /** Versions kept in the history of what goes. The server thins them by itself: no seal is about them. */
  versions: count,
  /** Results kept of the questions that go. They come and go by themselves: no seal is about them. */
  results: count,
  /**
   * What stays and would break, for which the deletion is refused:
   * questions built on one that goes, and open public links to other
   * things whose published copy shows one.
   */
  heldBy: z.strictObject({ questions: countedThingsSchema, publicLinks: countedThingsSchema }),
});
export type DeletionAccount = z.infer<typeof deletionAccountSchema>;

/** The account of a deletion, and what confirming it sends back. */
export const deletionPreviewSchema = deletionAccountSchema.extend({
  revision: z.number().int().min(1),
  seal: z.string(),
});
export type DeletionPreview = z.infer<typeof deletionPreviewSchema>;

/** What was confirmed: the revision of the thing, and the seal of the preview shown. */
export const confirmedDeletionSchema = z.strictObject({
  revision: z.number().int().min(1),
  seal: z.string().min(1).max(128),
});
export type ConfirmedDeletion = z.infer<typeof confirmedDeletionSchema>;

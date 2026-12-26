import type { ContentActions, ContentLevel } from "@novi/core";
import { NoviError } from "@novi/core";
import { contentAllows, refusal } from "./checker.ts";

/**
 * What a person may do to a collection, a dashboard, or a question: rename
 * it, change what it holds, move it, put it in the trash, take it out,
 * delete it for good. One function decides, from the facts about the thing that the content module
 * reads (as a request reads them, or inside a change's own transaction);
 * answers say what it decided (`actionsOf`), and the routes that change
 * things refuse with its reasons (`requireAction`), so a screen that offers
 * what an answer says never offers what a route then refuses.
 */

export type ContentAction = keyof ContentActions;

/** Whether something is in the trash: put there itself, and whether what holds it is. */
export interface TrashState {
  /** It was put in the trash. */
  self: boolean;
  /** A collection it is in, or the dashboard it belongs to, is in the trash. */
  above: boolean;
}

/** Whether something is in the trash, itself or through what holds it. */
export const isTrashed = (trash: TrashState): boolean => trash.self || trash.above;

/** What decides what a person may do to one thing. */
export type ContentFacts = {
  /** Something acts with the person's access rather than the person: an agent, a public page, a report. */
  agent: boolean;
} & (
  | {
      kind: "collection";
      /** The person's level on it. */
      level: ContentLevel;
      /** Their level on the collection it is in; null at the top of a tree. */
      parentLevel: ContentLevel | null;
      /** The root, a person's personal collection, or neither: tops stay in place. */
      top: "root" | "personal" | null;
      /** The person is an administrator: only they rename the root. */
      administrator: boolean;
      /**
       * It holds, at any depth, a collection the person may not edit: moving
       * it, or putting it in the trash or taking it out, would change what
       * others may do there.
       */
      holdsBelowEdit: boolean;
      trash: TrashState;
    }
  | { kind: "dashboard"; level: ContentLevel; trash: TrashState }
  | {
      kind: "question";
      /** Their level on its collection, or its dashboard's collection. */
      level: ContentLevel;
      /** It belongs to a dashboard: it moves with it, and is changed, trashed, and restored only by its save. */
      owned: boolean;
      trash: TrashState;
    }
);

const ACTIONS: readonly ContentAction[] = ["rename", "edit", "move", "trash", "restore", "delete"];

/** For each action, null when the person may take it, or the error that says why not. */
export function decideActions(facts: ContentFacts): Record<ContentAction, NoviError | null> {
  const decided = {} as Record<ContentAction, NoviError | null>;
  for (const action of ACTIONS) decided[action] = decideAction(facts, action);
  return decided;
}

/** What a person may do to one thing, as an answer says it. */
export function actionsOf(facts: ContentFacts): ContentActions {
  const decided = decideActions(facts);
  return {
    rename: decided.rename === null,
    edit: decided.edit === null,
    move: decided.move === null,
    trash: decided.trash === null,
    restore: decided.restore === null,
    delete: decided.delete === null,
  };
}

/**
 * Whether a person is told how many questions are built on a question,
 * which counts questions they may not see: when they may put it in the
 * trash (a dashboard's own question, by saving its dashboard without its
 * card: edit where the dashboard is, while it is not in the trash), or
 * may change its query (`changesQuery`, decided from what it reads).
 */
export function decideDependents(facts: ContentFacts, changesQuery: boolean): NoviError | null {
  const trashes =
    facts.kind === "question" && facts.owned
      ? contentAllows(facts.level, "edit") && !isTrashed(facts.trash)
      : decideAction(facts, "trash") === null;
  if (trashes || changesQuery) return null;
  return new NoviError(
    "forbidden",
    "Only someone who may put this question in the trash or change its query is told what is built on it.",
  );
}

/**
 * Refuses unless the person may copy a dashboard, with the reason: they
 * may see it, and it is not in the trash. What its cards read is not asked
 * here: the copy leaves out each question of its own they may not see
 * (`content/copies.ts`).
 * Where the copy goes is decided as making a dashboard there is.
 */
export function requireCopy(facts: ContentFacts & { kind: "dashboard" }): void {
  if (!contentAllows(facts.level, "view")) throw refusal(facts.level, "view", facts.kind);
  if (facts.trash.self) {
    throw new NoviError(
      "conflict",
      "This dashboard is in the trash. Restore it before copying it.",
    );
  }
  if (facts.trash.above) {
    throw new NoviError(
      "conflict",
      "The collection this dashboard is in is in the trash. Restore that collection first.",
    );
  }
}

/** Refuses unless the person may take `action`, with the reason. */
export function requireAction(facts: ContentFacts, action: ContentAction): void {
  const refused = decideAction(facts, action);
  if (refused) throw refused;
}

function decideAction(facts: ContentFacts, action: ContentAction): NoviError | null {
  const what = facts.kind;
  if (!contentAllows(facts.level, "edit")) return refusal(facts.level, "edit", what);
  if (action === "delete" && facts.agent) {
    return new NoviError(
      "forbidden",
      "An agent cannot delete anything for good. Its person deletes it from the trash.",
    );
  }

  if (facts.kind === "collection") {
    // Who may put it in the trash may delete it for good: the one rule, for every kind.
    const places =
      action === "move" || action === "trash" || action === "restore" || action === "delete";
    if (action === "rename" && facts.top === "personal") {
      return new NoviError("forbidden", "A personal collection is named after its owner.");
    }
    if (action === "rename" && facts.top === "root" && !facts.administrator) {
      return new NoviError("forbidden", "Only an administrator can rename the root collection.");
    }
    if (places && facts.top !== null) {
      return new NoviError(
        "forbidden",
        facts.top === "root"
          ? "The root collection cannot be moved, put in the trash, or deleted."
          : "A personal collection cannot be moved, put in the trash, or deleted.",
      );
    }
    if (places) {
      const parent = facts.parentLevel ?? "none";
      if (!contentAllows(parent, "edit")) return refusal(parent, "edit", "collection it is in");
      if (facts.holdsBelowEdit) {
        return new NoviError(
          "forbidden",
          action === "move"
            ? "This collection holds collections you cannot change, so you cannot move it. Ask an administrator."
            : action === "trash"
              ? "This collection holds collections you cannot change, so you cannot put it in the trash. Ask an administrator."
              : action === "delete"
                ? "This collection holds collections you cannot change, so you cannot delete it. Ask an administrator."
                : "This collection holds collections you cannot change, so you cannot restore it. Ask an administrator.",
        );
      }
    }
  }

  // A dashboard's own question exists through its dashboard: it is changed, put in the
  // trash, and brought back only by a save of the dashboard.
  if (facts.kind === "question" && facts.owned) {
    return new NoviError(
      "invalid-request",
      action === "move"
        ? "This question belongs to a dashboard and moves with it. Move the dashboard instead."
        : action === "restore"
          ? "This question belongs to a dashboard. Add its card again on the dashboard to bring it back."
          : action === "delete"
            ? "This question belongs to a dashboard and is deleted with it."
            : "This question belongs to a dashboard and is saved with it. Change it, or remove its card, on the dashboard.",
    );
  }

  if (action === "restore") {
    if (!facts.trash.self) return new NoviError("conflict", `This ${what} is not in the trash.`);
    if (facts.trash.above) return restoreAboveFirst(facts);
    return null;
  }
  if (action === "delete") {
    // Only what was put in the trash itself: what a collection there holds goes with it, or stays.
    if (facts.trash.self) return null;
    return new NoviError(
      "conflict",
      facts.trash.above
        ? `The collection this ${what} is in is in the trash, not the ${what} itself. Delete that collection, or restore it first.`
        : `This ${what} is not in the trash. Put it there before deleting it for good.`,
    );
  }
  if (facts.trash.self || facts.trash.above) return inTheTrash(facts, action);
  return null;
}

/**
 * Who made a thing, as a move into someone's own items asks: a person may
 * make private only what is theirs to take from everyone's sight.
 */
export interface Making {
  /** The person moving it is an administrator, who may move anything. */
  administrator: boolean;
  /** It is in their own items already. */
  theirs: boolean;
  /**
   * They made it and everything in it: a dashboard's own questions, and
   * everything a collection holds at any depth.
   */
  made: boolean;
}

/**
 * Whether a person may move a thing into a place: the move's own rules
 * (`decideActions`), then whose items it goes into. Into their own items
 * goes only what they made, or what is theirs already; an administrator
 * moves anything. Answers say it (a move's account), and the route refuses
 * with it.
 */
export function decideMove(
  facts: ContentFacts,
  making: Making,
  into: { theirOwn: boolean },
): NoviError | null {
  const refused = decideAction(facts, "move");
  if (refused) return refused;
  if (into.theirOwn && !making.administrator && !making.theirs && !making.made) {
    return new NoviError(
      "forbidden",
      "Only the person who made it or an administrator can make this private.",
    );
  }
  return null;
}

/** Refuses a move into a place unless the person may make it, with the reason. */
export function requireMove(
  facts: ContentFacts,
  making: Making,
  into: { theirOwn: boolean },
): void {
  const refused = decideMove(facts, making, into);
  if (refused) throw refused;
}

/** Why something in the trash cannot be changed. */
function inTheTrash(facts: ContentFacts, action: ContentAction): NoviError {
  if (facts.kind === "collection" && action === "edit") {
    return new NoviError(
      "conflict",
      "That collection is in the trash. Restore it, or choose another collection.",
    );
  }
  if (facts.trash.self) {
    return new NoviError(
      "conflict",
      `This ${facts.kind} is in the trash. Restore it before changing it.`,
    );
  }
  if (facts.kind === "question" && facts.owned) {
    return new NoviError(
      "conflict",
      "The dashboard this question belongs to is in the trash. Restore the dashboard first.",
    );
  }
  return new NoviError(
    "conflict",
    `The collection this ${facts.kind} is in is in the trash. Restore that collection first.`,
  );
}

/** Why something cannot come out of the trash while what holds it is in there. */
function restoreAboveFirst(facts: ContentFacts): NoviError {
  if (facts.kind === "question" && facts.owned) {
    return new NoviError(
      "conflict",
      "The dashboard this question belongs to is in the trash. Restore the dashboard first.",
    );
  }
  return new NoviError(
    "conflict",
    `The collection this ${facts.kind} is in is in the trash too. Restore that collection first.`,
  );
}

import { sameExpr } from "@novi/query";
import { type ConflictChange, shortValues } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import type { QuestionDraft, SavedVersion } from "./draft.ts";

/**
 * The parts of a saved question a save changes, as the question page names
 * them when someone else saved first: what they changed, in the list the
 * choice shows, and what the person changed, in the line above it.
 */
export type QuestionPart =
  | "name"
  | "description"
  | "query"
  | "visualization"
  | "collection"
  | "trash";

const ORDER: readonly QuestionPart[] = [
  "name",
  "description",
  "query",
  "visualization",
  "collection",
  "trash",
];

/** The parts in which `to` differs from `from`, in the order the page lists them. */
export function changedParts(from: SavedVersion, to: SavedVersion): QuestionPart[] {
  const differs: Record<QuestionPart, boolean> = {
    name: from.name !== to.name,
    description: (from.description ?? "") !== (to.description ?? ""),
    query: !sameExpr(from.query, to.query),
    visualization: !sameExpr(from.visualization, to.visualization),
    collection: from.collectionId !== to.collectionId,
    trash: from.archived !== to.archived,
  };
  return ORDER.filter((part) => differs[part]);
}

/**
 * What they changed as the choice lists it: each part by its label, the
 * name and description with the person's value (`yours`) and theirs.
 */
export function changedRows(
  from: SavedVersion,
  to: SavedVersion,
  yours: { name: string; description: string | null },
): ConflictChange[] {
  return changedParts(from, to).map((part) => ({
    label: partLabel(part, to),
    values:
      part === "name"
        ? shortValues(yours.name, to.name)
        : part === "description"
          ? shortValues(yours.description, to.description)
          : undefined,
  }));
}

/** The parts a draft changed since the draft it was started from: what it asks, how it is drawn. */
export function draftParts(from: QuestionDraft, to: QuestionDraft): QuestionPart[] {
  const parts: QuestionPart[] = [];
  if (!sameExpr(from.query, to.query)) parts.push("query");
  if (!sameExpr(from.visualization, to.visualization)) parts.push("visualization");
  return parts;
}

/** A part as the list of what they changed names it. */
export function partLabel(part: QuestionPart, to?: SavedVersion): string {
  switch (part) {
    case "name":
      return t("Name");
    case "description":
      return t("Description");
    case "query":
      return t("What it asks");
    case "visualization":
      return t("How it is drawn");
    case "collection":
      return t("Where it is");
    case "trash":
      return to?.archived === false ? t("Taken out of the trash") : t("Moved to the trash");
  }
}

/** A part in words for a sentence: "Your changes to the name are not saved yet." */
export function partWords(part: QuestionPart): string {
  switch (part) {
    case "name":
      return t("the name");
    case "description":
      return t("the description");
    case "query":
      return t("what it asks");
    case "visualization":
      return t("how it is drawn");
    case "collection":
      return t("where it is");
    case "trash":
      return t("the trash");
  }
}

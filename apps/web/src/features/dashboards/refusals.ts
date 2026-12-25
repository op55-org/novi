import { isNoviError } from "@novi/core";
import { sameExpr } from "@novi/query";
import { type DashboardDraft, newDocument } from "./document.ts";

/** The parts that are one of several, named by id. */
type ListedKind = "filter" | "tab" | "card" | "question";

/**
 * What of a dashboard a refused save names, so the page says it there: at
 * the name, in a filter's settings, on a card or a tab, at a question of
 * the dashboard's own, or in what a new dashboard starts with.
 */
export type RefusedPart =
  | { kind: "name" }
  | { kind: "description" }
  /** The collection a new dashboard was to be made in. */
  | { kind: "place" }
  | { kind: ListedKind; id: string };

export interface Refusal {
  part: RefusedPart;
  message: string;
}

/**
 * The parts of `sent` a save was refused for, each once: a filter or the
 * place the server names (`details.parameterId`, `details.collectionId`),
 * or each field of the body it did not take (`details.issues`). Empty when
 * the refusal names nothing the page shows.
 */
export function refusalsOf(error: unknown, sent: DashboardDraft): Refusal[] {
  if (!isNoviError(error) || error.details === undefined) return [];
  const { parameterId, collectionId, issues } = error.details;
  if (typeof parameterId === "string")
    return [{ part: { kind: "filter", id: parameterId }, message: error.message }];
  if (typeof collectionId === "string")
    return [{ part: { kind: "place" }, message: error.message }];
  if (!Array.isArray(issues)) return [];
  // Read as it was sent: a question no card shows is not, so its place in the list is not the draft's.
  const document = newDocument(sent);
  const listed = (kind: ListedKind, entry: { id: string } | undefined) =>
    entry ? { kind, id: entry.id } : undefined;
  const partAt = ([body, field, index]: string[]): RefusedPart | undefined => {
    if (body !== "body") return undefined;
    const at = Number(index);
    switch (field) {
      case "name":
      case "description":
        return { kind: field };
      case "collectionId":
        return { kind: "place" };
      case "parameters":
        return listed("filter", document.parameters[at]);
      case "tabs":
        return listed("tab", document.tabs[at]);
      case "cards":
        return listed("card", document.cards[at]);
      case "questions":
        return listed("question", document.questions?.[at]);
      default:
        return undefined;
    }
  };
  const refusals: Refusal[] = [];
  for (const issue of issues) {
    if (typeof issue !== "object" || issue === null || Array.isArray(issue)) continue;
    const { path, message } = issue;
    if (typeof path !== "string" || typeof message !== "string") continue;
    const part = partAt(path.split("."));
    if (part && !refusals.some((each) => sameExpr(each.part, part)))
      refusals.push({ part, message });
  }
  return refusals;
}

/**
 * Whether a part of the dashboard is as it was when it was refused: once
 * the person changes it, or takes it off, what was said of it is about
 * something else.
 */
export function asRefused(
  { part }: Refusal,
  sent: { draft: DashboardDraft; collectionId: string | undefined },
  now: { draft: DashboardDraft; collectionId: string | undefined },
): boolean {
  switch (part.kind) {
    case "name":
      return sent.draft.name === now.draft.name;
    case "description":
      return sent.draft.description === now.draft.description;
    case "place":
      return sent.collectionId === now.collectionId;
    default: {
      const { kind, id } = part;
      const of = ({ parameters, tabs, cards, questions }: DashboardDraft) => {
        const lists = { filter: parameters, tab: tabs, card: cards, question: questions };
        const entries: readonly { id: string }[] = lists[kind];
        return entries.find((each) => each.id === id);
      };
      const present = of(now.draft);
      return present !== undefined && sameExpr(present, of(sent.draft));
    }
  }
}

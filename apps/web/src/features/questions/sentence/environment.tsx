import { type BaseType, type QueryColumn, type StructuredQuery, typeFamily } from "@novi/core";
import {
  type EditContext,
  type EditResult,
  type ListingOptions,
  listingAt,
  type ScopeEntry,
  type ScopeGroup,
  type ScopePoint,
  scope,
} from "@novi/query";
import { Braces, Calendar, Hash, Key, Link2, ToggleLeft, Type } from "lucide-react";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { QuestionMetadata } from "../metadata.ts";
import type { Choice } from "./ChoiceList.tsx";

/** What every part's editor works with: the query, its metadata, and how to change it. */
export interface SentenceEnvironment {
  query: StructuredQuery;
  metadata: QuestionMetadata;
  /** What the query library's edits need. */
  context: EditContext;
  /**
   * Applies one of the library's edits to the question, once the question
   * it makes reads no table the page does not hold (`tablesToRead`): until
   * then those tables are read and the edit is made again with them, in
   * the context it is given. Resolves with what the edit gave; undefined
   * when `signal` ended first, and nothing is applied. Without anything to
   * read it applies at once. An edit that is refused is not made again, so
   * one that needs to know the table it adds is given what `prepare` read.
   */
  apply: (
    edit: (query: StructuredQuery, context: EditContext) => EditResult,
    signal?: AbortSignal,
    prepared?: EditContext,
  ) => Promise<EditResult | undefined>;
  /**
   * Reads what the question `query` would read that the page does not hold,
   * and gives the context to make an edit with that knows it: for a choice
   * whose edit depends on the table chosen (a join's condition). Rejects
   * when `signal` ends first.
   */
  prepare: (query: StructuredQuery, signal?: AbortSignal) => Promise<EditContext>;
  /** The report's zone, the one its answers are in: the calendar's days are its days. */
  timeZone: string;
  /** The columns of the answer on screen, while it answers `query` as it stands. */
  answer: readonly QueryColumn[] | undefined;
}

const Environment = createContext<SentenceEnvironment | null>(null);

export function SentenceEnvironmentProvider({
  value,
  children,
}: {
  value: SentenceEnvironment;
  children: ReactNode;
}) {
  return <Environment.Provider value={value}>{children}</Environment.Provider>;
}

export function useSentenceEnvironment(): SentenceEnvironment {
  const value = useContext(Environment);
  if (!value) throw new Error("Part editors are used inside a question's sentence.");
  return value;
}

/** The columns offered in a clause of a step, by where they come from. */
export function useScope(stage: number, clause: ScopePoint): ScopeGroup[] {
  const { query, metadata, context } = useSentenceEnvironment();
  return useMemo(
    () => scope(query, stage, clause, metadata.provider, context),
    [query, stage, clause, metadata, context],
  );
}

/**
 * Applies `edit` when the library makes it; otherwise returns why not,
 * for the editor to say while it stays open.
 */
export function applied(
  env: SentenceEnvironment,
  edit: (query: StructuredQuery) => EditResult,
): string | undefined {
  const result = edit(env.query);
  if (result.refused !== undefined) return result.refused;
  env.apply(edit);
  return undefined;
}

/** A refusal of an edit, or why an editor cannot apply it, in a line. */
export function Refusal({ id, children }: { id?: string; children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="question-filter__error" id={id} role="alert">
      {children}
    </p>
  );
}

/** What a part's editor lists operators, summaries, and groupings with at a step of the question. */
export function useListing(stage: number): ListingOptions {
  const { query, context } = useSentenceEnvironment();
  return useMemo(() => listingAt(query, stage, context), [query, stage, context]);
}

/** An icon for a column: a key, a link to another table, or its type. */
export function ColumnIcon({
  baseType,
  semanticType,
}: {
  baseType: BaseType;
  semanticType?: string | null | undefined;
}) {
  if (semanticType === "key") return <Key aria-hidden />;
  if (semanticType === "foreign-key") return <Link2 aria-hidden />;
  const family = baseType === "unknown" ? "other" : typeFamily(baseType);
  switch (family) {
    case "number":
      return <Hash aria-hidden />;
    case "string":
      return <Type aria-hidden />;
    case "temporal":
      return <Calendar aria-hidden />;
    case "boolean":
      return <ToggleLeft aria-hidden />;
    default:
      return <Braces aria-hidden />;
  }
}

/** A key that names a column at a point of the query. */
export const columnId = (entry: Pick<ScopeEntry, "ref">): string => JSON.stringify(entry.ref);

/**
 * The columns of a scope as choices: grouped by where they come from
 * ("Orders", then "Customer" and "Product" through their keys), with an
 * icon for each type.
 */
export function columnChoices(
  groups: readonly ScopeGroup[],
  options: {
    include?: (entry: ScopeEntry) => boolean;
    selected?: (entry: ScopeEntry) => boolean;
    end?: (entry: ScopeEntry) => ReactNode;
  } = {},
): Choice[] {
  const choices: Choice[] = [];
  const ids = new Set<string>();
  for (const group of groups) {
    for (const entry of group.columns) {
      if (options.include && !options.include(entry)) continue;
      const id = columnId(entry);
      if (ids.has(id)) continue;
      ids.add(id);
      choices.push({
        id,
        label: entry.displayName,
        group: group.displayName,
        keywords: `${entry.name} ${entry.label}`,
        icon: <ColumnIcon baseType={entry.baseType} semanticType={entry.semanticType} />,
        selected: options.selected?.(entry) ?? false,
        end: options.end?.(entry),
      });
    }
  }
  return choices;
}

/** The entry of `groups` a choice stands for. */
export function entryOf(groups: readonly ScopeGroup[], id: string): ScopeEntry | undefined {
  for (const group of groups) {
    const found = group.columns.find((entry) => columnId(entry) === id);
    if (found) return found;
  }
  return undefined;
}

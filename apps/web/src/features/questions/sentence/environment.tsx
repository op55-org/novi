import { type BaseType, type StructuredQuery, typeFamily } from "@novi/core";
import type { EditContext, EditResult, ScopeEntry, ScopeGroup } from "@novi/query";
import { Braces, Calendar, Hash, Key, Link2, ToggleLeft, Type } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";
import type { QuestionMetadata } from "../metadata.ts";
import type { Choice } from "./ChoiceList.tsx";

/** What every part's editor works with: the query, its metadata, and how to change it. */
export interface SentenceEnvironment {
  query: StructuredQuery;
  metadata: QuestionMetadata;
  /** What the query library's edits need. */
  context: EditContext;
  /** Applies one of the library's edits to the question. */
  apply: (edit: (query: StructuredQuery) => EditResult) => void;
  /** The report's zone, the one its answers are in: the calendar's days are its days. */
  timeZone: string;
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

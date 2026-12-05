import {
  AUTO_VISUALIZATION,
  type Question,
  type StructuredQuery,
  structuredQuerySchema,
  type Visualization,
  visualizationSchema,
} from "@novi/core";
import { sameExpr } from "@novi/query";
import { t } from "../../i18n/index.ts";

/**
 * A question as it is being edited: what it asks and how it is drawn. An
 * unsaved one lives in the page's address (`?q=`), so reloading, going
 * back and forward, and sharing the link all bring it back.
 */
export interface QuestionDraft {
  query: StructuredQuery;
  /** The stored visualization: a type ("auto" until someone picks one) and sparse settings. */
  visualization: Visualization;
}

/** The version of the draft documents this release writes into addresses. */
const DRAFT_VERSION = 1;

/** A new draft of a query, drawn as the visualization that fits. */
export function draftOf(query: StructuredQuery): QuestionDraft {
  return { query, visualization: AUTO_VISUALIZATION };
}

/** Whether two drafts ask the same and are drawn the same. */
export function sameDraft(a: QuestionDraft, b: QuestionDraft): boolean {
  return sameExpr(a.query, b.query) && sameExpr(a.visualization, b.visualization);
}

/**
 * A draft as text for an address: versioned JSON in base64url. A draft of
 * a saved question carries the revision it was started from, which saving
 * sends, so a reload never puts it over someone else's newer save.
 */
export function encodeDraft(draft: QuestionDraft, revision?: number): string {
  const json = JSON.stringify({
    version: DRAFT_VERSION,
    query: draft.query,
    visualization: draft.visualization,
    ...(revision === undefined ? {} : { revision }),
  });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The draft an address holds, or why it cannot be read: text that is not
 * a draft (a link cut short), or a draft of a version this release does
 * not know, which is refused rather than guessed at.
 */
export function decodeDraft(
  text: string,
): (QuestionDraft & { revision?: number | undefined }) | { error: string } {
  const broken = {
    error: t(
      "This link does not hold a whole question. It may have been cut short when it was copied.",
    ),
  };
  let json: unknown;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return broken;
  }
  if (typeof json !== "object" || json === null) return broken;
  const record = json as Record<string, unknown>;
  if (record.version !== DRAFT_VERSION) {
    return {
      error: t(
        "This link was made by another version of Novi and cannot be opened here. Ask whoever sent it for a saved question instead.",
      ),
    };
  }
  const query = structuredQuerySchema.safeParse(record.query);
  const visualization = visualizationSchema.safeParse(record.visualization ?? AUTO_VISUALIZATION);
  if (!query.success || !visualization.success) return broken;
  const revision = record.revision;
  if (revision !== undefined && !(Number.isInteger(revision) && Number(revision) >= 1)) {
    return broken;
  }
  return {
    query: query.data,
    visualization: visualization.data,
    ...(typeof revision === "number" ? { revision } : {}),
  };
}

/** The draft a saved question is, as saved. */
export function savedDraft(question: Question): QuestionDraft | null {
  return question.query.type === "structured"
    ? { query: question.query, visualization: question.visualization }
    : null;
}

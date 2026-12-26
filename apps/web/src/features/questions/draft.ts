import {
  AUTO_VISUALIZATION,
  idSchema,
  type Query,
  type Question,
  querySchema,
  type Source,
  structuredQuerySchema,
  type TableMetadata,
  type Visualization,
  visualizationSchema,
} from "@novi/core";
import { newQuery, sameExpr } from "@novi/query";
import type { KeptWork } from "../../app/keep.ts";
import { t } from "../../i18n/index.ts";

/**
 * A question as it is being edited: what it asks, how it is drawn, and,
 * for a saved question, the revision it was started from. The three are
 * one thing wherever a draft is kept or restored: the tab's store, each
 * entry of the browser's history, undo and redo.
 *
 * A draft is the person's own and belongs to their session: it is kept in
 * the tab's store (`KeptWork`), which the session forgets when it ends,
 * and the address (`?q=`) carries only its key and the store's scope, so
 * reloading, going back, and going forward bring it back, while another
 * person on the same browser can neither read it from an address nor have
 * it opened. A link shared on purpose is a saved question. A new question
 * on a table, which holds nothing of anyone's, has an address of its own
 * (`startAddress`) that opens anywhere.
 */
export interface QuestionDraft {
  /** What it asks: a query built in the sentence, or SQL with its tags. */
  query: Query;
  /** The stored visualization: a type ("auto" until someone picks one) and sparse settings. */
  visualization: Visualization;
  /**
   * The revision of the saved question the draft was started from, which
   * saving it sends, so a save over someone else's newer one meets the
   * server's conflict. Absent for a question not saved yet.
   */
  revision?: number | undefined;
  /**
   * What someone proposed it be saved as, where it went: an agent's draft
   * names it, and saving suggests the name and the place. Not part of
   * what it asks.
   */
  proposed?: { name: string; collectionId: string | null } | undefined;
  /**
   * The agent's draft it was opened from, which saving it finishes (the
   * save's `draftId`). Not part of what it asks.
   */
  fromDraft?: string | undefined;
  /**
   * Whether what it asks is as a new question on its data opened, untouched
   * since: other data then opens as a new question on it does (`setSource`).
   * Kept with the draft through its history, so going back to it, a reload,
   * and undo find it so, and any edit of what it asks ends it.
   */
  asOpened?: true | undefined;
}

/** The version of the kept draft documents this release writes. */
const DRAFT_VERSION = 1;

/** A new draft of a query, drawn as the visualization that fits. */
export function draftOf(query: Query): QuestionDraft {
  return { query, visualization: AUTO_VISUALIZATION };
}

/** The draft a new question is as it opens on its data (`newQuery`). */
export function openedDraft(query: Query): QuestionDraft {
  return { ...draftOf(query), asOpened: true };
}

/** The draft a saved question is, as saved, at its revision. */
export function savedDraft(question: Question): QuestionDraft {
  return {
    query: question.query,
    visualization: question.visualization,
    revision: question.revision,
  };
}

/** Whether two drafts ask the same and are drawn the same, whatever they were started from. */
export function sameContent(a: QuestionDraft, b: QuestionDraft): boolean {
  return sameExpr(a.query, b.query) && sameExpr(a.visualization, b.visualization);
}

/**
 * Whether two drafts are the same draft: the same content, started from the
 * same revision, and both or neither untouched since they opened.
 */
export function sameDraft(a: QuestionDraft, b: QuestionDraft): boolean {
  return a.revision === b.revision && a.asOpened === b.asOpened && sameContent(a, b);
}

/** A draft as it is kept: versioned, its revision with it. */
function documentOf(draft: QuestionDraft): Record<string, unknown> {
  return {
    version: DRAFT_VERSION,
    query: draft.query,
    visualization: draft.visualization,
    ...(draft.revision === undefined ? {} : { revision: draft.revision }),
    ...(draft.proposed === undefined ? {} : { proposed: draft.proposed }),
    ...(draft.fromDraft === undefined ? {} : { fromDraft: draft.fromDraft }),
    ...(draft.asOpened === undefined ? {} : { asOpened: draft.asOpened }),
  };
}

/**
 * The draft a kept document holds, or why it cannot be read: something
 * that is not a draft, or one of a version this release does not know,
 * which is refused rather than guessed at.
 */
export function readDraftDocument(json: unknown): QuestionDraft | { error: string } {
  const broken = { error: t("This unsaved question cannot be read. Start a new question.") };
  if (typeof json !== "object" || json === null) return broken;
  const record = json as Record<string, unknown>;
  if (record.version !== DRAFT_VERSION) {
    return {
      error: t(
        "This unsaved question was made by another version of Novi and cannot be opened here.",
      ),
    };
  }
  const query = querySchema.safeParse(record.query);
  const visualization = visualizationSchema.safeParse(record.visualization ?? AUTO_VISUALIZATION);
  if (!query.success || !visualization.success) return broken;
  const revision = record.revision;
  if (revision !== undefined && !(Number.isInteger(revision) && Number(revision) >= 1)) {
    return broken;
  }
  const proposed = record.proposed === undefined ? undefined : readProposed(record.proposed);
  if (proposed === null) return broken;
  const fromDraft = record.fromDraft;
  if (fromDraft !== undefined && !idSchema.safeParse(fromDraft).success) return broken;
  if (record.asOpened !== undefined && record.asOpened !== true) return broken;
  return {
    query: query.data,
    visualization: visualization.data,
    ...(typeof revision === "number" ? { revision } : {}),
    ...(proposed === undefined ? {} : { proposed }),
    ...(typeof fromDraft === "string" ? { fromDraft } : {}),
    ...(record.asOpened === true ? { asOpened: true } : {}),
  };
}

/** A kept draft's proposed name and place; null when it does not read as one. */
function readProposed(value: unknown): QuestionDraft["proposed"] | null {
  if (typeof value !== "object" || value === null) return null;
  const { name, collectionId } = value as Record<string, unknown>;
  if (typeof name !== "string" || name.trim() === "" || name.length > 255) return null;
  if (collectionId !== null && !idSchema.safeParse(collectionId).success) return null;
  return { name, collectionId: collectionId as string | null };
}

/**
 * A saved question as it was at one revision: what a draft started from
 * that revision is compared with to know what the person changed, and
 * someone else's later save to know what they changed.
 */
export interface SavedVersion {
  revision: number;
  name: string;
  description: string | null;
  collectionId: string | null;
  archived: boolean;
  query: Query;
  visualization: Visualization;
}

/** A saved question's version as read. */
export function savedVersion(question: Question): SavedVersion {
  return {
    revision: question.revision,
    name: question.name,
    description: question.description,
    collectionId: question.collectionId,
    archived: question.archived,
    query: question.query,
    visualization: question.visualization,
  };
}

/** The draft a saved version is, with nothing changed. */
export function versionDraft(version: SavedVersion): QuestionDraft {
  return {
    query: version.query,
    visualization: version.visualization,
    revision: version.revision,
  };
}

/** The version of kept saved versions this release writes. */
const VERSION_DOCUMENT = 1;

/** Where a question's saved version is kept in the tab. */
export const savedVersionKey = (questionId: string, revision: number) =>
  `question-saved.${questionId}.${revision}`;

/**
 * Keeps a saved version in the tab beside the drafts started from it, so
 * that after a reload the page still knows what a draft changed. Kept as
 * the drafts are, and forgotten with them.
 */
export function keepSavedVersion(keep: KeptWork, questionId: string, version: SavedVersion): void {
  keep.put(savedVersionKey(questionId, version.revision), {
    version: VERSION_DOCUMENT,
    ...version,
  });
}

/** A saved version kept in the tab, read as outside input; undefined when none is, or it does not read. */
export function keptSavedVersion(
  keep: KeptWork,
  questionId: string,
  revision: number,
): SavedVersion | undefined {
  const json = keep.get(savedVersionKey(questionId, revision));
  if (typeof json !== "object" || json === null) return undefined;
  const kept = json as Record<string, unknown>;
  if (kept.version !== VERSION_DOCUMENT || kept.revision !== revision) return undefined;
  const query = querySchema.safeParse(kept.query);
  const visualization = visualizationSchema.safeParse(kept.visualization);
  const { name, description, collectionId, archived } = kept;
  if (
    !query.success ||
    !visualization.success ||
    typeof name !== "string" ||
    (description !== null && typeof description !== "string") ||
    (collectionId !== null && typeof collectionId !== "string") ||
    typeof archived !== "boolean"
  ) {
    return undefined;
  }
  return {
    revision,
    name,
    description,
    collectionId,
    archived,
    query: query.data,
    visualization: visualization.data,
  };
}

/** The texts of a saved question that are edited in place on its page. */
export type QuestionText = "name" | "description";

/** Where a change to one of a question's texts, submitted and not saved yet, is kept in the tab. */
export const keptTextKey = (questionId: string, part: QuestionText) =>
  part === "name" ? `question-rename.${questionId}` : `question-description.${questionId}`;

/** A text submitted and not saved yet, and the revision it was typed on; an empty description is none. */
export interface KeptText {
  text: string;
  from: number;
}

/**
 * Keeps a text the person submitted until it is saved or given up, with
 * the revision it was typed on, so that a reload sends it again from there
 * and someone else's save in between is asked about, not overwritten.
 */
export function keepText(
  keep: KeptWork,
  questionId: string,
  part: QuestionText,
  { text, from }: KeptText,
): void {
  keep.put(keptTextKey(questionId, part), { version: VERSION_DOCUMENT, [part]: text, from });
}

/** The text kept for a question, read as outside input; undefined when none is, or it does not read. */
export function keptText(
  keep: KeptWork,
  questionId: string,
  part: QuestionText,
): KeptText | undefined {
  const json = keep.get(keptTextKey(questionId, part));
  if (typeof json !== "object" || json === null) return undefined;
  const { version, [part]: text, from } = json as Record<string, unknown>;
  if (version !== VERSION_DOCUMENT || typeof text !== "string") return undefined;
  // A question is never without a name; one without a description has none.
  if (part === "name" && text.trim() === "") return undefined;
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 1) return undefined;
  return { text, from };
}

/** Where the revision of a save waiting for the person's choice is kept in the tab. */
export const keptAskingKey = (questionId: string) => `question-asking.${questionId}`;

/**
 * Keeps that a save of the draft started from `revision` was refused and
 * waits for the person's choice, so that a reload asks it again.
 */
export function keepAsking(keep: KeptWork, questionId: string, revision: number): void {
  keep.put(keptAskingKey(questionId), { version: VERSION_DOCUMENT, revision });
}

/** The revision of the save kept as waiting for the person's choice; undefined when none is. */
export function keptAsking(keep: KeptWork, questionId: string): number | undefined {
  const json = keep.get(keptAskingKey(questionId));
  if (typeof json !== "object" || json === null) return undefined;
  const { version, revision } = json as Record<string, unknown>;
  return version === VERSION_DOCUMENT && typeof revision === "number" ? revision : undefined;
}

/** What starts a `q` that names a draft kept in the tab. */
const KEPT = "~";
/** What starts a `q` that names the table a new question starts from. */
const START = "start.";

/** Whether an address's `q` starts a new question, and names no draft. */
export const namesStart = (q: string): boolean => q.startsWith(START);

const keptKey = (id: string) => `question-draft.${id}`;

/**
 * The text of the address's `q` for a draft: `~`, the store's scope, and
 * the id the draft is kept under in this tab (in memory and in session
 * storage, so a reload finds it). The id is made from the draft, so the
 * same draft always has the same address.
 */
export function draftAddress(keep: KeptWork, draft: QuestionDraft): string {
  const document = documentOf(draft);
  const text = JSON.stringify(document);
  const base = hashText(text);
  const scope = keep.scope();
  // Two drafts with one hash in a tab are near impossible; if they meet, the later one moves on.
  for (let attempt = 0; ; attempt++) {
    const id = attempt === 0 ? base : `${base}-${attempt}`;
    const kept = keep.get(keptKey(id));
    if (kept === undefined || JSON.stringify(kept) === text) {
      keep.put(keptKey(id), document);
      return `${KEPT}${scope}.${id}`;
    }
  }
}

/**
 * The `q` of a new question on a table or a saved question: its first
 * rows, as a table. It holds nothing of anyone's work, so it opens in any
 * tab, for anyone who may see the data. It names the table alone: whether
 * the question opens on a recent period is decided when it opens.
 */
export function startAddress(
  datasourceId: string,
  data: Pick<TableMetadata, "schema" | "name"> | { questionId: string },
): string {
  const json = JSON.stringify(
    "questionId" in data
      ? { datasourceId, questionId: data.questionId }
      : { datasourceId, schema: data.schema, table: data.name },
  );
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return START + btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A table a new question starts from. */
export interface TableStart {
  datasourceId: string;
  source: Extract<Source, { type: "table" }>;
}

/** What an address's `q` comes to. */
export type DraftRead =
  | { kind: "draft"; draft: QuestionDraft }
  /** A new question on a table, which opens once the table is read (`useOpening`). */
  | { kind: "start"; start: TableStart }
  /** A draft of this session's that this tab does not keep (any more). */
  | { kind: "missing" }
  /** A draft that cannot be read, or an address that is not one. */
  | { kind: "broken"; error: string }
  /**
   * Not this session's: a draft another session kept, or a whole draft
   * written into an address by an older release. It is not opened, and
   * nothing is said of it.
   */
  | { kind: "foreign" };

/**
 * The key a `q` of this session's names a kept draft under, for the page
 * that shows it (`useShownKept`); null for any other `q`.
 */
export function keptKeyOf(keep: KeptWork, q: string | undefined): string | null {
  if (q === undefined || !q.startsWith(KEPT)) return null;
  const dot = q.indexOf(".");
  const id = q.slice(dot + 1);
  if (dot === -1 || id === "" || q.slice(KEPT.length, dot) !== keep.scope()) return null;
  return keptKey(id);
}

/** The draft an address's `q` names, as `DraftRead` says. */
export function readDraftAddress(keep: KeptWork, q: string): DraftRead {
  if (namesStart(q)) return readStart(q.slice(START.length));
  if (!q.startsWith(KEPT)) return { kind: "foreign" };
  const dot = q.indexOf(".");
  const scope = q.slice(KEPT.length, dot);
  const id = q.slice(dot + 1);
  if (dot === -1 || scope === "" || id === "") return { kind: "foreign" };
  if (scope !== keep.scope()) return { kind: "foreign" };
  const kept = keep.get(keptKey(id));
  if (kept === undefined) return { kind: "missing" };
  const draft = readDraftDocument(kept);
  return "error" in draft ? { kind: "broken", error: draft.error } : { kind: "draft", draft };
}

function readStart(text: string): DraftRead {
  const broken: DraftRead = {
    kind: "broken",
    error: t(
      "This link does not name the data a question starts from. It may have been cut short when it was copied.",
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
  const { datasourceId, schema, table, questionId } = json as Record<string, unknown>;
  if (typeof datasourceId !== "string") return broken;
  let source: Source;
  if (typeof questionId === "string") source = { type: "question", questionId };
  else if (typeof table === "string" && (schema === null || typeof schema === "string")) {
    source = { type: "table", schema, table };
  } else return broken;
  const query = structuredQuerySchema.safeParse(newQuery(datasourceId, source));
  if (!query.success) return broken;
  return source.type === "table"
    ? { kind: "start", start: { datasourceId, source } }
    : { kind: "draft", draft: openedDraft(query.data) };
}

/** A short name for a text, from a 53-bit hash of it (cyrb53), in base 36. */
function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

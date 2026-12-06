import {
  AUTO_VISUALIZATION,
  type Question,
  type StructuredQuery,
  structuredQuerySchema,
  type Visualization,
  visualizationSchema,
} from "@novi/core";
import { sameExpr } from "@novi/query";
import type { KeptWork } from "../../app/keep.ts";
import { t } from "../../i18n/index.ts";

/**
 * A question as it is being edited: what it asks and how it is drawn. An
 * unsaved one lives in the page's address (`?q=`), so reloading, going
 * back and forward, and sharing the link all bring it back. One too large
 * for an address is kept in the browser tab, and the address names it
 * (`draftAddress`).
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

/**
 * The most a draft may take of an address, in characters. Servers and
 * proxies refuse a request whose address and headers are too long (Node's
 * default limit on headers is 16 KB, and some proxies stop at 8 KB), and
 * those count the rest of the address and the cookies too. 4,000 leaves
 * room for them; a draft that needs more is kept in the tab instead.
 */
export const DRAFT_ADDRESS_BUDGET = 4_000;

/** What starts a `q` that names a draft kept in the tab, rather than holding it. */
const KEPT = "~";

const keptKey = (id: string) => `question-draft.${id}`;

/**
 * The text of the address's `q` for a draft: the draft itself when it fits
 * the budget; otherwise the draft is kept in this tab (in memory and in
 * session storage, so a reload finds it) and `q` is `~` and the id it is
 * kept under. The id is made from the draft, so the same draft always has
 * the same address.
 */
export function draftAddress(keep: KeptWork, draft: QuestionDraft, revision?: number): string {
  const text = encodeDraft(draft, revision);
  if (text.length <= DRAFT_ADDRESS_BUDGET) return text;
  const base = hashText(text);
  // Two drafts with one hash in a tab are near impossible; if they meet, the later one moves on.
  for (let attempt = 0; ; attempt++) {
    const id = attempt === 0 ? base : `${base}-${attempt}`;
    const kept = keep.get(keptKey(id));
    if (kept === undefined || kept === text) {
      keep.put(keptKey(id), text);
      return `${KEPT}${id}`;
    }
  }
}

/**
 * The draft an address's `q` holds or names, as `decodeDraft` reads it.
 * One kept in another tab, or no longer kept, is `missing`.
 */
export function readDraftAddress(
  keep: KeptWork,
  q: string,
): (QuestionDraft & { revision?: number | undefined }) | { error: string; missing?: true } {
  if (!q.startsWith(KEPT)) return decodeDraft(q);
  const text = keep.get(keptKey(q.slice(KEPT.length)));
  if (typeof text !== "string") {
    return { error: t("This unsaved question is not here."), missing: true };
  }
  return decodeDraft(text);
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

/** The draft a saved question is, as saved. */
export function savedDraft(question: Question): QuestionDraft | null {
  return question.query.type === "structured"
    ? { query: question.query, visualization: question.visualization }
    : null;
}

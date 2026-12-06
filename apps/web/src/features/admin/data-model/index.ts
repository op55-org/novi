/**
 * The data model: what administrators say about a source's tables and
 * fields (names, descriptions, meanings, visibility, displays, keys), told
 * apart from what sync found.
 */
export { DataModelPage, DataModelSource, DataModelSourcesPage } from "./DataModelPage.tsx";
export { undoFieldChange, undoTableChange } from "./edits.ts";
export { rowEstimateText } from "./words.ts";

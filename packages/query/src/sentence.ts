import type {
  Json,
  MetadataProvider,
  QueryColumn,
  Stage,
  StructuredQuery,
  TimeUnit,
} from "@novi/core";
import { AUTOMATIC_UNIT, typeFamily } from "@novi/core";
import { automaticUnit, unitsTaken } from "./automatic.ts";
import { type Diagnostic, formatPath, pathWithin } from "./diagnostics.ts";
import {
  BLANK_MARK,
  bucketUnit,
  exprText,
  formatNumber,
  humanize,
  literalText,
  PLACEHOLDER,
  pairText,
  timeRangeText,
} from "./display.ts";
import type { Clause, PartRef } from "./edits.ts";
import { relativeText, UNIT_WORDS, unitWord } from "./functions/time.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedCall, ResolvedExpr, ResolvedQuery, ResolvedStage } from "./resolved.ts";

/**
 * The question as a sentence: "Sum of Total from Orders by Created at: Month
 * and Product → Category where Status is Paid, sorted by Sum of Total,
 * largest first". Each phrase says which part of the query it stands for and
 * what is wrong with it, so the web app can make the sentence editable part
 * by part and mark a broken phrase where it is.
 *
 * A grouping by time that leaves its unit to Novi reads "Created at:
 * Automatic", and once there is an answer says what it came to: "Created
 * at: Automatic (Month)". So does one with a name of its own, by that name.
 *
 * A broken question still reads: a missing piece is written `…` (as people
 * write a blank) and its phrase is kept, so it can be clicked and fixed.
 */

export type SentencePartKind =
  | "measure"
  | "source"
  | "join"
  | "custom"
  | "grouping"
  | "filter"
  | "sort"
  /** The columns an unsummarized stage lists, as one phrase. */
  | "fields"
  | "limit"
  /** Words between parts: "from", "by", "where", ", then". */
  | "text";

export interface SentencePart {
  kind: SentencePartKind;
  text: string;
  /**
   * The part's words in a question's name, where they differ: "Created at"
   * for a grouping whose unit follows the period shown, since the name stays
   * when the period changes.
   */
  name?: string | undefined;
  /** Where the part is in the query document; absent for joining words. */
  path?: string | undefined;
  /** The stage the phrase belongs to (0 for the source); absent for joining words. */
  stage?: number | undefined;
  /**
   * The part of a clause the phrase stands for, to pass to `replacePart`,
   * `removePart`, and `setDisplayName`. Set for measures, joins, custom
   * columns, groupings, filters, and sorts. The source, a stage's columns,
   * and a stage's limit are one per stage: their `kind` and `stage` say
   * which (`setSource`, `setFields`, `setLimit` edit them).
   */
  ref?: PartRef | undefined;
  /**
   * What is wrong with the part: the diagnostics at or under its path,
   * errors first, each with a message for the person. Empty when nothing is.
   */
  diagnostics: Diagnostic[];
  /** The worst problem's severity; absent when the part has none. */
  severity?: "error" | "warning" | undefined;
}

/** How a sentence is written, beside how its query is resolved. */
export interface SentenceOptions {
  /**
   * The report's time zone, where its days start: a filter's times are said
   * as that zone's clock reads them, and a range that starts and ends days
   * there in days, months, or years (`timeRangeText`). UTC when absent. A
   * column's name does not depend on it: it is the answer's heading too.
   */
  timeZone?: string | undefined;
  /**
   * The columns of an answer to this very question: an automatic grouping
   * then says the unit it took. Absent while there is none, or while the
   * one there is answers another question.
   */
  answer?: readonly QueryColumn[] | undefined;
}

/** The question as an ordered list of parts. */
export function sentence(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions & SentenceOptions,
): SentencePart[] {
  return sentenceOf(resolve(query, metadata, options), options);
}

/** `sentence` for a query already resolved. */
export function sentenceOf(resolved: ResolvedQuery, options: SentenceOptions = {}): SentencePart[] {
  const timeZone = options.timeZone ?? "UTC";
  const taken = unitsTaken(resolved, options.answer);
  /** The unit a grouping is cut in, where it can be said: an automatic one's once it is answered. */
  const unitOf = (stage: number, b: number): TimeUnit | undefined => {
    const expr = resolved.stages[stage]?.breakouts[b]?.expr;
    if (expr === undefined) return undefined;
    return automaticUnit(expr) === undefined ? bucketUnit(expr) : taken({ stage, index: b });
  };
  const written: SentencePart[] = [];
  const phrase = (
    kind: Exclude<SentencePartKind, "text">,
    text: string,
    path: string,
    stage: number,
    ref?: PartRef,
  ): SentencePart => ({ kind, text, path, stage, ref, diagnostics: [] });

  resolved.stages.forEach((stage, index) => {
    // A step after a summary that only filters, sorts, or limits its rows reads on from it:
    // "…, keeping months where Sum of Total is more than 1,000". Any other step starts afresh.
    const before = resolved.stages[index - 1];
    const keeps = before?.grouped === true && onlyNarrows(stage, resolved.query.stages[index]);
    // The stage is written apart, then joined to what came before (`separated`).
    const parts: SentencePart[] = [];
    const words = (text: string) => parts.push({ kind: "text", text, diagnostics: [] });
    const at = (...segments: (string | number)[]) => formatPath(["stages", index, ...segments]);
    const ref = (clause: Clause, i: number): PartRef => ({ stage: index, clause, index: i });
    // A list of columns of one's own ends with a comma when more of the step follows it.
    let pause = false;
    const resume = () => {
      if (pause) words(",");
      pause = false;
    };

    if (stage.aggregations.length > 0) {
      list(
        parts,
        stage.aggregations.map((named, a) =>
          phrase(
            "measure",
            named.displayName ?? exprText(named.expr),
            at("aggregations", a),
            index,
            ref("aggregations", a),
          ),
        ),
      );
    } else if (stage.breakouts.length > 0) {
      words("Distinct values");
    }

    if (index === 0) {
      if (stage.aggregations.length > 0 || stage.breakouts.length > 0) words("from");
      parts.push(phrase("source", sourceText(resolved), "source", 0));
    }
    stage.joins.forEach((join, j) => {
      words(joinWords(join.strategy, j === 0));
      const joined = join.columns[0]?.prefix ?? humanize(join.alias);
      const elsewhere =
        join.source.type === "table" || join.source.type === "question"
          ? join.source.datasource
          : undefined;
      parts.push(
        phrase(
          "join",
          // Another data source is named where the question reads it.
          elsewhere === undefined ? joined : `${joined} from ${elsewhere.name}`,
          join.path,
          index,
          ref("joins", j),
        ),
      );
    });
    if (stage.custom.length > 0) {
      words(", adding");
      pause = true;
      list(
        parts,
        stage.custom.map((named, c) =>
          phrase(
            "custom",
            named.displayName ?? exprText(named.expr),
            at("custom", c),
            index,
            ref("custom", c),
          ),
        ),
      );
    }
    const fields = resolved.query.stages[index]?.fields;
    if (fields !== undefined && !stage.grouped) {
      resume();
      words("showing");
      parts.push(phrase("fields", fieldsText(stage, fields.length), at("fields"), index));
    }
    if (stage.breakouts.length > 0) {
      resume();
      words("by");
      list(
        parts,
        stage.breakouts.map((named, b) => {
          const text = named.displayName ?? exprText(named.expr);
          const part = (words: string) =>
            phrase("grouping", words, at("breakouts", b), index, ref("breakouts", b));
          if (automaticUnit(named.expr) === undefined) return part(text);
          const unit = unitOf(index, b);
          const [time] = named.expr.kind === "call" ? named.expr.args : [];
          const name = named.displayName ?? (time ? exprText(time) : text);
          // Of a grouping with a name of its own too, it says that the unit is Novi's to choose.
          const automatic = `${name}: ${unitWord(AUTOMATIC_UNIT)}`;
          return {
            ...part(unit ? `${automatic} (${unitWord(unit)})` : automatic),
            name,
          };
        }),
      );
    }
    if (stage.filters.length > 0) {
      resume();
      words(keeps && before ? `, keeping ${rowsOf(before, unitOf(index - 1, 0))} where` : "where");
      list(
        parts,
        stage.filters.map((filter, f) =>
          phrase(
            "filter",
            filterText(filter, timeZone),
            at("filters", f),
            index,
            ref("filters", f),
          ),
        ),
        "and",
      );
    }
    // Implied sorts (by the groupings) are not written, so the sorts written
    // are exactly the stage's `orderBy`, in order.
    const sorts = stage.orderBy.filter((order) => !order.implied);
    if (sorts.length > 0) {
      words(", sorted by");
      list(
        parts,
        sorts.map((order, o) =>
          phrase(
            "sort",
            `${exprText(order.expr)}, ${directionText(order.expr, order.direction)}`,
            at("orderBy", o),
            index,
            ref("orderBy", o),
          ),
        ),
        "then",
      );
    }
    if (stage.limit !== undefined) {
      words(",");
      parts.push(phrase("limit", limitText(stage.limit, stage.someRows), at("limit"), index));
    }
    written.push(...separated(parts, index > 0 && !keeps));
  });
  return written.map((part) => withProblems(part, resolved.diagnostics));
}

/**
 * A stage's parts as they follow the stages before it. Words between parts
 * separate parts that say something: a stage that says nothing writes no
 * ", then", and the comma that opens a stage's first clause (", adding",
 * ", sorted by") is not written after ", then", which already separates it.
 */
function separated(parts: SentencePart[], afresh: boolean): SentencePart[] {
  if (!parts.some((part) => part.kind !== "text")) return [];
  if (!afresh) return parts;
  const [first, ...rest] = parts;
  const opening = first?.kind === "text" ? first.text.replace(/^,\s*/, "") : undefined;
  const then: SentencePart = { kind: "text", text: ", then", diagnostics: [] };
  if (first === undefined || opening === undefined) return [then, ...parts];
  return opening === "" ? [then, ...rest] : [then, { ...first, text: opening }, ...rest];
}

/**
 * A step's limit: "first 10 rows" of a step in an order, "any 10 rows" of
 * one in none (`ResolvedStage.someRows`), where which rows are taken may
 * change from one run to the next.
 */
function limitText(limit: number, some: boolean): string {
  if (limit === 1) return some ? "any row" : "first row";
  return `${some ? "any" : "first"} ${formatNumber(limit)} rows`;
}

/**
 * The words before a join: "with Products" keeps every row of the step;
 * "with matching Products", only rows that match in both; "with all
 * Products", every row of the joined data too. A second join reads "and".
 */
function joinWords(strategy: ResolvedStage["joins"][number]["strategy"], first: boolean): string {
  const lead = first ? "with" : "and";
  if (strategy === "inner") return `${lead} matching`;
  if (strategy === "full" || strategy === "right") return `${lead} all`;
  return lead;
}

/** Whether a step does nothing but filter, sort, and limit the rows it reads. */
function onlyNarrows(stage: ResolvedStage, given: Stage | undefined): boolean {
  return (
    stage.joins.length === 0 &&
    stage.custom.length === 0 &&
    stage.breakouts.length === 0 &&
    stage.aggregations.length === 0 &&
    given?.fields === undefined
  );
}

/** What the rows a summary returns are: the unit of time's ("months") of its one grouping, else rows. */
function rowsOf(stage: ResolvedStage, unit: TimeUnit | undefined): string {
  return unit && stage.breakouts.length === 1 ? UNIT_WORDS[unit].many : "rows";
}

/** A part with the diagnostics at or under its path. */
function withProblems(part: SentencePart, diagnostics: readonly Diagnostic[]): SentencePart {
  const path = part.path;
  if (path === undefined) return part;
  const found = diagnostics
    .filter((diagnostic) => pathWithin(diagnostic.path, path))
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  const worst = found[0]?.severity;
  return worst ? { ...part, diagnostics: found, severity: worst } : part;
}

/** Pushes parts joined by commas and a last word: "A, B and C". */
function list(parts: SentencePart[], items: SentencePart[], last = "and"): void {
  items.forEach((item, index) => {
    if (index > 0) {
      parts.push({
        kind: "text",
        text: index === items.length - 1 ? last : ",",
        diagnostics: [],
      });
    }
    parts.push(item);
  });
}

/** The columns a stage lists: up to three by name, more by their count. */
function fieldsText(stage: ResolvedStage, count: number): string {
  const listed = stage.outputs
    .slice(0, count)
    .map(({ expr, column }) => (expr.kind === "column" ? exprText(expr) : column.displayName));
  if (listed.length === 0) return PLACEHOLDER;
  if (listed.length > 3) return `${formatNumber(listed.length)} columns`;
  if (listed.length === 1) return listed[0] ?? PLACEHOLDER;
  return `${listed.slice(0, -1).join(", ")} and ${listed[listed.length - 1]}`;
}

function sourceText(resolved: ResolvedQuery): string {
  const source = resolved.source;
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  // A table that is gone keeps its name, so the person sees which; a question that is gone has none.
  const given = resolved.query.source;
  return given.type === "table" ? humanize(given.table) : PLACEHOLDER;
}

function directionText(expr: ResolvedExpr, direction: "asc" | "desc"): string {
  const family = expr.type === "unknown" ? "other" : typeFamily(expr.type);
  if (family === "number") return direction === "asc" ? "smallest first" : "largest first";
  if (family === "temporal") return direction === "asc" ? "oldest first" : "newest first";
  if (family === "string") return direction === "asc" ? "A to Z" : "Z to A";
  return direction === "asc" ? "ascending" : "descending";
}

/** A value in a filter, in words; a truncated time's value as its period ("March 2026"). */
function valueText(
  expr: ResolvedExpr | undefined,
  unit: TimeUnit | undefined,
  timeZone: string,
): string {
  if (expr === undefined) return PLACEHOLDER;
  if (expr.kind === "literal") {
    return literalText(expr.value, expr.as, { quote: false, unit, timeZone });
  }
  return exprText(expr, { quote: true, timeZone });
}

/**
 * How the values of a list ("is one of") are written: left out, more than
 * four are said by their count. Given, they are written out, since what is
 * said stands beside another version of itself and must show how the two
 * differ. Of a list longer than `LIST_WRITTEN`, those `isApart` says no of
 * (every version of the list has them) may be counted, never one that it
 * says yes of.
 */
export interface ListsWritten {
  isApart: (list: ResolvedCall, value: string) => boolean;
}

/** How many values of a list are written before what all versions share is counted. */
const LIST_WRITTEN = 30;

/** Whether a condition compares a column with a list of values. */
const isList = ({ fn }: ResolvedCall): boolean => fn.name === "in" || fn.name === "not-in";

/** A list's column and how it is compared: the same for the same list of two versions. */
const listKey = (list: ResolvedCall): string =>
  `${list.fn.name} ${list.args[0] ? exprText(list.args[0]) : ""}`;

/**
 * What a text could be taken for more or less than itself by, among others:
 * a comma, a quotation mark, "or", or the words that end a list folded; a
 * blank at either end, or the mark of one; a tab or a line's end; nothing at
 * all, or the word a missing value has.
 */
const UNCLEAR = /[",“”\u2423\p{Cc}]|(?:^|\s)or(?:\s|$)|^[\d,]+ more$|^\s|\s$|^(?:empty)?$/u;

/**
 * A text as one of several values: as it is, or in quotation marks where it
 * would not be clear where it begins and ends ("France, Spain" is one value).
 * There a space at an end is `␣`, and any other blank, or that mark itself,
 * its escape, so two texts that differ in one are not written alike.
 */
export const listedText = (text: string): string =>
  UNCLEAR.test(text)
    ? JSON.stringify(text)
        .replace(/[^\S ]|\u2423/g, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .replace(/(?<=^") +| +(?="$)/g, (spaces) => BLANK_MARK.repeat(spaces.length))
    : text;

const listValues = (list: ResolvedCall, timeZone: string): string[] => {
  const [subject, ...values] = list.args;
  const unit = subject ? bucketUnit(subject) : undefined;
  return values.map((value) =>
    value.kind === "literal" && value.as === undefined && typeof value.value === "string"
      ? listedText(value.value)
      : valueText(value, unit, timeZone),
  );
};

/**
 * How to write the lists of several versions of one filter, each given as
 * its conditions, so that every value not in all of them is written. A
 * version without the list at all says so by itself.
 */
export function listsApart(
  versions: readonly (readonly ResolvedExpr[])[],
  timeZone = "UTC",
): ListsWritten {
  const held = new Map<string, Set<string>[]>();
  const visit = (expr: ResolvedExpr): void => {
    if (expr.kind !== "call") return;
    if (!isList(expr)) {
      expr.args.forEach(visit);
      return;
    }
    const key = listKey(expr);
    held.set(key, [...(held.get(key) ?? []), new Set(listValues(expr, timeZone))]);
  };
  versions.flat().forEach(visit);
  return {
    isApart: (list, value) => (held.get(listKey(list)) ?? []).some((values) => !values.has(value)),
  };
}

/** The values of a list as they are written: all, or the first and those apart, and how many more. */
function writtenValues(list: ResolvedCall, values: string[], { isApart }: ListsWritten): string[] {
  if (values.length <= LIST_WRITTEN) return values;
  const written = values.filter((value, at) => at < LIST_WRITTEN || isApart(list, value));
  const more = values.length - written.length;
  return more > 0 ? [...written, `${formatNumber(more)} more`] : written;
}

/** "a, b, or c" */
function orList(values: string[]): string {
  if (values.length <= 1) return values[0] ?? PLACEHOLDER;
  return `${values.slice(0, -1).join(", ")}${values.length > 2 ? "," : ""} or ${values[values.length - 1]}`;
}

/**
 * "is in the previous 7 days"; a single day reads as the day it is: "is
 * today", "is yesterday", "is tomorrow".
 */
function relativeClause(options: Record<string, Json>): string {
  const { direction, amount, unit, includeCurrent } = options;
  if (unit === "day" && (direction === "current" || (amount === 1 && includeCurrent === false))) {
    if (direction === "current") return "is today";
    if (direction === "last") return "is yesterday";
    if (direction === "next") return "is tomorrow";
  }
  return `is in ${relativeText(options)}`;
}

/**
 * A filter in words: "Status is Paid", "Created at is in the last 12
 * months", "Created at is in January 2026" (a range of whole days, months,
 * or years in `timeZone`, the report's), "Created at is after March 5, 2026
 * at 09:30" (a time on its clock). A missing column or value is written `…`.
 * Conditions joined inside others are in brackets. `lists` writes out the
 * values of a list that a phrase says by their count.
 */
export function filterText(expr: ResolvedExpr, timeZone = "UTC", lists?: ListsWritten): string {
  if (expr.kind !== "call") return exprText(expr, { quote: false, timeZone });
  const fn = expr.fn;
  const [subject, ...rest] = expr.args;
  if (fn.name === "and" || fn.name === "or") {
    if (expr.args.length === 0) return PLACEHOLDER;
    return expr.args
      .map((arg) =>
        arg.kind === "call" && (arg.fn.name === "and" || arg.fn.name === "or")
          ? `(${filterText(arg, timeZone, lists)})`
          : filterText(arg, timeZone, lists),
      )
      .join(` ${fn.name} `);
  }
  if (fn.name === "not") {
    return `not (${subject ? filterText(subject, timeZone, lists) : PLACEHOLDER})`;
  }
  const operator = fn.operator;
  if (!operator) return exprText(expr, { quote: false, timeZone });
  const column = subject ? exprText(subject, { quote: true, timeZone }) : PLACEHOLDER;
  const unit = subject ? bucketUnit(subject) : undefined;
  const value = (arg: ResolvedExpr | undefined) => valueText(arg, unit, timeZone);
  const temporal = subject?.type === "date" || subject?.type === "datetime";
  // A truncated time "is March 2026"; a time "is on March 5, 2026".
  const equality = fn.name === "=" || fn.name === "!=";
  const label =
    temporal && !(unit && equality) ? (operator.temporalLabel ?? operator.label) : operator.label;
  const caseNote = expr.options.caseSensitive === true ? " (case sensitive)" : "";

  switch (fn.name) {
    case "time-relative":
      return `${column} ${relativeClause(expr.options)}`;
    case "time-range":
      return `${column} ${rangeText(rest[0], rest[1], timeZone)}`;
    case "in":
    case "not-in": {
      const values = listValues(expr, timeZone);
      const verb = fn.name === "in" ? "is" : "is not";
      if (values.length === 0) return `${column} ${verb} ${PLACEHOLDER}`;
      if (lists) return `${column} ${verb} ${orList(writtenValues(expr, values, lists))}`;
      return values.length > 4
        ? `${column} ${fn.name === "in" ? "is one of" : "is none of"} ${formatNumber(values.length)} values`
        : `${column} ${verb} ${orList(values)}`;
    }
  }
  if (operator.values === "none") return `${column} ${label}`;
  if (operator.values === "two") {
    const [low, high] = rest;
    const ends = pairText(low, high, { unit, timeZone }) ?? [value(low), value(high)];
    return `${column} ${label} ${ends.join(" and ")}`;
  }
  return `${column} ${label} ${value(rest[0])}${caseNote}`;
}

function rangeText(
  from: ResolvedExpr | undefined,
  to: ResolvedExpr | undefined,
  timeZone: string,
): string {
  const text = (end: ResolvedExpr | undefined) =>
    end?.kind === "literal" && typeof end.value === "string" ? end.value : undefined;
  return timeRangeText(text(from), text(to), timeZone);
}

/** A sentence as one line of text. */
export function sentenceText(parts: readonly SentencePart[]): string {
  return parts
    .map((part) => part.text)
    .join(" ")
    .replace(/\s+,/g, ",")
    .replace(/\s+/g, " ")
    .trim();
}

/** What a resolved query asks, as one line of text. */
export function resolvedSentence(resolved: ResolvedQuery, options: SentenceOptions = {}): string {
  return sentenceText(sentenceOf(resolved, options));
}

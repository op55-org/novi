import type { Expr, NamedExpr, OrderBy } from "@novi/core";
import {
  addAggregation,
  addBreakout,
  addOrderBy,
  type Diagnostic,
  groupingsFor,
  type MeasureChoice,
  measureExpr,
  measuresFor,
  type PartRef,
  partAt,
  replacePart,
  resolve,
  type ScopeEntry,
  sameExpr,
  scope,
  setLimit,
  setSource,
  underlyingColumn,
} from "@novi/query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Table2,
  TriangleAlert,
} from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, IconButton, NumberField, SegmentedControl } from "../../../ui/index.ts";
import { type Choice, ChoiceList } from "./ChoiceList.tsx";
import { columnChoices, entryOf, useSentenceEnvironment } from "./environment.tsx";

/**
 * The editors of the sentence's parts: each edits its part alone, with the
 * query library's edits, from the columns `scope` offers at its point.
 */

export interface EditorProps {
  /** The stage the part is in, or is added to. */
  stage: number;
  /** The part being changed; absent when one is being added. */
  at?: PartRef | undefined;
  close: () => void;
}

/** What is wrong with a part, in the words the query library gives, errors first. */
export function Problems({ diagnostics }: { diagnostics: readonly Diagnostic[] }) {
  if (diagnostics.length === 0) return null;
  return (
    <ul className="question-problems" aria-label={t("Problems")}>
      {diagnostics.map((diagnostic, index) => (
        <li key={`${diagnostic.path}-${index}`} data-severity={diagnostic.severity}>
          {diagnostic.severity === "error" ? (
            <CircleAlert aria-hidden />
          ) : (
            <TriangleAlert aria-hidden />
          )}
          <span>
            <span className="visually-hidden">
              {diagnostic.severity === "error" ? t("Error:") : t("Warning:")}{" "}
            </span>
            {diagnostic.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The top of a second step: what was chosen, and the way back. */
export function StepHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="question-step">
      <IconButton
        size="compact"
        variant="quiet"
        label={t("Back")}
        icon={<ChevronLeft />}
        onClick={onBack}
      />
      <span className="question-step__title">{title}</span>
    </div>
  );
}

const asExpr = (ref: ScopeEntry["ref"]): Expr | undefined =>
  ref.type === "output" ? undefined : ref;

// -- Measures -----------------------------------------------------------------

/**
 * A measure: "Count of rows", or a summary and then the column it
 * summarizes. Two choices make "Sum of Total".
 */
export function MeasureEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "aggregations", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const currentCall = current?.expr.type === "call" ? current.expr : undefined;
  const [summary, setSummary] = useState<MeasureChoice | null>(null);
  const supports = env.metadata.supports;
  const measures = useMemo(() => measuresFor(undefined, { supports }), [supports]);

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr }, env.context)
        : addAggregation(query, stage, expr, env.context),
    );
    close();
  };

  if (summary === null) {
    const choices: Choice[] = measures.map((measure) => ({
      id: measure.fn,
      label: measure.displayName,
      selected:
        currentCall?.fn === measure.fn &&
        (measure.needsColumn ? currentCall.args.length > 0 : currentCall.args.length === 0),
      end: measure.needsColumn ? <ChevronRight aria-hidden /> : undefined,
    }));
    return (
      <ChoiceList
        choices={choices}
        label={t("Summaries")}
        searchLabel={t("Search summaries")}
        onChoose={(choice) => {
          const measure = measures.find((candidate) => candidate.fn === choice.id);
          if (!measure) return;
          if (measure.needsColumn) setSummary(measure);
          else commit(measureExpr(measure));
        }}
      />
    );
  }

  const fits = (entry: ScopeEntry) =>
    measuresFor(entry.baseType, { supports }).some((measure) => measure.fn === summary.fn);
  const choices = columnChoices(groups, {
    include: (entry) => entry.ref.type !== "output" && fits(entry),
    selected: (entry) => currentCall?.fn === summary.fn && sameExpr(currentCall.args[0], entry.ref),
  });
  return (
    <>
      <StepHeader
        title={t("{summary} of…", { summary: summary.displayName })}
        onBack={() => setSummary(null)}
      />
      <ChoiceList
        key={summary.fn}
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        emptyText={t("No column here can be summarized this way.")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          const ref = entry ? asExpr(entry.ref) : undefined;
          if (ref) commit(measureExpr(summary, ref));
        }}
      />
    </>
  );
}

// -- Groupings ------------------------------------------------------------------

/**
 * A grouping: a column, and for a time its unit (a sensible one first) or
 * for a number its bins. Columns are listed by where they come from,
 * through the source's keys too.
 */
export function GroupingEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "breakouts", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const currentColumn = useMemo(() => {
    if (!at) return undefined;
    const resolved = resolve(env.query, env.metadata.provider, env.context).stages[at.stage]
      ?.breakouts[at.index];
    const column = resolved ? underlyingColumn(resolved.expr) : undefined;
    if (!column) return undefined;
    for (const group of groups) {
      const found = group.columns.find((entry) => sameExpr(entry.ref, column.ref));
      if (found) return found;
    }
    return undefined;
  }, [at, env.query, env.metadata, groups]);

  const choicesFor = (entry: ScopeEntry) => {
    const ref = asExpr(entry.ref);
    if (!ref) return [];
    const field = entry.field ? env.metadata.field(entry.field) : undefined;
    return groupingsFor(
      {
        ref,
        baseType: entry.baseType,
        semanticType: entry.semanticType,
        fingerprint: field?.fingerprint,
      },
      { supports: env.metadata.supports },
    );
  };
  const [column, setColumn] = useState<ScopeEntry | null>(() =>
    currentColumn && choicesFor(currentColumn).length > 1 ? currentColumn : null,
  );

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr }, env.context)
        : addBreakout(query, stage, expr, env.context),
    );
    close();
  };

  if (column === null) {
    const choices = columnChoices(groups, {
      include: (entry) => entry.ref.type !== "output",
      selected: (entry) => currentColumn !== undefined && sameExpr(entry.ref, currentColumn.ref),
      end: (entry) => {
        const options = choicesFor(entry);
        if (options.length < 2) return undefined;
        // A time says the unit it will take; a number only that more choices follow.
        const preferred = options.find((option) => option.preferred);
        return (
          <>
            {preferred?.kind === "time" ? preferred.label : null}
            <ChevronRight aria-hidden />
          </>
        );
      },
    });
    return (
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (!entry) return;
          const options = choicesFor(entry);
          if (options.length > 1) setColumn(entry);
          else if (options[0]) commit(options[0].expr);
        }}
      />
    );
  }

  const options = choicesFor(column);
  const preferred = options.findIndex((option) => option.preferred);
  const choices: Choice[] = options.map((option, index) => ({
    id: String(index),
    label: option.label,
    description: option.preferred ? t("Suggested") : undefined,
    selected: current !== undefined && sameExpr(current.expr, option.expr),
  }));
  return (
    <>
      <StepHeader title={column.label} onBack={() => setColumn(null)} />
      <ChoiceList
        choices={choices}
        label={t("Group by")}
        searchLabel={t("Search")}
        initialId={choices.find((choice) => choice.selected)?.id ?? String(Math.max(preferred, 0))}
        onChoose={(choice) => {
          const option = options[Number(choice.id)];
          if (option) commit(option.expr);
        }}
      />
    </>
  );
}

// -- Sorts ----------------------------------------------------------------------

/** A sort: a column (a grouping or summary, when the step summarizes), and a direction. */
export function SortEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "orderBy", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as OrderBy | undefined) : undefined;
  const summarized = groups.some((group) => group.kind === "output");
  const [direction, setDirection] = useState<"asc" | "desc">(
    current?.direction ?? (summarized ? "desc" : "asc"),
  );

  const commit = (by: OrderBy["by"], dir: "asc" | "desc") => {
    env.apply((query) =>
      at
        ? replacePart(query, at, { by, direction: dir }, env.context)
        : addOrderBy(query, stage, by, dir, env.context),
    );
    close();
  };

  const choices = columnChoices(groups, {
    selected: (entry) => current !== undefined && sameExpr(current.by, entry.ref),
  });
  return (
    <>
      <SegmentedControl
        className="question-sort__direction"
        label={t("Direction")}
        size="compact"
        value={direction}
        onValueChange={(value) => {
          const next = value === "desc" ? "desc" : "asc";
          setDirection(next);
          if (current) commit(current.by, next);
        }}
        options={[
          { value: "asc", label: t("Ascending"), icon: <ArrowUpNarrowWide aria-hidden /> },
          { value: "desc", label: t("Descending"), icon: <ArrowDownWideNarrow aria-hidden /> },
        ]}
      />
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (entry) commit(entry.ref, direction);
        }}
      />
    </>
  );
}

// -- The limit --------------------------------------------------------------------

const LIMITS = [10, 100, 1000];

/** How many rows the question returns, at most. */
export function LimitEditor({ stage, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const current = env.query.stages[stage]?.limit;
  const [value, setValue] = useState<number | null>(current ?? 10);
  const commit = (limit: number) => {
    env.apply((query) => setLimit(query, stage, limit));
    close();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value !== null && value >= 1) commit(value);
  };
  return (
    <form className="question-limit" onSubmit={submit}>
      <div className="question-limit__presets">
        {LIMITS.map((limit) => (
          <Button
            key={limit}
            size="compact"
            variant={current === limit ? "secondary" : "quiet"}
            aria-pressed={current === limit}
            onClick={() => commit(limit)}
          >
            {t("First {count} rows", { count: limit })}
          </Button>
        ))}
      </div>
      <div className="question-limit__custom">
        <NumberField
          aria-label={t("Number of rows")}
          size="compact"
          value={value}
          onValueChange={setValue}
          min={1}
          max={1_000_000}
          integer
          autoFocus
        />
        <Button
          type="submit"
          variant="primary"
          size="compact"
          disabled={value === null || value < 1}
        >
          {current === undefined ? t("Add limit") : t("Update limit")}
        </Button>
      </div>
    </form>
  );
}

// -- The source -------------------------------------------------------------------

/** The table the question reads: another of the data source's, or other data altogether. */
export function SourceEditor({ close }: { close: () => void }) {
  const env = useSentenceEnvironment();
  const navigate = useNavigate();
  const source = env.query.source;
  const choices: Choice[] = env.metadata.tables
    .filter((table) => table.visible && table.access.level === "query")
    .map((table) => ({
      id: JSON.stringify([table.schema, table.name]),
      label: table.displayName,
      description: table.description ?? undefined,
      keywords: `${table.schema ?? ""} ${table.name}`,
      icon: <Table2 aria-hidden />,
      selected:
        source.type === "table" && source.schema === table.schema && source.table === table.name,
    }));
  return (
    <>
      <ChoiceList
        choices={choices}
        label={t("Tables")}
        searchLabel={t("Search tables")}
        onChoose={(choice) => {
          const table = env.metadata.tables.find(
            (candidate) => JSON.stringify([candidate.schema, candidate.name]) === choice.id,
          );
          if (!table) return;
          env.apply((query) =>
            setSource(
              query,
              { type: "table", schema: table.schema, table: table.name },
              env.context,
            ),
          );
          close();
        }}
      />
      <div className="question-editor__aside">
        <Button
          size="compact"
          variant="quiet"
          onClick={() => {
            close();
            void navigate({ to: "/question/new", search: {} });
          }}
        >
          {t("Start over with other data")}
        </Button>
      </div>
    </>
  );
}

/** A part this page reads but does not edit yet (a join, a custom column, the listed columns). */
export function ReadOnlyPart({ text, removable }: { text: string; removable: boolean }) {
  return (
    <p className="question-editor__note">
      {removable
        ? t("“{part}” cannot be changed here yet. It can be removed.", { part: text })
        : t("“{part}” cannot be changed here yet.", { part: text })}
    </p>
  );
}

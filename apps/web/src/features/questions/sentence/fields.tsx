import type { ColumnExpr, CustomExpr, StructuredQuery } from "@novi/core";
import {
  addStage,
  type ResolvedExpr,
  resolve,
  type ScopeEntry,
  sameExpr,
  scope,
  setFields,
  useDefaultFields,
} from "@novi/query";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, Checkbox, IconButton } from "../../../ui/index.ts";
import type { EditorProps } from "./editors.tsx";
import {
  columnId,
  type SentenceEnvironment,
  SentenceEnvironmentProvider,
  useSentenceEnvironment,
} from "./environment.tsx";
import { FilterEditor } from "./FilterEditor.tsx";

/**
 * Which columns a question that does not summarize shows, and in what
 * order: every column of its data, of the data joined to it, and one
 * foreign key away, to tick and move. All of its own data's columns stays
 * the default, and adds nothing to the sentence; a column of one's own is
 * always shown, wherever it is put.
 */

type Field = ColumnExpr | CustomExpr;

/** The columns a stage returns, as references, in order. */
function returned(
  query: StructuredQuery,
  stage: number,
  context: SentenceEnvironment["context"],
): Field[] {
  const outputs = resolve(query, context.metadata, context).stages[stage]?.outputs ?? [];
  return outputs.flatMap((output): Field[] => {
    const expr: ResolvedExpr = output.expr;
    if (expr.kind === "column") return [expr.column.ref];
    if (expr.kind === "custom") return [{ type: "custom", name: expr.name }];
    return [];
  });
}

interface Row {
  entry: ScopeEntry;
  shown: boolean;
}

export function FieldsEditor({ stage, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const entries = useMemo(
    () =>
      scope(env.query, stage, "fields", env.metadata.provider, env.context).flatMap((group) =>
        group.columns.filter((entry) => entry.ref.type !== "output"),
      ),
    [env.query, stage, env.metadata, env.context],
  );
  const defaults = useMemo(
    () => returned(useDefaultFields(env.query, stage, env.context).query, stage, env.context),
    [env.query, stage, env.context],
  );
  const [rows, setRows] = useState<Row[]>(() => {
    const now = returned(env.query, stage, env.context);
    const first = now.flatMap((ref) => {
      const entry = entries.find((candidate) => sameExpr(candidate.ref, ref));
      return entry ? [{ entry, shown: true }] : [];
    });
    const rest = entries
      .filter((entry) => !now.some((ref) => sameExpr(ref, entry.ref)))
      .map((entry) => ({ entry, shown: false }));
    return [...first, ...rest];
  });
  const [problem, setProblem] = useState<string | undefined>();

  const move = (index: number, by: -1 | 1) => {
    const to = index + by;
    if (to < 0 || to >= rows.length) return;
    const next = rows.slice();
    const [row] = next.splice(index, 1);
    if (row) next.splice(to, 0, row);
    setRows(next);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const chosen = rows.filter((row) => row.shown).map((row) => row.entry.ref as Field);
    // The default columns in their order are the default: the stage lists none.
    const all =
      chosen.length === defaults.length &&
      chosen.every((ref, index) => sameExpr(ref, defaults[index]));
    const edit = (query: StructuredQuery) =>
      all
        ? useDefaultFields(query, stage, env.context)
        : setFields(query, stage, chosen, env.context);
    const result = edit(env.query);
    if (result.refused !== undefined) {
      setProblem(result.refused);
      return;
    }
    env.apply(edit);
    close();
  };

  return (
    <form className="question-fields" onSubmit={submit} noValidate>
      <ul className="question-fields__list" aria-label={t("Columns")}>
        {rows.map((row, index) => {
          const own = row.entry.ref.type === "custom";
          return (
            <li key={columnId(row.entry)} className="question-fields__row">
              <Checkbox
                checked={row.shown || own}
                disabled={own}
                onCheckedChange={(on) => {
                  setProblem(undefined);
                  setRows(rows.map((each, i) => (i === index ? { ...each, shown: on } : each)));
                }}
              >
                {row.entry.label}
              </Checkbox>
              <span className="question-fields__moves">
                <IconButton
                  size="compact"
                  variant="quiet"
                  label={t("Move {column} up", { column: row.entry.label })}
                  icon={<ArrowUp />}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                />
                <IconButton
                  size="compact"
                  variant="quiet"
                  label={t("Move {column} down", { column: row.entry.label })}
                  icon={<ArrowDown />}
                  disabled={index === rows.length - 1}
                  onClick={() => move(index, 1)}
                />
              </span>
            </li>
          );
        })}
      </ul>
      {problem ? (
        <p className="question-filter__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="question-fields__actions">
        <Button
          size="compact"
          variant="quiet"
          onClick={() => {
            env.apply((query) => useDefaultFields(query, stage, env.context));
            close();
          }}
        >
          {t("All columns")}
        </Button>
        <Button type="submit" variant="primary" size="compact">
          {t("Show these columns")}
        </Button>
      </div>
    </form>
  );
}

/**
 * A filter on a summary's result: a filter of the step after it, which is
 * added with the filter when the question has none. The person never
 * hears of steps.
 */
export function ResultFilterEditor({ close }: { close: () => void }) {
  const env = useSentenceEnvironment();
  const staged = useMemo<SentenceEnvironment>(() => {
    const withStep = (query: StructuredQuery) =>
      query.stages.length > 1 ? query : addStage(query).query;
    return {
      ...env,
      query: withStep(env.query),
      apply: (edit) =>
        env.apply((query) => {
          const result = edit(withStep(query));
          return result.refused !== undefined ? { ...result, query } : result;
        }),
    };
  }, [env]);
  return (
    <SentenceEnvironmentProvider value={staged}>
      <FilterEditor stage={1} close={close} />
    </SentenceEnvironmentProvider>
  );
}

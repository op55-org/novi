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
import { type FormEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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

/** Where a move finds a row's buttons: the row's id, and the way the button moves it. */
const moveKey = (id: string, by: -1 | 1) => `${by}:${id}`;

/**
 * One column: whether it is shown, and moving it. A question can offer
 * hundreds, so a row is drawn again only when it changes, not when
 * another is ticked or moved.
 */
const FieldRow = memo(function FieldRow({
  row,
  first,
  last,
  onShow,
  onMove,
  keepButton,
}: {
  row: Row;
  first: boolean;
  last: boolean;
  onShow: (row: Row, shown: boolean) => void;
  onMove: (row: Row, by: -1 | 1) => void;
  keepButton: (id: string, by: -1 | 1, element: HTMLButtonElement | null) => void;
}) {
  const own = row.entry.ref.type === "custom";
  const id = columnId(row.entry);
  return (
    <li className="question-fields__row">
      <Checkbox
        checked={row.shown || own}
        disabled={own}
        onCheckedChange={(shown) => onShow(row, shown)}
      >
        {row.entry.label}
      </Checkbox>
      <span className="question-fields__moves">
        <IconButton
          size="compact"
          variant="quiet"
          ref={(element) => keepButton(id, -1, element)}
          label={t("Move {column} up", { column: row.entry.label })}
          icon={<ArrowUp />}
          disabled={first}
          onClick={() => onMove(row, -1)}
        />
        <IconButton
          size="compact"
          variant="quiet"
          ref={(element) => keepButton(id, 1, element)}
          label={t("Move {column} down", { column: row.entry.label })}
          icon={<ArrowDown />}
          disabled={last}
          onClick={() => onMove(row, 1)}
        />
      </span>
    </li>
  );
});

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

  // Each row's buttons that move it, by the row's id and the way they move it.
  const moves = useRef(new Map<string, HTMLButtonElement>());
  // The row just moved: focus stays with it, on the button pressed, or on its other one once
  // the row is at the end the pressed one moves it towards and that button is disabled.
  const moved = useRef<{ id: string; by: -1 | 1 } | null>(null);
  useEffect(() => {
    const last = moved.current;
    if (!last) return;
    moved.current = null;
    const at = rows.findIndex((row) => columnId(row.entry) === last.id);
    const end = last.by === -1 ? at === 0 : at === rows.length - 1;
    moves.current.get(moveKey(last.id, end ? (-last.by as -1 | 1) : last.by))?.focus();
  }, [rows]);

  // What a row does is one function for all of them, over the rows as they are when it is done,
  // so a row is drawn again only when it changes.
  const latest = useRef(rows);
  latest.current = rows;
  const move = useCallback((row: Row, by: -1 | 1) => {
    const next = latest.current.slice();
    const index = next.indexOf(row);
    const to = index + by;
    if (index < 0 || to < 0 || to >= next.length) return;
    next.splice(index, 1);
    next.splice(to, 0, row);
    moved.current = { id: columnId(row.entry), by };
    setRows(next);
  }, []);
  const show = useCallback((row: Row, shown: boolean) => {
    setProblem(undefined);
    setRows(latest.current.map((each) => (each === row ? { ...each, shown } : each)));
  }, []);

  /** Keeps a row's move button where a move can find it again. */
  const keepButton = useCallback((id: string, by: -1 | 1, element: HTMLButtonElement | null) => {
    if (element) moves.current.set(moveKey(id, by), element);
    else moves.current.delete(moveKey(id, by));
  }, []);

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
        {rows.map((row, index) => (
          <FieldRow
            key={columnId(row.entry)}
            row={row}
            first={index === 0}
            last={index === rows.length - 1}
            onShow={show}
            onMove={move}
            keepButton={keepButton}
          />
        ))}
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
      apply: (edit, signal) =>
        env.apply((query, context) => {
          const result = edit(withStep(query), context);
          return result.refused !== undefined ? { ...result, query } : result;
        }, signal),
    };
  }, [env]);
  return (
    <SentenceEnvironmentProvider value={staged}>
      <FilterEditor stage={1} close={close} />
    </SentenceEnvironmentProvider>
  );
}

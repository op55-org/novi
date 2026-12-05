import type { Expr } from "@novi/core";
import {
  addFilter,
  operatorsFor,
  readFilter,
  replacePart,
  type ScopeEntry,
  sameExpr,
  scope,
} from "@novi/query";
import { useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { ColumnFilterEditor, fieldValuesSource } from "../../filters/index.ts";
import { ChoiceList } from "./ChoiceList.tsx";
import { type EditorProps, StepHeader } from "./editors.tsx";
import { columnChoices, entryOf, useSentenceEnvironment } from "./environment.tsx";

/**
 * A filter: a column, then the editor for its type. Operators are the ones
 * `operatorsFor` offers for the type; each needs the editor it names, and
 * the filter is built and read back with `buildFilter` and `readFilter`,
 * so this page never decides what an operator means.
 */
export function FilterEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "filters", env.metadata.provider),
    [env.query, stage, env.metadata],
  );
  const reading = useMemo(
    () => (at ? readFilter(env.query, at, env.metadata.provider) : undefined),
    [at, env.query, env.metadata],
  );
  const readColumn =
    reading?.kind === "operator"
      ? groups
          .flatMap((group) => group.columns)
          .find((entry) => sameExpr(entry.ref, reading.column.ref))
      : undefined;
  const [column, setColumn] = useState<ScopeEntry | null>(readColumn ?? null);

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at ? replacePart(query, at, expr, env.context) : addFilter(query, stage, expr, env.context),
    );
    close();
  };

  if (reading?.kind === "custom") {
    return (
      <p className="question-editor__note">
        {t("This filter cannot be changed here yet. It can be removed.")}
      </p>
    );
  }

  if (column === null) {
    const choices = columnChoices(groups, {
      include: (entry) => entry.ref.type !== "output" && operatorsFor(entry.baseType).length > 0,
    });
    return (
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (entry) setColumn(entry);
        }}
      />
    );
  }

  return (
    <>
      <StepHeader title={column.label} onBack={() => setColumn(null)} />
      <ColumnFilterEditor
        key={JSON.stringify(column.ref)}
        column={column}
        reading={readColumn === column && reading?.kind === "operator" ? reading : undefined}
        valuesSource={fieldValuesSource(
          column.field ? env.metadata.field(column.field) : undefined,
        )}
        applyLabel={at ? t("Update filter") : t("Add filter")}
        onApply={commit}
      />
    </>
  );
}

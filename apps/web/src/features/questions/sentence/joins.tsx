import { type Join, type JoinSource, lit, type StructuredQuery } from "@novi/core";
import {
  addJoin,
  compatible,
  type EditContext,
  type JoinPair,
  type JoinSides,
  joinCondition,
  joinPairs,
  joinSides,
  pairsCondition,
  partAt,
  pathWithin,
  replacePart,
  resolve,
  type ScopeEntry,
  sameExpr,
} from "@novi/query";
import { Plus, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useAttempts } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Combobox,
  type ComboboxOption,
  IconButton,
  Link,
  RadioGroup,
} from "../../../ui/index.ts";
import { DataList, type DataListSource, type DataOption } from "../DataList.tsx";
import { useDatasources } from "../metadata.ts";
import { useReadQuestion } from "../sources.ts";
import { buildsQuestions } from "../start.ts";
import { type EditorProps, Problems, StepHeader } from "./editors.tsx";
import { ColumnIcon, columnId, useSentenceEnvironment } from "./environment.tsx";

/**
 * Data from another table: a table or a saved question of the question's
 * data source, or of another the person may build on, matched on a pair of
 * columns. Where one foreign key links them, the pair is that key's and is
 * added at once; where none does (and none links two data sources), the
 * person pairs a column of each, offered by type. Which rows are kept is
 * asked in words. What the query library says of the join (that it repeats
 * rows the summaries count) is shown as it is given, before it is added too.
 */

type Strategy = Join["strategy"];

/** A pair being chosen: either column may not be chosen yet. */
interface PendingPair {
  left?: ScopeEntry | undefined;
  right?: ScopeEntry | undefined;
}

const complete = (pairs: readonly PendingPair[]): JoinPair[] | undefined => {
  const done: JoinPair[] = [];
  for (const pair of pairs) {
    if (!pair.left || !pair.right) return undefined;
    if (pair.left.ref.type !== "column" || pair.right.ref.type !== "column") return undefined;
    if (!compatible(pair.left.baseType, pair.right.baseType)) return undefined;
    done.push({ left: pair.left.ref, right: pair.right.ref });
  }
  return done.length > 0 ? done : undefined;
};

/** Where the join editor is. */
type Step =
  | { kind: "data" }
  | { kind: "run-first"; name: string; questionId: string }
  | { kind: "pair"; source: JoinSource; context: EditContext }
  /** Added through a key: the new join, by its alias, as it is now edited. */
  | { kind: "added"; alias: string };

/** Data from another table: added from the sentence's Add, or changed from its phrase. */
export function JoinEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const datasources = useDatasources();
  // The question's own data source first, then the others the person may build on, each headed.
  const ownId = env.query.datasourceId;
  const ownName = env.metadata.datasource?.name ?? "";
  const sources = useMemo<DataListSource[]>(
    () => [
      { id: ownId, name: ownName },
      ...(datasources.data?.datasources ?? [])
        .filter((source) => source.id !== ownId && buildsQuestions(source))
        .map((source) => ({ id: source.id, name: source.name })),
    ],
    [datasources.data, ownId, ownName],
  );
  const readQuestion = useReadQuestion();
  const attempts = useAttempts();
  const [step, setStep] = useState<Step>({ kind: "data" });
  const [problem, setProblem] = useState<string | undefined>();
  // The choice being opened: its tables are read before anything is added.
  const [working, setWorking] = useState<DataOption | undefined>();

  if (at) return <ChangeJoin stage={stage} index={at.index} />;
  if (step.kind === "added") {
    const index = env.query.stages[stage]?.joins?.findIndex((join) => join.alias === step.alias);
    return index === undefined || index < 0 ? null : (
      <>
        <ChangeJoin stage={stage} index={index} />
        <div className="question-filter__actions">
          <Button variant="primary" size="compact" onClick={close}>
            {t("Done")}
          </Button>
        </div>
      </>
    );
  }
  if (step.kind === "run-first") {
    return (
      <>
        <StepHeader title={step.name} onBack={() => setStep({ kind: "data" })} />
        <p className="question-editor__note">
          {t(
            "“{name}” is written in SQL and has not been run since its SQL changed. Run it, then choose it here.",
            { name: step.name },
          )}
        </p>
        <Link to="/question/$id" params={{ id: step.questionId }}>
          {t("Open “{name}”", { name: step.name })}
        </Link>
      </>
    );
  }
  if (step.kind === "pair") {
    return (
      <PairNewJoin
        stage={stage}
        source={step.source}
        context={step.context}
        onBack={() => setStep({ kind: "data" })}
        onAdded={close}
      />
    );
  }

  const choose = async (option: DataOption) => {
    if (option.kind === "question" && !option.question.columnsKnown) {
      setStep({ kind: "run-first", name: option.question.name, questionId: option.question.id });
      return;
    }
    const attempt = attempts.start();
    setProblem(undefined);
    setWorking(option);
    const name = option.kind === "table" ? option.table.name : option.question.name;
    try {
      let source: JoinSource;
      if (option.kind === "question") {
        await readQuestion(option.question.id);
        source = { type: "question", questionId: option.question.id };
      } else {
        const table = {
          type: "table" as const,
          schema: option.table.schema,
          table: option.table.name,
        };
        // A table names its data source only where it is not the question's.
        source =
          option.datasourceId === ownId ? table : { ...table, datasourceId: option.datasourceId };
      }
      if (!attempt.current()) return;
      // Whether a key links the data is known once the question that joins it is read.
      const probe = addJoin(
        env.query,
        stage,
        { source, strategy: "left", on: () => lit(true) },
        env.context,
      );
      const context = await env.prepare(probe.query, attempt.signal);
      if (!attempt.current()) return;
      // Through a foreign key, the pair is the key's: it is added at once, keeping every row.
      if (joinCondition(env.query, stage, source, context)) {
        const result = await env.apply(
          (query, given) => addJoin(query, stage, { source, strategy: "left" }, given),
          attempt.signal,
        );
        if (!attempt.current() || result === undefined) return;
        setWorking(undefined);
        if (result.refused !== undefined) setProblem(result.refused);
        else if (result.name) setStep({ kind: "added", alias: result.name });
        return;
      }
      setWorking(undefined);
      setStep({ kind: "pair", source, context });
    } catch {
      if (!attempt.current()) return;
      setWorking(undefined);
      setProblem(t("Novi could not read “{name}”. Try again.", { name }));
    }
  };

  return (
    <>
      <DataList
        sources={sources}
        working={working}
        emptyText={t("No table or saved question matches.")}
        onChoose={(option) => void choose(option)}
      />
      {problem ? (
        <p className="question-filter__error" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}

/** The rows a join keeps, in words, among the strategies the data source's engine has. */
function RowsKept({
  strategy,
  left,
  joined,
  onChange,
}: {
  strategy: Strategy;
  left: string;
  joined: string;
  onChange: (strategy: Strategy) => void;
}) {
  const env = useSentenceEnvironment();
  const has = (candidate: Strategy) =>
    env.metadata.datasource?.joinStrategies?.includes(candidate) ?? candidate !== "full";
  const options: { value: Strategy; label: string }[] = [
    { value: "left", label: t("Every row of {table}", { table: left }) },
    { value: "inner", label: t("Only rows that match in both") },
  ];
  if (has("full") || strategy === "full") {
    options.push({ value: "full", label: t("Every row of both") });
  }
  if (strategy === "right") {
    options.push({ value: "right", label: t("Every row of {table}", { table: joined }) });
  }
  return (
    <RadioGroup
      legend={t("Rows to keep")}
      value={strategy}
      onValueChange={(value) => onChange(value as Strategy)}
      options={options.filter((option) => option.value === strategy || has(option.value))}
    />
  );
}

/** The name of what the step reads at a join: its first group, the step's input. */
const leftName = (sides: JoinSides): string => sides.left[0]?.displayName ?? t("This step");

/** What the query library says of the last join of a step in `query`: its warnings and errors. */
function lastJoinProblems(query: StructuredQuery, stage: number, context: EditContext) {
  const resolved = resolve(query, context.metadata, context);
  const join = resolved.stages[stage]?.joins.at(-1);
  if (!join) return [];
  return resolved.diagnostics.filter((diagnostic) => pathWithin(diagnostic.path, join.path));
}

/** Pairs of columns, a column of each side in each, the right offered by the left's type. */
function PairsFields({
  sides,
  pairs,
  onChange,
}: {
  sides: JoinSides;
  pairs: readonly PendingPair[];
  onChange: (pairs: PendingPair[]) => void;
}) {
  const left = leftName(sides);
  const leftEntries = useMemo(
    () =>
      sides.left.flatMap((group) =>
        group.columns
          .filter((entry) => entry.ref.type === "column")
          .filter((entry) =>
            sides.right.some((other) => compatible(entry.baseType, other.baseType)),
          )
          .map((entry) => ({ entry, group: group.displayName })),
      ),
    [sides],
  );
  const option = (entry: ScopeEntry, group?: string): ComboboxOption => ({
    value: columnId(entry),
    label: entry.displayName,
    group,
    keywords: `${entry.name} ${entry.label}`,
    icon: <ColumnIcon baseType={entry.baseType} semanticType={entry.semanticType} />,
  });
  const set = (index: number, change: PendingPair) =>
    onChange(pairs.map((pair, i) => (i === index ? { ...pair, ...change } : pair)));

  return (
    <fieldset className="question-join__pairs">
      <legend className="question-filter__heading">{t("Matched on")}</legend>
      {pairs.map((pair, index) => {
        const rights = sides.right.filter(
          (entry) => !pair.left || compatible(pair.left.baseType, entry.baseType),
        );
        return (
          <div className="question-join__pair" key={index}>
            <Combobox
              size="compact"
              aria-label={t("Column of {table}", { table: left })}
              placeholder={t("Column of {table}", { table: left })}
              searchLabel={t("Search columns")}
              value={pair.left ? columnId(pair.left) : null}
              options={leftEntries.map(({ entry, group }) => option(entry, group))}
              onValueChange={(value) => {
                const entry = leftEntries.find((each) => columnId(each.entry) === value)?.entry;
                // A column of the joined data that no longer fits the new type is cleared.
                const keep =
                  entry && pair.right && compatible(entry.baseType, pair.right.baseType)
                    ? pair.right
                    : undefined;
                set(index, { left: entry, right: keep });
              }}
            />
            <span aria-hidden>=</span>
            <Combobox
              size="compact"
              aria-label={t("Column of {table}", { table: sides.joined })}
              placeholder={t("Column of {table}", { table: sides.joined })}
              searchLabel={t("Search columns")}
              value={pair.right ? columnId(pair.right) : null}
              options={rights.map((entry) => option(entry))}
              emptyText={t("No column of {table} fits.", { table: sides.joined })}
              onValueChange={(value) =>
                set(index, { right: rights.find((entry) => columnId(entry) === value) })
              }
            />
            {pairs.length > 1 ? (
              <IconButton
                size="compact"
                variant="quiet"
                label={t("Remove this pair")}
                icon={<X />}
                onClick={() => onChange(pairs.filter((_, i) => i !== index))}
              />
            ) : null}
          </div>
        );
      })}
      {complete(pairs) ? (
        <Button
          size="compact"
          variant="quiet"
          icon={<Plus />}
          onClick={() => onChange([...pairs, {}])}
        >
          {t("Another pair of columns")}
        </Button>
      ) : null}
    </fieldset>
  );
}

/** Pairing the columns of a join no key links, then adding it. */
function PairNewJoin({
  stage,
  source,
  context,
  onBack,
  onAdded,
}: {
  stage: number;
  source: JoinSource;
  context: EditContext;
  onBack: () => void;
  onAdded: () => void;
}) {
  const env = useSentenceEnvironment();
  const sides = useMemo(
    () => joinSides(env.query, stage, { source }, context),
    [env.query, stage, source, context],
  );
  const [pairs, setPairs] = useState<PendingPair[]>([{}]);
  const [strategy, setStrategy] = useState<Strategy>("left");
  const [problem, setProblem] = useState<string | undefined>();
  const attempts = useAttempts();
  const [adding, setAdding] = useState(false);
  if (!sides) {
    return (
      <>
        <StepHeader title={t("Data from another table")} onBack={onBack} />
        <p className="question-editor__note">{t("This data cannot be joined here.")}</p>
      </>
    );
  }
  const done = complete(pairs);
  const edit = done
    ? (query: typeof env.query) =>
        addJoin(query, stage, { source, strategy, on: () => pairsCondition(done) }, context)
    : undefined;
  const trial = edit?.(env.query);
  const said =
    trial !== undefined && trial.refused === undefined
      ? lastJoinProblems(trial.query, stage, context)
      : [];

  return (
    <form
      className="question-join"
      onSubmit={(event) => {
        event.preventDefault();
        if (!edit || !trial) {
          setProblem(t("Choose a column of each whose values must match."));
          return;
        }
        if (trial.refused !== undefined) {
          setProblem(trial.refused);
          return;
        }
        if (adding) return;
        const attempt = attempts.start();
        setAdding(true);
        env.apply(edit, attempt.signal).then(
          (result) => {
            if (!attempt.current() || result === undefined) return;
            setAdding(false);
            if (result.refused !== undefined) setProblem(result.refused);
            else onAdded();
          },
          () => {
            if (!attempt.current()) return;
            setAdding(false);
            setProblem(t("Novi could not read “{name}”. Try again.", { name: sides.joined }));
          },
        );
      }}
      noValidate
    >
      <StepHeader title={sides.joined} onBack={onBack} />
      <PairsFields
        sides={sides}
        pairs={pairs}
        onChange={(next) => {
          setPairs(next);
          setProblem(undefined);
        }}
      />
      <RowsKept
        strategy={strategy}
        left={leftName(sides)}
        joined={sides.joined}
        onChange={setStrategy}
      />
      <Problems diagnostics={said} />
      {problem ? (
        <p className="question-filter__error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="question-filter__actions">
        <Button type="submit" variant="primary" size="compact" loading={adding}>
          {t("Add {table}", { table: sides.joined })}
        </Button>
      </div>
    </form>
  );
}

/**
 * A join being changed: its pairs of columns and the rows it keeps, each
 * change made at once; a condition of another shape is shown, not changed.
 */
function ChangeJoin({ stage, index }: { stage: number; index: number }) {
  const env = useSentenceEnvironment();
  const join = env.query.stages[stage]?.joins?.[index];
  const sides = useMemo(
    () => joinSides(env.query, stage, { index }, env.context),
    [env.query, stage, index, env.context],
  );
  const entryOf = (ref: JoinPair["left"], entries: readonly ScopeEntry[]) =>
    entries.find((entry) => sameExpr(entry.ref, ref));
  const [pairs, setPairs] = useState<PendingPair[]>(() => {
    if (!join || !sides) return [{}];
    const read = joinPairs(join.on, join.alias);
    const lefts = sides.left.flatMap((group) => group.columns);
    return (
      read?.map((pair) => ({
        left: entryOf(pair.left, lefts),
        right: entryOf(pair.right, sides.right),
      })) ?? [{}]
    );
  });
  const [problem, setProblem] = useState<string | undefined>();
  if (!join) return null;
  const ref = { stage, clause: "joins" as const, index };
  const replace = (change: Partial<Join>) => {
    const current = partAt(env.query, ref) as Join | undefined;
    if (!current) return;
    const edit = (query: typeof env.query) =>
      replacePart(query, ref, { ...current, ...change }, env.context);
    const result = edit(env.query);
    if (result.refused !== undefined) {
      setProblem(result.refused);
      return;
    }
    setProblem(undefined);
    env.apply(edit);
  };
  const readable = joinPairs(join.on, join.alias) !== undefined;
  let body: ReactNode;
  if (!sides) {
    body = null;
  } else if (!readable) {
    body = (
      <p className="question-editor__note">
        {t("The columns this matches on cannot be changed here.")}
      </p>
    );
  } else {
    body = (
      <PairsFields
        sides={sides}
        pairs={pairs}
        onChange={(next) => {
          setPairs(next);
          const done = complete(next);
          if (done) replace({ on: pairsCondition(done) });
        }}
      />
    );
  }
  const left = sides ? leftName(sides) : t("This step");
  const joined = sides?.joined ?? join.alias;
  return (
    <div className="question-join">
      {body}
      <RowsKept
        strategy={join.strategy}
        left={left}
        joined={joined}
        onChange={(strategy) => replace({ strategy })}
      />
      {problem ? (
        <p className="question-filter__error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

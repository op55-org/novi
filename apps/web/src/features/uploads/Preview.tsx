import {
  type FileChoices,
  type FileType,
  fileTypes,
  impactSchema,
  isNoviError,
  type UploadImpact,
  type UploadReview,
  type UploadStatus,
  uploadRoutes,
} from "@novi/core";
import { useEffect, useRef, useState } from "react";
import { call } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  Checkbox,
  ErrorState,
  errorMessage,
  Field,
  InlineTextField,
  Loading,
  Notice,
  Select,
  SkeletonText,
  TextField,
} from "../../ui/index.ts";

function typeLabel(type: FileType) {
  switch (type) {
    case "text":
      return t("Text");
    case "integer":
      return t("Whole number");
    case "decimal":
      return t("Decimal");
    case "date":
      return t("Date · YYYY-MM-DD");
    case "day-first":
      return t("Date · day first");
    case "month-first":
      return t("Date · month first");
    case "local":
      return t("Date and time");
    case "instant":
      return t("Date and time with zone");
    case "boolean":
      return t("True or false");
  }
}
const options = fileTypes.map((value) => ({ value, label: typeLabel(value) }));

/** Only a validated, current refusal can replace the account the sender saw. */
export function revisedImpact(error: unknown) {
  if (!isNoviError(error) || error.code !== "conflict") return;
  return impactSchema.safeParse(error.details?.impact).data;
}

/** How many names one list of affected things shows before the rest are counted. */
const NAMES_SHOWN = 6;

function audience(review: UploadReview, impact: UploadImpact) {
  const count = impact.links?.count ?? 0;
  if (!count && !review.groups.length) return t("Only administrators can see these rows.");
  const people = [t("administrators"), ...review.groups];
  if (count)
    people.push(
      count === 1
        ? t("anyone with the public link")
        : t("anyone with one of {count} public links", { count }),
    );
  const groups = new Intl.ListFormat(locale()).format(people);
  return impact.links?.uncertain.count
    ? t("Rows may be visible to {groups}.", { groups })
    : t("Rows visible to {groups}.", { groups });
}

/**
 * Names and counts are already limited to what the sender may see. A table
 * hundreds of questions use names a few of each kind and counts the rest,
 * so the decision stays on the screen; "Show all" names every one.
 */
export function Impact({ impact }: { impact: UploadImpact }) {
  const [all, setAll] = useState(false);
  const list = new Intl.ListFormat(locale());
  const { links, possibleSql, readers } = impact;
  const names = links?.columns;
  const readerCount = (readers?.names.length ?? 0) + (readers?.others ?? 0);
  const lists = [
    impact.columns,
    impact.names,
    impact.filters,
    impact.policies,
    impact.metadata,
    links?.references ?? [],
    readers?.names ?? [],
    ...Object.values(names ?? {}),
  ];
  const long =
    Boolean(links?.losses?.length || possibleSql?.names.length) ||
    lists.some((names) => names.length > NAMES_SHOWN);
  const some = (names: string[]) =>
    list.format(
      all || names.length <= NAMES_SHOWN
        ? names
        : [
            ...names.slice(0, NAMES_SHOWN),
            t("{count} more", { count: names.length - NAMES_SHOWN }),
          ],
    );
  const describe = (addresses: { count: number; references: string[] }) =>
    addresses.references.length ? some(addresses.references) : String(addresses.count);
  const sqlCount = (possibleSql?.names.length ?? 0) + (possibleSql?.others ?? 0);
  const messages = [
    links
      ? links.references.length
        ? t("Public links: {links}.", { links: describe(links) })
        : links.count === 1
          ? t("One public link. An administrator can tell you which.")
          : t("{count} public links. An administrator can tell you which.", { count: links.count })
      : null,
    links?.direct?.count && links.uncertain.count
      ? t("Public links that read this table · {links}.", { links: describe(links.direct) })
      : null,
    names?.shown.length
      ? t(
          "Links will show values under {columns}. Approval follows the name, even if you give it to a different column.",
          { columns: some(names.shown) },
        )
      : null,
    names?.possible?.length
      ? t("SQL links may show values under the approved names {columns}.", {
          columns: some(names.possible),
        })
      : null,
    names?.private.length
      ? names.private.length === 1
        ? t("The name {columns} stays private until the links are published again.", {
            columns: some(names.private),
          })
        : t("The names {columns} stay private until the links are published again.", {
            columns: some(names.private),
          })
      : null,
    names?.gone.length ? t("Links will lose {columns}.", { columns: some(names.gone) }) : null,
    names?.possibleGone?.length
      ? t("SQL links may lose {columns}.", { columns: some(names.possibleGone) })
      : null,
    links?.fewer?.count
      ? t("Public links that will show fewer columns · {links}.", { links: describe(links.fewer) })
      : null,
    all && links?.losses?.length
      ? links.losses
          .map((entry) =>
            t("{link} loses {columns}.", { link: entry.reference, columns: some(entry.columns) }),
          )
          .join(" ")
      : null,
    links?.broken.count
      ? t(
          "Some questions cannot be shown because required or approved fields will be missing or incompatible. Affected links · {links}.",
          {
            links: describe(links.broken),
          },
        )
      : null,
    links?.atRisk?.count
      ? t(
          "SQL may stop working if a name is repeated or a required column changes. Check these links · {links}.",
          { links: describe(links.atRisk) },
        )
      : null,
    links?.filters.count
      ? t("Public links with filters that will stop applying: {links}.", {
          links: describe(links.filters),
        })
      : null,
    links?.uncertain.count
      ? t("SQL may read this table on these public links: {links}.", {
          links: describe(links.uncertain),
        })
      : null,
    readers && readerCount
      ? [
          t("Questions and cards that read this table · {count}.", { count: readerCount }),
          readers.names.length ? some(readers.names) + "." : null,
          readers.others ? t("Hidden uses · {count}.", { count: readers.others }) : null,
        ]
          .filter(Boolean)
          .join(" ")
      : null,
    possibleSql && sqlCount
      ? [
          sqlCount === 1
            ? t("One SQL question may read this table.")
            : t("{count} SQL questions may read this table.", { count: sqlCount }),
          all && possibleSql.names.length ? some(possibleSql.names) + "." : null,
        ]
          .filter(Boolean)
          .join(" ")
      : null,
    impact.columns.length
      ? t("Columns added, changed or removed: {columns}.", { columns: some(impact.columns) })
      : null,
    impact.names.length
      ? t("Questions and dashboards that may stop working: {uses}.", { uses: some(impact.names) })
      : null,
    impact.filters.length
      ? t("Dashboard filters that will stop applying: {uses}.", { uses: some(impact.filters) })
      : null,
    impact.policies.length
      ? t("Check row policies for {groups}.", { groups: some(impact.policies) })
      : null,
    impact.metadata.length
      ? t("Check data model settings for {fields}.", { fields: some(impact.metadata) })
      : null,
    impact.others === 1
      ? t("One other use is hidden.")
      : impact.others
        ? t("{count} other uses are hidden.", { count: impact.others })
        : null,
  ].filter(Boolean);
  return messages.length ? (
    <Notice
      action={
        long ? (
          <Button onClick={() => setAll(!all)}>{all ? t("Show less") : t("Show all")}</Button>
        ) : undefined
      }
    >
      {messages.join(" ")}
    </Notice>
  ) : null;
}

function ColumnName({
  value,
  position,
  save,
  disabled,
}: {
  value: string;
  position: number;
  save: (name: string) => void;
  disabled: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <InlineTextField
      value={draft ?? value}
      onChange={setDraft}
      disabled={disabled}
      maxLength={255}
      aria-label={t("Column {number} name", { number: position })}
      onDrop={() => setDraft(null)}
      onSave={(name) => {
        setDraft(null);
        if (name !== value) save(name);
      }}
    />
  );
}
type Edit = NonNullable<FileChoices["columns"]>[number];

/** The preview and its confirmation token belong to exactly one reading of one file. */
export function Preview({
  upload,
  accepted,
}: {
  upload: UploadStatus;
  accepted: (row: UploadStatus) => void;
}) {
  const [name, setName] = useState(upload.name);
  const before = useRef(name);
  const [choices, setChoices] = useState(upload.choices);
  const [answer, setAnswer] = useState<{
    choices: FileChoices;
    review: UploadReview;
    refused?: UploadImpact | null;
  }>();
  const [failure, setFailure] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const save = useSubmit();
  const id = upload.id;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setFailure(null);
    call(uploadRoutes.preview, { params: { id }, body: choices }, { signal })
      .then((review) => {
        if (!signal.aborted) setAnswer({ choices, review });
      })
      .catch((error) => {
        if (!signal.aborted) setFailure(error);
      });
    return () => controller.abort();
  }, [id, choices, retry]);
  const review = answer?.review;
  const current = answer?.choices === choices;
  const reading = review?.reading;
  const header = choices.header ?? reading?.header ?? true;
  const update = (i: number, patch: Edit) => {
    save.end();
    setChoices((prior) => {
      const columns = Array.from(
        { length: reading?.columns.length ?? 0 },
        (_, j) => prior.columns?.[j] ?? {},
      );
      columns[i] = { ...columns[i], ...patch };
      return { ...prior, columns };
    });
  };
  const revised = answer?.refused;
  const stale = revised !== undefined;
  const fieldError =
    isNoviError(save.error) && save.error.details?.field === "name" ? save.error.message : null;
  const action =
    upload.target?.mode === "replace"
      ? t("Replace rows")
      : upload.target
        ? t("Add rows")
        : t("Create table");
  const confirm = () => {
    if (!review || !current || stale || review.problem || !name.trim()) return;
    const body = { name, token: review.token };
    void save.run(
      async ({ signal, current }) => {
        try {
          return await call(uploadRoutes.confirm, { params: { id }, body }, { signal });
        } catch (error) {
          const refused = revisedImpact(error);
          if (
            current() &&
            isNoviError(error) &&
            error.code === "conflict" &&
            error.details?.field !== "name"
          )
            setAnswer({ choices, review, refused: refused ?? null });
          throw error;
        }
      },
      { done: accepted },
    );
  };
  return (
    <>
      <div className="upload-controls">
        {!upload.target ? (
          <Field label={t("Table name")} error={fieldError}>
            <TextField
              value={name}
              maxLength={255}
              disabled={save.busy}
              onChange={(e) => {
                setName(e.target.value);
                save.end();
              }}
              onFocus={() => {
                before.current = name;
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setName(before.current);
                  e.currentTarget.blur();
                }
              }}
            />
          </Field>
        ) : null}
        <Checkbox
          checked={header}
          disabled={save.busy || !review}
          onCheckedChange={(value) => {
            save.end();
            setChoices({ ...choices, header: value });
          }}
        >
          {t("First row has column names")}
        </Checkbox>
        {current && reading ? (
          <span>
            {reading.rows === 1
              ? t("1 row")
              : t("{count} rows", { count: reading.rows.toLocaleString(locale()) })}
          </span>
        ) : null}
      </div>
      {failure ? (
        <ErrorState
          title={t("Could not read this file")}
          error={failure}
          onRetry={() => setRetry((v) => v + 1)}
        />
      ) : !review ? (
        <Loading label={t("Reading the file…")}>
          <SkeletonText />
        </Loading>
      ) : !current ? (
        <p role="status">{t("Preview out of date. Reading the file…")}</p>
      ) : null}
      {review && reading ? (
        <>
          <div className="upload-scroll">
            <table className="upload-grid" aria-label={t("File preview")} aria-busy={!current}>
              <thead>
                <tr>
                  {reading.columns.map((column, i) => {
                    const edit = choices.columns?.[i];
                    const type = edit?.type ?? column.type;
                    const omit = edit?.omit ?? column.omit;
                    const problem = current ? review.problems[i] : null;
                    return (
                      <th key={i} scope="col">
                        <div className="upload-head">
                          <ColumnName
                            value={current ? column.name : (edit?.name ?? column.name)}
                            position={i + 1}
                            disabled={omit || save.busy}
                            save={(name) => update(i, { name })}
                          />
                          <Select
                            aria-label={t("Type of {name}", { name: column.name })}
                            value={type}
                            options={options}
                            disabled={save.busy || omit}
                            onValueChange={(value) => {
                              const type = fileTypes.find((t) => t === value);
                              if (type) update(i, { type, emptyInvalid: false });
                            }}
                          />
                          <Checkbox
                            disabled={save.busy}
                            checked={omit}
                            onCheckedChange={(omit) => update(i, { omit })}
                          >
                            {t("Leave out")}
                          </Checkbox>
                          {problem?.ambiguous && type === "text" && !omit ? (
                            <span>{t("Day or month first? Choose a date type.")}</span>
                          ) : null}
                          {problem?.count && !omit ? (
                            <>
                              <span className="upload-invalid">
                                {t("{count} won’t read, including {values}", {
                                  count: problem.count,
                                  values: problem.examples.map((value) => `“${value}”`).join(", "),
                                })}
                              </span>
                              <Checkbox
                                checked={column.emptyInvalid}
                                disabled={save.busy}
                                onCheckedChange={(emptyInvalid) => update(i, { emptyInvalid })}
                              >
                                {t("Leave these empty")}
                              </Checkbox>
                            </>
                          ) : null}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody inert={!current} data-stale={!current}>
                {review.values.map((row, i) => (
                  <tr key={i}>
                    {row.map((value, j) => (
                      <td key={j} data-omit={reading.columns[j]?.omit} title={value ?? undefined}>
                        {value === null ? (
                          <span title={t("Missing")}>—</span>
                        ) : value === "" ? (
                          "“”"
                        ) : (
                          value
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {current ? (
            <>
              {reading.columns.some((c) => !c.omit && c.type === "local") ? (
                <p>
                  {t("Times without a zone use the report time zone ({zone}).", {
                    zone: review.timeZone,
                  })}
                </p>
              ) : null}
              <Impact impact={revised ?? review.impact} />
              {review.problem ? <Notice>{review.problem}</Notice> : null}
              <div className="upload-confirm">
                <span>
                  {audience(review, revised ?? review.impact)}{" "}
                  {review.canQuery
                    ? t("You can build questions on this table.")
                    : t("Ask an administrator for permission to build questions on this table.")}
                </span>
                <Button
                  variant="primary"
                  disabled={stale || !!review.problem || !name.trim()}
                  loading={save.busy}
                  onClick={confirm}
                >
                  {action}
                </Button>
              </div>
            </>
          ) : null}
          {save.error && !fieldError ? (
            <Notice
              tone="danger"
              role="alert"
              action={
                <Button
                  onClick={() => {
                    void save.run(
                      ({ signal }) => call(uploadRoutes.status, { params: { id } }, { signal }),
                      {
                        done: (status) => {
                          if (status.stage === "ready") setChoices({ ...choices });
                          else accepted(status);
                        },
                      },
                    );
                  }}
                >
                  {stale && !(isNoviError(save.error) && save.error.code === "conflict")
                    ? t("Retry")
                    : t("Check again")}
                </Button>
              }
            >
              {errorMessage(save.error)}
            </Notice>
          ) : null}
        </>
      ) : null}
    </>
  );
}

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

function linkHelp(links: UploadImpact["links"]) {
  return links?.count && !links.references.length
    ? t("An administrator can identify the links.")
    : null;
}

function audience(review: UploadReview, impact: UploadImpact) {
  const count = impact.links?.count ?? 0;
  if (!count && !review.groups.length) return t("Only administrators can see these rows.");
  const groups = new Intl.ListFormat(locale()).format([t("administrators"), ...review.groups]);
  const rows = t("Rows visible to {groups}.", { groups });
  if (!count) return rows;
  const visitors =
    count === 1
      ? t("anyone with the public link")
      : t("anyone with one of {count} public links", { count });
  const results =
    impact.links?.mayRead || impact.links?.uncertain.count
      ? t("Results from this file may be visible to {visitors}.", { visitors })
      : t("Linked results visible to {visitors}.", { visitors });
  return [rows, results, linkHelp(impact.links)].filter(Boolean).join(" ");
}

type NameList = { title: string; items: string[] };
const PAGE_SIZE = 20;

function Names({ title, items }: NameList) {
  const [page, setPage] = useState(0);
  const start = page * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE);
  return (
    <div className="upload-names">
      <strong>{title}</strong>
      <ul aria-label={title}>
        {rows.map((item, i) => (
          <li key={start + i}>{item}</li>
        ))}
      </ul>
      {items.length > PAGE_SIZE ? (
        <div className="upload-controls">
          <Button
            size="compact"
            aria-label={t("Previous · {title}", { title })}
            disabled={!start}
            onClick={() => setPage(page - 1)}
          >
            {t("Previous")}
          </Button>
          <span aria-live="polite">
            {t("{from}–{to} of {total}", {
              from: start + 1,
              to: start + rows.length,
              total: items.length,
            })}
          </span>
          <Button
            size="compact"
            aria-label={t("Next · {title}", { title })}
            disabled={start + rows.length >= items.length}
            onClick={() => setPage(page + 1)}
          >
            {t("Next")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Keep the confirmation short. Only the lists below it are paged, never
 * the record of uses sent back with the confirmation. */
export function Impact({
  impact,
  showsAudience = false,
}: {
  impact: UploadImpact;
  showsAudience?: boolean;
}) {
  const [all, setAll] = useState(false);
  const list = new Intl.ListFormat(locale());
  const { links, possibleSql, readers } = impact;
  const names = links?.columns;
  const details: NameList[] = [];
  const describe = (title: string, items: string[], count = items.length, countOnly = false) => {
    if (!count) return null;
    if (!countOnly && items.length && items.length <= NAMES_SHOWN)
      return t("{title} · {names}.", { title, names: list.format(items) });
    if (items.length) details.push({ title, items });
    return t("{title} · {count}.", { title, count });
  };
  const addresses = (title: string, group?: { count: number; references: string[] }) =>
    group && describe(title, group.references, group.count);
  const columns = (title: string, fields: string[]) => {
    if (fields.length <= NAMES_SHOWN) return list.format(fields);
    details.push({ title, items: fields });
    return t("{count} columns", { count: fields.length });
  };
  const allAtRisk = links && links.atRisk?.count === links.count;
  const possibleOnly = allAtRisk && links.uncertain.count === links.count;
  const messages = [
    names?.shown.length
      ? t(
          "Links can show values from {columns}, even if you give the name to a different column.",
          {
            columns: columns(t("Values links can show"), names.shown),
          },
        )
      : null,
    names?.used?.length
      ? t("Linked results use {columns}.", {
          columns: columns(t("Fields used by results"), names.used),
        })
      : null,
    names?.choices?.length
      ? t("Visitors can see values from {columns} in a filter.", {
          columns: columns(t("Filter choices"), names.choices),
        })
      : null,
    names?.gone.length
      ? names.gone.length === 1
        ? t("Links will lose the input {column}.", { column: list.format(names.gone) })
        : t("Links will lose the inputs {columns}.", {
            columns: columns(t("Inputs links will lose"), names.gone),
          })
      : null,
    addresses(t("Public links that will show fewer columns"), links?.fewer),
    addresses(t("Links where questions cannot be shown"), links?.broken),
    addresses(t("Links with filters that will stop applying"), links?.filters),
    describe(t("Questions and dashboards that may stop working"), impact.names),
    describe(t("Dashboard filters that will stop applying"), impact.filters),
    describe(t("Check row policies"), impact.policies),
    describe(t("Check data model settings"), impact.metadata),
    describe(t("Columns added, changed or removed"), impact.columns),
    names?.private.length
      ? names.private.length === 1
        ? t("The name {columns} stays private until the links are published again.", {
            columns: list.format(names.private),
          })
        : t("{columns} stay private until the links are published again.", {
            columns: columns(t("Private columns"), names.private),
          })
      : null,
    links?.atRisk?.count || impact.sqlAtRisk ? t("SQL may stop answering.") : null,
    addresses(
      possibleOnly ? t("Links that may read this table") : t("Public links at risk"),
      links?.atRisk,
    ),
    addresses(t("An added column matches an approved SQL name"), links?.collisions),
    addresses(t("SQL mentions a removed name"), links?.missingSql),
    names?.possibleGone?.length
      ? t("SQL links may lose {columns}.", {
          columns: columns(t("Fields SQL links may lose"), names.possibleGone),
        })
      : null,
    names?.possible?.length
      ? t("Links may show values from {columns}, even under a different name.", {
          columns: columns(t("Values links may show"), names.possible),
        })
      : null,
    links && !allAtRisk && (links.references.length || !showsAudience) && !links.uncertain.count
      ? addresses(t("Public links"), links)
      : null,
    links?.uncertain.count
      ? addresses(t("Links that read or name this table"), links.direct)
      : null,
    !possibleOnly ? addresses(t("SQL may read this table on these links"), links?.uncertain) : null,
    !showsAudience ? linkHelp(links) : null,
    readers
      ? describe(
          t("Questions and cards that read or name this table"),
          readers.names,
          readers.names.length + readers.others,
          true,
        )
      : null,
    possibleSql
      ? describe(
          t("Questions and cards that may read it through SQL"),
          possibleSql.names,
          possibleSql.names.length + possibleSql.others,
          true,
        )
      : null,
    all && readers?.others
      ? t("Hidden questions and cards · {count}.", { count: readers.others })
      : null,
    impact.others ? t("Other affected uses · {count}.", { count: impact.others }) : null,
  ].filter(Boolean);
  const mapped = links?.exposures;
  const expandable = details.length || readers?.others || links?.losses?.length || mapped?.length;
  if (all && mapped?.length) {
    // Every mapping the server sent, whatever its names. Two of one name differ by their link or
    // by what they calculate.
    const mappings = mapped.flatMap(({ reference: link, field, calculation, used, outputs }) =>
      outputs.map((output) => {
        const words = used
          ? t("{link} uses {field} to calculate {output}", { link, field, output })
          : t("{link} can show {field} as {output}", { link, field, output });
        return calculation ? `${words} · ${calculation}.` : `${words}.`;
      }),
    );
    details.push({ title: t("Linked outputs"), items: mappings });
  }
  if (all && links?.losses?.length)
    details.push({
      title: t("Lost outputs"),
      items: links.losses.flatMap(({ reference, columns }) =>
        columns.map((column) => t("{link} loses {column}.", { link: reference, column })),
      ),
    });
  return messages.length ? (
    <>
      <Notice
        action={
          expandable ? (
            <Button aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? t("Show less") : t("Show all")}
            </Button>
          ) : undefined
        }
      >
        {messages.join(" ")}
      </Notice>
      {all
        ? details.map((group) => <Names key={`${impact.signature}-${group.title}`} {...group} />)
        : null}
    </>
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
              <Impact impact={revised ?? review.impact} showsAudience />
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

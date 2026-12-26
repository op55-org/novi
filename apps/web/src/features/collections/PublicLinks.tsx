import "./public-links.css";
import {
  formatDay,
  type HistoryTarget,
  isNoviError,
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  PUBLIC_LIFETIMES,
  type PublicLink,
  type PublicPreview,
  publicReviewInputsSchema,
  publicLinkRoutes as routes,
} from "@novi/core";
import { controlParameter, hasValue, markBlanks, parameterValuesFor } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { apiKey, apiQuery, call, keptRead, useMe } from "../../api/index.ts";
import { lateLine, useSubmit } from "../../app/saving.tsx";
import { useUnread } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  Badge,
  Button,
  DateField,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  ListFailure,
  Loading,
  readDay,
  Select,
  SkeletonText,
  TextArea,
  TextField,
} from "../../ui/index.ts";
import { FilterBar } from "../dashboards/filterbar/FilterBar.tsx";
import { operatorsOf, valueWords } from "../dashboards/filterbar/words.ts";
import { kindName, needsValue } from "../dashboards/filters.ts";
import { useReportZone } from "../filters/index.ts";
import { QueryDifference } from "../history/QueryDifference.tsx";

type Action =
  | { kind: "make"; target: HistoryTarget }
  | { kind: "publish" | "take-over" | "stop"; link: PublicLink };
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
const freshness = (seconds: number) =>
  seconds === 60
    ? t("1 minute")
    : seconds === 3600
      ? t("1 hour")
      : t("{count} minutes", { count: seconds / 60 });

function state(link: PublicLink) {
  switch (link.state) {
    case "works":
      return link.needsReview ? t("Closed") : t("Works");
    case "ended":
      return t("Ended");
    case "deactivated":
      return t("Publisher deactivated");
    case "demoted":
      return t("Publisher may no longer share");
    case "trash":
      return t("In the trash");
    case "unavailable":
      return t("Unavailable");
    case "stopped":
      return t("Stopped");
  }
}

function Identity({
  link,
  target,
  name,
}: {
  link: NonNullable<PublicPreview["link"]>;
  target: HistoryTarget;
  name: string;
}) {
  return (
    <div className="sharing__identity">
      <strong>
        {target.kind === "dashboard" ? t("Dashboard") : t("Question")} · {name} ·{" "}
        <span className="sharing__label">{link.label}</span> · {link.reference}
      </strong>
      <span>
        {t("Published by {maker} on {day} at {time} UTC", {
          maker: link.maker,
          day: day(link.publishedAt),
          time: new Date(link.publishedAt).toISOString().slice(11, 16),
        })}
      </span>
      <span>
        {link.ends ? t("End date {day} UTC", { day: day(link.ends) }) : t("No end date")} ·{" "}
        {t("Reuse answers for {duration}", { duration: freshness(link.lifetime) })}
      </span>
    </div>
  );
}

/** The list belongs to one item in Share, or to the installation in Admin. */
export function PublicLinks({ target }: { target?: HistoryTarget }) {
  const me = useMe();
  const [action, setAction] = useState<Action | null>(null);
  const list = useQuery({ ...apiQuery(routes.list, { query: target ?? {} }), staleTime: 0 });
  const kept = keptRead(list);
  // In Share, the page's line is behind the dialog: the list says it for itself.
  useUnread(target ? undefined : kept.unread);
  const links = list.data?.links ?? [];

  return (
    <div className="sharing" data-reviewing={action ? "" : undefined}>
      {target ? (
        <div className="sharing__actions">
          <h3>{t("Public links")}</h3>
          <Button size="compact" onClick={() => setAction({ kind: "make", target })}>
            {t("Make a link")}
          </Button>
        </div>
      ) : null}
      {target && kept.unread ? (
        <ListFailure retrying={kept.unread.retrying} onRetry={kept.unread.retry}>
          {t("Novi could not read these links again.")}
        </ListFailure>
      ) : null}
      {kept.state === "pending" ? (
        <Loading label={t("Loading links")}>
          <SkeletonText lines={2} />
        </Loading>
      ) : kept.state === "lost" ? (
        <div>
          <DialogError error={kept.error} />
          <Button onClick={kept.retry} loading={kept.retrying}>
            {t("Retry")}
          </Button>
        </div>
      ) : links.length ? (
        <ul className="sharing__list">
          {links.map((link) => {
            const active = link.state !== "stopped" && link.state !== "ended";
            return (
              <li key={link.id}>
                <div className="sharing__facts">
                  <Identity link={link} target={link.target} name={link.name} />
                  {target && link.changed && !link.needsReview ? (
                    <span className="sharing__change">
                      {t("Shows the version of {day}, changed since", {
                        day: day(link.publishedAt),
                      })}
                    </span>
                  ) : null}
                  <span>
                    {state(link)}
                    {!target
                      ? ` · ${link.lastUsed ? t("Last used {day}", { day: day(link.lastUsed) }) : t("Never used")}`
                      : ""}
                  </span>
                </div>
                {active ? (
                  <div className="sharing__buttons">
                    {link.needsReview && link.state !== "trash" ? (
                      <Button size="compact" onClick={() => setAction({ kind: "publish", link })}>
                        {t("Review and publish again")}
                      </Button>
                    ) : target && (link.changed || link.hasSql) ? (
                      <Button size="compact" onClick={() => setAction({ kind: "publish", link })}>
                        {link.changed ? t("Publish changes") : t("Review SQL columns")}
                      </Button>
                    ) : null}
                    {!target &&
                    !link.needsReview &&
                    link.makerId !== me.user.id &&
                    link.state !== "trash" ? (
                      <Button size="compact" onClick={() => setAction({ kind: "take-over", link })}>
                        {t("Make it mine")}
                      </Button>
                    ) : null}
                    <Button
                      size="compact"
                      variant="quiet"
                      onClick={() => setAction({ kind: "stop", link })}
                    >
                      {t("Stop sharing")}
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : target ? null : (
        <p>{t("No public links yet.")}</p>
      )}
      {action ? (
        <Review
          action={action}
          close={() => setAction(null)}
          refresh={async () => (await list.refetch({ throwOnError: true })).data?.links ?? []}
        />
      ) : null}
    </div>
  );
}

function Review({
  action,
  close,
  refresh,
}: {
  action: Action;
  close: () => void;
  refresh: () => Promise<PublicLink[]>;
}) {
  const client = useQueryClient();
  const submit = useSubmit();
  const [address, setAddress] = useState<{ href: string; reference: string }>();
  const [copied, setCopied] = useState<"yes" | "failed">();
  const [label, setLabel] = useState("");
  const end = useRef<HTMLInputElement>(null);
  const [endDay, setEndDay] = useState<string | null>(null);
  const [endError, setEndError] = useState<string>();
  const [lifetime, setLifetime] = useState<PublicLink["lifetime"]>(60);
  const link = action.kind === "make" ? undefined : action.link;
  const target = action.kind === "make" ? action.target : action.link.target;
  const stop = action.kind === "stop";
  const verb = stop
    ? t("Stop sharing")
    : action.kind === "make"
      ? t("Make public link")
      : action.kind === "publish"
        ? t("Publish changes")
        : t("Make it mine");
  const [round, setRound] = useState(0);
  // What the person has typed for the review. It outlives every reading of the preview, so the
  // fields come back as they were left after a failure and after a change found on confirming.
  const [values, setValues] = useState<ReviewValues>({});
  const [review, setReview] = useState<{ values?: ReviewValues; attempt: number }>({ attempt: 0 });
  const result = useQuery({
    queryKey: [
      "review-public-link",
      action.kind,
      target,
      link?.id,
      link?.revision,
      round,
      review.attempt,
    ],
    queryFn: async ({ signal }) => {
      // Revocation is possible even if the target can no longer be published.
      if (action.kind === "stop") {
        const row =
          round === 0 ? action.link : (await refresh()).find((l) => l.id === action.link.id);
        return row && row.state !== "stopped" ? { link: row, name: row.name, preview: null } : null;
      }
      const read = (reviewValues?: ReviewValues) =>
        call(routes.preview, { body: { ...target, linkId: link?.id, reviewValues } }, { signal });
      const preview = await read(review.values).catch((error: unknown) => {
        // The variables changed after they were asked for: without values, the server says which
        // it needs now. Sending the same ones again would be refused each time.
        if (!review.values || !isNoviError(error) || error.code !== "conflict") throw error;
        return read();
      });
      if (link && preview.link?.id !== link.id) return null;
      return { link: preview.link, name: preview.name, preview };
    },
    gcTime: 0,
    // Only the person asks for a review. A query without an answer is always stale, so returning
    // to the window or the network would ask again under what is being typed, and run the SQL.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const reading = result.data;
  const prompts = isNoviError(result.error)
    ? publicReviewInputsSchema.safeParse(result.error.details?.reviewInputs).data
    : undefined;
  // What the server last asked for, kept while it is asked again, until a review needs no values.
  const asked = useRef<ReviewInputs>(undefined);
  if (prompts) asked.current = prompts;
  else if (reading && !reading.preview?.reviewValues) asked.current = undefined;
  const inputs = asked.current;
  const choosing = !!inputs && reading === undefined;
  const unavailable =
    reading === null || (isNoviError(result.error) && result.error.code === "not-found");
  const send = () => {
    if (!reading) return;
    const ends = action.kind === "make" && end.current ? readDay(end.current) : null;
    if (ends === undefined || (ends && ends <= formatDay(Date.now(), "UTC"))) {
      setEndError(
        ends === undefined
          ? t("Finish entering the date or clear it.")
          : t("Choose a future day for the link to end."),
      );
      end.current?.focus();
      return;
    }
    const { link: reviewed, preview } = reading;
    const confirm = async (signal: AbortSignal) => {
      if (stop && reviewed) {
        await call(
          routes.stop,
          { params: { id: reviewed.id }, body: { linkRevision: reviewed.revision } },
          { signal },
        );
        return null;
      }
      if (!preview) return null;
      const { revision, seal, reviewValues } = preview;
      if (action.kind === "make") {
        const made = await call(
          routes.make,
          { body: { target, revision, seal, label, ends, lifetime, reviewValues } },
          { signal },
        );
        return {
          href: new URL(`/public#${made.token}`, window.location.href).href,
          reference: made.reference,
        };
      }
      if (reviewed)
        await call(
          action.kind === "publish" ? routes.publish : routes.takeOver,
          {
            params: { id: reviewed.id },
            body: { target, revision, seal, linkRevision: reviewed.revision, reviewValues },
          },
          { signal },
        );
      return null;
    };
    void submit.run(
      async ({ signal }) => {
        try {
          return { address: await confirm(signal) };
        } catch (error) {
          // Values the SQL needs only now are a change too: the review asks for them.
          if (isNoviError(error) && (error.code === "conflict" || error.details?.reviewInputs))
            return { conflict: true };
          throw error;
        }
      },
      {
        done: (outcome) => {
          if ("conflict" in outcome) {
            if (!stop) void client.invalidateQueries({ queryKey: apiKey(routes.list) });
            setReview({ attempt: 0 });
            setRound((r) => r + 1);
            return;
          }
          void client.invalidateQueries({ queryKey: apiKey(routes.list) });
          if (outcome.address) setAddress(outcome.address);
          else close();
        },
      },
    );
  };
  return (
    <Dialog
      open
      held={submit.busy}
      late={lateLine(submit)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      size="medium"
      title={
        address ? (
          <span className="sharing__label">
            {t("Public link for “{label}” · {reference}", { label, reference: address.reference })}
          </span>
        ) : (
          verb
        )
      }
    >
      {address ? (
        <div className="app-dialog-form sharing__review">
          <Field label={t("Copy this address now. You won’t see it again.")}>
            <TextArea
              readOnly
              value={address.href}
              rows={3}
              onFocus={(e) => e.currentTarget.select()}
            />
          </Field>
          {copied === "failed" ? <p role="alert">{t("Select the address and copy it.")}</p> : null}
          <DialogFooter>
            <Button onClick={close}>{t("Done")}</Button>
            <Button
              variant="primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(address.href);
                  setCopied("yes");
                } catch {
                  setCopied("failed");
                }
              }}
            >
              {copied === "yes" ? t("Copied") : t("Copy")}
            </Button>
          </DialogFooter>
        </div>
      ) : unavailable ? (
        <div className="app-dialog-form sharing__review">
          {reading === null ? (
            <p>{t("This link has been stopped.")}</p>
          ) : (
            <DialogError error={result.error} />
          )}
          <DialogFooter>
            <Button onClick={close}>{t("Done")}</Button>
          </DialogFooter>
        </div>
      ) : (
        <div className="app-dialog-form sharing__review">
          {round > 0 ? (
            <p className="sharing__change" role="alert">
              {t(
                "This changed while you were reviewing it. Check the details again before confirming.",
              )}
            </p>
          ) : null}
          {choosing ? (
            <>
              {!prompts ? <DialogError error={result.error} /> : null}
              <ReviewFields
                inputs={inputs}
                values={values}
                change={setValues}
                checking={result.isFetching}
                run={() =>
                  setReview({ values: valuesFor(inputs, values), attempt: review.attempt + 1 })
                }
              />
            </>
          ) : result.isError ? (
            <div>
              <DialogError error={result.error} />
              <Button onClick={() => void result.refetch()} loading={result.isFetching}>
                {t("Retry")}
              </Button>
            </div>
          ) : reading ? (
            <>
              {reading.link ? (
                <div className="sharing__facts">
                  <Identity link={reading.link} target={target} name={reading.name} />
                </div>
              ) : null}
              {inputs && reading.preview?.reviewValues ? (
                <ReviewedValues inputs={inputs} values={reading.preview.reviewValues} />
              ) : null}
              {reading.preview ? <Summary preview={reading.preview} /> : null}
              {stop ? (
                <p>
                  {t(
                    "This address will stop working for everyone who has it. You can’t undo this.",
                  )}
                </p>
              ) : reading.link ? (
                <p>{t("The link keeps its address and will run as you.")}</p>
              ) : null}
            </>
          ) : (
            <Loading label={t("Checking what will be public")}>
              <SkeletonText lines={3} />
            </Loading>
          )}
          {action.kind === "make" ? (
            <>
              <Field label={t("Label")}>
                <TextField
                  disabled={submit.busy}
                  value={label}
                  maxLength={255}
                  placeholder={t("Board pack")}
                  onChange={(e) => setLabel(e.currentTarget.value)}
                />
              </Field>
              <div className="sharing__options">
                <Field label={t("Ends at midnight UTC")} optional error={endError}>
                  <DateField
                    ref={end}
                    disabled={submit.busy}
                    day={endDay}
                    onDayChange={(day) => {
                      setEndDay(day);
                      setEndError(undefined);
                    }}
                  />
                </Field>
                <Field label={t("Refresh data after")}>
                  <Select
                    disabled={submit.busy}
                    value={String(lifetime)}
                    onValueChange={(value) =>
                      setLifetime(PUBLIC_LIFETIMES.find((n) => String(n) === value) ?? 60)
                    }
                    options={PUBLIC_LIFETIMES.map((n) => ({
                      label: freshness(n),
                      value: String(n),
                    }))}
                  />
                </Field>
              </div>
            </>
          ) : null}
          <DialogError error={submit.error} />
          <DialogFooter>
            {submit.busy && !stop ? (
              <Button
                data-while-held=""
                onClick={() => {
                  submit.end();
                  void client.invalidateQueries({ queryKey: apiKey(routes.list) });
                  close();
                }}
              >
                {t("Stop")}
              </Button>
            ) : (
              <Button disabled={submit.busy} onClick={close}>
                {result.isFetching && !stop ? t("Stop") : t("Cancel")}
              </Button>
            )}
            {!choosing ? (
              <Button
                variant={stop ? "danger" : "primary"}
                loading={submit.busy}
                disabled={!reading || result.isError || (!link && !label.trim())}
                onClick={send}
              >
                {verb}
              </Button>
            ) : null}
          </DialogFooter>
        </div>
      )}
    </Dialog>
  );
}

type ReviewInputs = ReturnType<typeof publicReviewInputsSchema.parse>;
/** Values by question, then by variable. */
type ReviewValues = Record<string, ParameterValues>;

function reviewText(value: string | number | boolean) {
  return typeof value === "string" ? markBlanks(value) : String(value);
}

function ReviewValue({
  parameter,
  value,
  label,
  timeZone,
}: {
  parameter: Parameter;
  value: ParameterValue;
  label: string;
  timeZone: string;
}) {
  const { many, read, choices } = parameterValuesFor(parameter);
  const chosen = many ? choices(read(value)) : [];
  if (chosen.length > 0)
    return (
      <>
        {label}
        <ul aria-label={label}>
          {chosen.map((item, i) => (
            <li key={i}>{reviewText(item)}</li>
          ))}
        </ul>
      </>
    );
  return (
    <>
      {label} · {valueWords(parameter, value, timeZone)}
    </>
  );
}

/** The typed values of the variables asked for: the server refuses one it did not ask for. */
function valuesFor(inputs: ReviewInputs, values: ReviewValues): ReviewValues {
  return Object.fromEntries(
    inputs.map(({ id, parameters }) => {
      const typed = Object.entries(values[id] ?? {});
      return [
        id,
        Object.fromEntries(typed.filter(([key]) => parameters.some((p) => p.id === key))),
      ];
    }),
  );
}

/** The values the review on screen was made with. */
function ReviewedValues({ inputs, values }: { inputs: ReviewInputs; values: ReviewValues }) {
  const timeZone = useReportZone(undefined);
  return (
    <>
      <p>{t("Values used for this review")}</p>
      {inputs.map(({ id, name, parameters }) => (
        <div key={id} className="sharing__summary">
          {parameters.map((p) => (
            <div key={p.id} className="sharing__label">
              <ReviewValue
                parameter={p}
                value={values[id]?.[p.id] ?? null}
                label={`${name} · ${p.name}`}
                timeZone={timeZone}
              />
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

/** The variables the SQL needs before it can be reviewed. While `checking`, they take no change. */
function ReviewFields({
  inputs,
  values,
  change,
  checking,
  run,
}: {
  inputs: ReviewInputs;
  values: ReviewValues;
  change: (values: ReviewValues) => void;
  checking: boolean;
  run: () => void;
}) {
  const timeZone = useReportZone(undefined);
  const missing = inputs.some(({ id, parameters }) =>
    parameters.some((p) => needsValue(p, values[id] ?? {})),
  );
  return (
    <>
      <p>{t("Choose values to review the SQL. Visitors can choose their own values.")}</p>
      {inputs.map(({ id, name, parameters }) => {
        const chosen = values[id] ?? {};
        const set = (next: ParameterValues) => change({ ...values, [id]: next });
        const typed = parameters.filter((p) => p.type === "text" && !p.multiple);
        return (
          <fieldset key={id} className="sharing__summary" disabled={checking}>
            <strong>{name}</strong>
            {typed.map((p) => (
              <Field label={p.name} key={p.id}>
                <TextField
                  value={String(chosen[p.id] ?? "")}
                  onChange={(e) => set({ ...chosen, [p.id]: e.currentTarget.value })}
                />
              </Field>
            ))}
            <FilterBar
              parameters={parameters.filter((p) => !typed.includes(p))}
              values={chosen}
              opened={null}
              editing={false}
              sourceFor={() => null}
              timeZone={timeZone}
              onChange={(p, v) => set({ ...chosen, [p.id]: v ?? null })}
              onReset={() =>
                set(Object.fromEntries(typed.map((p) => [p.id, chosen[p.id] ?? null])))
              }
            />
          </fieldset>
        );
      })}
      <Button disabled={missing} loading={checking} variant="primary" onClick={run}>
        {t("Review SQL")}
      </Button>
    </>
  );
}

type ReviewedCard = PublicPreview["omitted"][number];

/** A card as the server names it. Its place is a mark beside the words, which no title can draw. */
function CardName({ card: { text, place } }: { card: ReviewedCard }) {
  return (
    <>
      {text}
      {place ? (
        <>
          {text ? " " : null}
          <Badge>{t("Card {place}", { place })}</Badge>
        </>
      ) : null}
    </>
  );
}

/** Names of a review, each an item of its own: any mark set between two could be part of one. */
function Names({ title, names }: { title: string; names: ReviewedCard[] }) {
  return (
    <>
      <p>{title}</p>
      <ul aria-label={title}>
        {names.map((name, i) => (
          <li key={i}>
            <CardName card={name} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** The columns a question returns, which can be many, set side by side where there is room. */
function Columns({ title, names }: { title: string; names: string[] }) {
  return (
    <ul className="sharing__columns" aria-label={title}>
      {names.map((name, i) => (
        <li key={i}>{name}</li>
      ))}
    </ul>
  );
}

function Controls({ controls }: { controls: PublicPreview["contents"]["controls"] }) {
  const timeZone = useReportZone(undefined);
  return controls.map(({ parameter: saved, cards, fields }) => {
    const parameter = controlParameter(saved);
    const { name, values } = parameter;
    const { many } = parameterValuesFor(parameter);
    const needing = cards.filter((card) => card.needsValue);
    const comparison = operatorsOf(parameter.type).find(
      (choice) => choice.value === (parameter.operator ?? "equals"),
    );
    const heading = [
      name,
      kindName(parameter.type),
      comparison?.label,
      parameter.required && t("Required"),
      parameter.multiple && t("Multiple values"),
    ];
    return (
      <div className="sharing__label" key={parameter.id}>
        <b>{heading.filter(Boolean).join(" · ")}</b>
        {parameter.default !== undefined && hasValue(parameter.default) ? (
          <div>
            <ReviewValue
              parameter={
                parameter.operator === "between" ? parameter : { ...parameter, operator: undefined }
              }
              value={parameter.default}
              label={many ? t("Default for {name}", { name }) : t("Default")}
              timeZone={timeZone}
            />
          </div>
        ) : (
          <p>{t("No default")}</p>
        )}
        {cards.length ? (
          <Names title={t("Filters")} names={cards} />
        ) : (
          <p>{t("Filters no cards")}</p>
        )}
        {parameter.required || !cards.length ? null : needing.length === 0 ? (
          <p>{t("A visitor can clear it, which takes this condition away")}</p>
        ) : needing.length === cards.length ? (
          <p>{t("A visitor can clear it, but the cards it filters then have no answer")}</p>
        ) : (
          <Names
            title={t(
              "A visitor can clear it, which takes this condition away, but there is then no answer from",
            )}
            names={needing}
          />
        )}
        {values?.source === "list" ? (
          <>
            <p>{t("Fixed choices")}</p>
            <ul aria-label={t("Choices for {name}", { name })}>
              {values.options.map(({ label, value }, i) => (
                <li key={i}>
                  {label ? `${label} · ` : ""}
                  {reviewText(value)}
                </li>
              ))}
            </ul>
          </>
        ) : values?.source === "targets" && fields.length ? (
          <Names title={t("Choices from")} names={fields} />
        ) : (
          <p>{t("No list of choices")}</p>
        )}
      </div>
    );
  });
}

function Summary({ preview }: { preview: PublicPreview }) {
  return (
    <div className="sharing__summary">
      {!preview.link || preview.target.kind === "dashboard" ? (
        <strong>
          {preview.link ? null : preview.name}
          {preview.target.kind === "dashboard" ? (
            <>
              {preview.link ? null : " · "}
              {preview.cards === 1 ? t("1 card") : t("{count} cards", { count: preview.cards })}
            </>
          ) : null}
        </strong>
      ) : null}
      {preview.changes.length ? (
        <ul>
          {preview.changes.map((change, i) =>
            typeof change === "string" ? (
              <li key={i}>{change}</li>
            ) : (
              <li key={i}>
                {change.text}
                <Columns title={change.text} names={change.names} />
              </li>
            ),
          )}
        </ul>
      ) : null}
      {preview.queries
        .filter((query) => query.before !== null)
        .map((query) => (
          <QueryDifference key={query.id} name={query.name} query={query} />
        ))}
      <details className="history-difference">
        <summary>{t("What this link shows")}</summary>
        {preview.tables.length ? (
          <Names title={t("Reads")} names={preview.tables.map((text) => ({ text }))} />
        ) : null}
        <Controls controls={preview.contents.controls} />
        {preview.contents.cards
          .filter((card) => !card.questionId)
          .map(({ text }, i) => (
            <div key={i} className="sharing__label">
              {text}
            </div>
          ))}
        {preview.contents.questions.map((query) => {
          const cards = preview.contents.cards.filter((card) => card.questionId === query.id);
          return (
            <div key={query.id}>
              {(cards.length ? cards : [{ text: query.name }]).map((card, i) => (
                <div key={i} className="sharing__label">
                  <strong>
                    <CardName card={card} />
                  </strong>
                </div>
              ))}
              {query.outputs.length ? (
                <Columns
                  title={t("Columns of {name}", { name: query.name })}
                  names={query.outputs}
                />
              ) : null}
              <div className={query.native ? "history-sql" : undefined}>{query.text}</div>
            </div>
          );
        })}
      </details>
      {preview.omitted.length ? (
        <div className="sharing__change">
          {t("Left out because they can’t be shared")}
          <ul>
            {preview.omitted.map((card, i) => (
              <li key={i}>
                <CardName card={card} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {preview.repairs?.map((words) => (
        <p key={words} className="sharing__change">
          {words}
        </p>
      ))}
      <p>
        {t(
          "Anyone with the link can see the data you see here, including other values they can choose in the filters.",
        )}
      </p>
    </div>
  );
}

import "./public-links.css";
import {
  type HistoryTarget,
  PUBLIC_LIFETIMES,
  type PublicLink,
  type PublicPreview,
  publicLinkRoutes as routes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call, useMe } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  Loading,
  Select,
  SkeletonText,
  TextArea,
  TextField,
} from "../../ui/index.ts";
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
      return link.ends ? t("Works until {day}", { day: day(link.ends) }) : t("Works");
    case "ended":
      return t("Ended on {day}", { day: day(link.ends ?? "") });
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

/** The list belongs to one item in Share, or to the installation in Admin. */
export function PublicLinks({ target }: { target?: HistoryTarget }) {
  const me = useMe();
  const [action, setAction] = useState<Action | null>(null);
  const list = useQuery({ ...apiQuery(routes.list, { query: target ?? {} }), staleTime: 0 });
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
      {list.isPending ? (
        <Loading label={t("Loading links")}>
          <SkeletonText lines={2} />
        </Loading>
      ) : list.isError ? (
        <div>
          <DialogError error={list.error} />
          <Button onClick={() => void list.refetch()} loading={list.isFetching}>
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
                  <strong>
                    {target
                      ? link.label
                      : t("{name} · {label}", { name: link.name, label: link.label })}
                  </strong>
                  <span>
                    {t("Published by {maker} on {day}", {
                      maker: link.maker,
                      day: day(link.publishedAt),
                    })}
                  </span>
                  {target && link.changed ? (
                    <span className="sharing__change">
                      {t("Shows the version of {day}, changed since", {
                        day: day(link.publishedAt),
                      })}
                    </span>
                  ) : null}
                  <span>
                    {state(link)} · {freshness(link.lifetime)}
                    {!target
                      ? ` · ${link.lastUsed ? t("Last used {day}", { day: day(link.lastUsed) }) : t("Never used")}`
                      : ""}
                  </span>
                </div>
                {active ? (
                  <div className="sharing__buttons">
                    {target && link.changed ? (
                      <Button size="compact" onClick={() => setAction({ kind: "publish", link })}>
                        {t("Publish changes")}
                      </Button>
                    ) : null}
                    {!target && link.makerId !== me.user.id && link.state !== "trash" ? (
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
      {action ? <Review action={action} close={() => setAction(null)} /> : null}
    </div>
  );
}

function Review({ action, close }: { action: Action; close: () => void }) {
  const client = useQueryClient();
  const submit = useSubmit();
  const [address, setAddress] = useState("");
  const [copied, setCopied] = useState<"yes" | "failed">();
  const [label, setLabel] = useState("");
  const [ends, setEnds] = useState("");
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
  const result = useQuery({
    queryKey: ["review-public-link", target, link?.id, link?.revision],
    queryFn: ({ signal }) =>
      call(routes.preview, { body: { ...target, linkId: link?.id } }, { signal }),
    gcTime: 0,
    staleTime: Infinity,
    enabled: !stop,
    retry: false,
  });
  const send = () => {
    const preview = result.data;
    void submit.run(
      async ({ signal }) => {
        if (action.kind === "stop") {
          await call(
            routes.stop,
            { params: { id: action.link.id }, body: { linkRevision: action.link.revision } },
            { signal },
          );
          return null;
        }
        if (!preview) return null;
        const { revision, seal } = preview;
        if (action.kind === "make") {
          const made = await call(
            routes.make,
            { body: { target, revision, seal, label, ends: ends || null, lifetime } },
            { signal },
          );
          return new URL(`/public#${made.token}`, window.location.href).href;
        }
        await call(
          action.kind === "publish" ? routes.publish : routes.takeOver,
          {
            params: { id: action.link.id },
            body: { target, revision, seal, linkRevision: action.link.revision },
          },
          { signal },
        );
        return null;
      },
      {
        done: (url) => {
          void client.invalidateQueries({ queryKey: apiKey(routes.list) });
          if (url) setAddress(url);
          else close();
        },
      },
    );
  };
  return (
    <Dialog
      open
      held={submit.busy}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      size="medium"
      title={address ? t("Public link for “{label}”", { label }) : verb}
    >
      {address ? (
        <div className="app-dialog-form">
          <Field label={t("Copy this address now. You won’t see it again.")}>
            <TextArea readOnly value={address} rows={3} onFocus={(e) => e.currentTarget.select()} />
          </Field>
          {copied === "failed" ? <p role="alert">{t("Select the address and copy it.")}</p> : null}
          <DialogFooter>
            <Button onClick={close}>{t("Done")}</Button>
            <Button
              variant="primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(address);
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
      ) : (
        <div className="app-dialog-form">
          {action.kind === "stop" ? (
            <p>
              {t(
                "“{label}” will stop working for everyone who has the address. You can’t undo this.",
                { label: action.link.label },
              )}
            </p>
          ) : result.isError ? (
            <div>
              <DialogError error={result.error} />
              <Button onClick={() => void result.refetch()} loading={result.isFetching}>
                {t("Retry")}
              </Button>
            </div>
          ) : result.data ? (
            <Summary preview={result.data} />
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
                <Field label={t("Ends at midnight UTC")} optional>
                  <TextField
                    type="date"
                    disabled={submit.busy}
                    value={ends}
                    onChange={(e) => setEnds(e.currentTarget.value)}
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
          ) : !stop && link ? (
            <p>{t("“{label}” keeps its address and will run as you.", { label: link.label })}</p>
          ) : null}
          <DialogError error={submit.error} />
          <DialogFooter>
            <Button disabled={submit.busy} onClick={close}>
              {t("Cancel")}
            </Button>
            <Button
              variant={stop ? "danger" : "primary"}
              loading={submit.busy}
              disabled={!stop && (!result.data || (!link && !label.trim()))}
              onClick={send}
            >
              {verb}
            </Button>
          </DialogFooter>
        </div>
      )}
    </Dialog>
  );
}

function Summary({ preview }: { preview: PublicPreview }) {
  return (
    <div className="sharing__summary">
      <strong>
        {preview.name}
        {preview.target.kind === "dashboard"
          ? t(" · {count} cards", { count: preview.cards })
          : null}
      </strong>
      {preview.tables.length ? (
        <p>{t("Reads {tables}", { tables: preview.tables.join(", ") })}</p>
      ) : null}
      {preview.changes.length ? (
        <ul>
          {preview.changes.map((word) => (
            <li key={word}>{word}</li>
          ))}
        </ul>
      ) : null}
      {preview.queries.map((query) => (
        <QueryDifference key={query.id} name={query.name} query={query} />
      ))}
      {preview.omitted.length ? (
        <p className="sharing__change">
          {t("Left out because they can’t be shared · {names}", {
            names: preview.omitted.join(", "),
          })}
        </p>
      ) : null}
      <p>
        {t(
          "Anyone with the link can see the data you see here, including other values they can choose in the filters.",
        )}
      </p>
    </div>
  );
}

import "./activity.css";
import { type ActivityEvent, AUDIT_ACTIONS, activityRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { useListParts } from "../../../api/index.ts";
import { formatDateTime, formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Combobox,
  Dialog,
  EmptyState,
  ErrorState,
  Loading,
  LoadMore,
  NoAccess,
  PageHeader,
  SkeletonText,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { isForbidden, isNotFound, personQuery } from "../people/data.ts";
import { PersonChooser } from "../permissions/AccessPage.tsx";
import { isKnownKind, kindLabel, sentenceOf, shownName } from "./sentences.ts";

/**
 * Activity: what was done in Novi, newest first, a part at a time, each
 * event a sentence of who did what to whom and when; for one person, or
 * one kind, as the address says. Administrators only: the server decides,
 * and anyone else is told they may not see it.
 */
export function ActivityPage() {
  const search: { person?: string | undefined; kind?: string | undefined } = useSearch({
    strict: false,
  });
  const navigate = useNavigate();
  const person = search.person;
  const kind = search.kind !== undefined && isKnownKind(search.kind) ? search.kind : undefined;
  const go = (next: { person?: string | undefined; kind?: string | undefined }) =>
    void navigate({ to: "/admin/activity", search: { person, kind, ...next } });
  const list = useListParts(
    activityRoutes.list,
    { query: { ...(person ? { person } : {}), ...(kind ? { kind } : {}) } },
    (answer) => answer.events,
    { keep: true },
  );
  const kinds = AUDIT_ACTIONS.map((action) => ({ value: action, label: kindLabel(action) })).sort(
    (a, b) => a.label.localeCompare(b.label),
  );

  return (
    <AdminScreen
      area="activity"
      title={t("Activity")}
      crumbs={[t("Activity")]}
      width="narrow"
      unread={list.unread}
    >
      <PageHeader title={t("Activity")} />
      <div className="activity__filters">
        <PersonFilter id={person} onChange={(id) => go({ person: id })} />
        <Combobox
          value={kind ?? ""}
          onValueChange={(value) => go({ kind: value === "" ? undefined : value })}
          options={[{ value: "", label: t("Every kind") }, ...kinds]}
          searchLabel={t("Search kinds")}
          aria-label={t("Kind")}
          size="compact"
          className="activity__kind"
        />
      </div>
      {list.isPending ? (
        <Loading label={t("Loading the activity")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : list.firstError && list.items.length === 0 && isForbidden(list.firstError) ? (
        <NoAccess what={t("the activity")} />
      ) : list.firstError && list.items.length === 0 ? (
        <ErrorState
          title={t("Novi could not load the activity")}
          error={list.firstError}
          onRetry={list.refetch}
          retrying={list.refetching}
        />
      ) : list.items.length === 0 ? (
        <EmptyState title={t("Nothing was done that matches.")} size="compact" />
      ) : (
        <ol className="activity__events" aria-label={t("Activity")}>
          {list.items.map((event) => (
            <Event key={event.id} event={event} />
          ))}
        </ol>
      )}
      <LoadMore boundary={list.boundary} />
    </AdminScreen>
  );
}

/** One event: its sentence, and when, in words and exactly. */
function Event({ event }: { event: ActivityEvent }) {
  return (
    <li className="activity__event">
      <span className="activity__sentence">{sentenceOf(event)}</span>
      <time className="activity__when" dateTime={event.at} title={formatDateTime(event.at)}>
        {formatRelative(event.at)}
      </time>
    </li>
  );
}

/** Everyone's activity, or one person's, chosen in a dialog that finds them. */
function PersonFilter({
  id,
  onChange,
}: {
  id: string | undefined;
  onChange: (id: string | undefined) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const person = useQuery({ ...personQuery(id ?? ""), enabled: id !== undefined });
  const name =
    id === undefined
      ? t("Everyone")
      : person.data
        ? shownName(person.data.name)
        : isNotFound(person.error)
          ? t("Someone removed")
          : "…";
  return (
    <div className="activity__person">
      <Button
        size="compact"
        onClick={() => setChoosing(true)}
        aria-label={t("Person: {name}", { name })}
      >
        {name}
      </Button>
      {id !== undefined ? (
        <Button size="compact" variant="quiet" onClick={() => onChange(undefined)}>
          {t("Everyone")}
        </Button>
      ) : null}
      <Dialog open={choosing} onOpenChange={setChoosing} title={t("Whose activity")} size="medium">
        <PersonChooser
          onChoose={(chosen) => {
            setChoosing(false);
            onChange(chosen.id);
          }}
        />
      </Dialog>
    </div>
  );
}

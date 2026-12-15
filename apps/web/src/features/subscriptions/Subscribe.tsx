import "./subscriptions.css";
import {
  dashboardRoutes,
  type HistoryTarget,
  type Parameter,
  type ParameterValues,
  questionRoutes,
  subscriptionRoutes as routes,
  type SubscriptionRow,
  type SubscriptionSpec,
  tagParameter,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call, useMe } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Checkbox,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  Link,
  Loading,
  Select,
  SkeletonText,
  TextField,
  useToast,
} from "../../ui/index.ts";
import { FilterBar, type FilterBarProps } from "../dashboards/filterbar/FilterBar.tsx";
import { When } from "./Schedule.tsx";

/** Check when the menu opens, without loading people or groups. */
export function useSubscriptionEntry(kind: HistoryTarget["kind"], id?: string) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({ ...apiQuery(routes.status), enabled: open && !!id, staleTime: 0 });
  const failed = data?.failed.some((item) => item.kind === kind && item.id === id);
  return {
    onOpenChange: setOpen,
    label: failed ? t("Subscribe · Delivery failed") : t("Subscribe"),
  };
}

interface Props {
  item: HistoryTarget;
  tabId?: string | null;
  parameters?: readonly Parameter[];
  values?: ParameterValues;
  sourceFor?: FilterBarProps["sourceFor"];
  edit?: SubscriptionRow;
  close: () => void;
}

/** Create from the open item's tab and filters or edit a frozen account row. */
export function Subscribe({ item, tabId, parameters, values, sourceFor, edit, close }: Props) {
  const me = useMe();
  const client = useQueryClient();
  const submit = useSubmit();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [fields] = useState(parameters);
  const [spec, setSpec] = useState<SubscriptionSpec>(
    () =>
      edit?.spec ?? {
        version: 1,
        channel: "",
        item,
        tabId: tabId ?? null,
        parameters: Object.fromEntries(
          (parameters ?? []).map((p) => [
            p.id,
            Object.hasOwn(values ?? {}, p.id) ? (values?.[p.id] ?? null) : (p.default ?? null),
          ]),
        ),
        csv: false,
        schedule: { frequency: "weekly", days: [1], hour: 9, minute: 0 },
        people: [me.user.id],
        groups: [],
      },
  );
  const read = useQuery({
    queryKey: [...apiKey(routes.options), spec.item, edit?.id, fields],
    queryFn: async ({ signal }) => {
      const options = await call(routes.options, { body: spec.item }, { signal });
      const input = { params: { id: spec.item.id } };
      const filters =
        fields ??
        (spec.item.kind === "dashboard"
          ? (await call(dashboardRoutes.get, input, { signal })).parameters
          : await call(questionRoutes.get, input, { signal }).then((q) =>
              q.query.type === "native" ? q.query.tags.map((tag) => tagParameter(tag)) : [],
            ));
      return { ...options, filters: filters ?? [] };
    },
    refetchOnMount: "always",
  });
  const data = read.data;
  const channel = spec.channel || data?.channels[0]?.id || "";
  const change = (patch: Partial<SubscriptionSpec>) =>
    setSpec((before) => ({ ...before, ...patch }));
  const toggle = (field: "people" | "groups", id: string, on: boolean) =>
    change({ [field]: on ? [...spec[field], id] : spec[field].filter((i) => i !== id) });
  const choices = [
    ...(data?.people ?? [])
      .filter((p) => p.id !== me.user.id)
      .map((p) => ({ ...p, field: "people" as const })),
    ...(data?.groups ?? []).map((g) => ({ ...g, field: "groups" as const })),
  ];
  const save = () => {
    const body = {
      edit: edit ? { id: edit.id, revision: edit.revision } : null,
      spec: { ...spec, channel },
    };
    void submit.run(({ signal }) => call(routes.save, { body }, { signal }), {
      done: () => {
        for (const route of [routes.all, routes.list, routes.options, routes.status])
          void client.invalidateQueries({ queryKey: apiKey(route) });
        close();
        toast({ title: edit ? t("Subscription saved") : t("Subscribed") });
      },
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      held={submit.busy}
      title={edit ? t("Edit subscription") : t("Subscribe")}
    >
      {read.isError ? (
        <ErrorState
          title={t("Could not load subscription choices")}
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : !data ? (
        <Loading label={t("Loading choices")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : !data.channels.length ? (
        <p>
          {me.isAdmin ? (
            <Link to="/admin/subscriptions">{t("Set up and test delivery in Admin")}</Link>
          ) : (
            t("Ask an administrator to set up delivery.")
          )}
        </p>
      ) : (
        <>
          <fieldset className="reports__form" disabled={submit.busy}>
            {data.failure ? <p role="alert">{data.failure}</p> : null}
            {data.channels.length > 1 ? (
              <Field label={t("Send by")}>
                <Select
                  value={channel}
                  options={data.channels.map((c) => ({ value: c.id, label: c.name }))}
                  onValueChange={(channel) => change({ channel })}
                />
              </Field>
            ) : null}
            <When
              schedule={spec.schedule}
              zone={data.zone}
              change={(schedule) => change({ schedule })}
            />
            {data.filters.length ? (
              <FilterBar
                parameters={data.filters}
                values={spec.parameters}
                onChange={(p, v) =>
                  change({
                    parameters: {
                      ...spec.parameters,
                      [p.id]: v === undefined ? (p.default ?? null) : v,
                    },
                  })
                }
                onReset={() =>
                  change({
                    parameters: Object.fromEntries(
                      data.filters.map((p) => [p.id, p.default ?? null]),
                    ),
                  })
                }
                opened={null}
                editing={false}
                timeZone={data.zone}
                sourceFor={sourceFor ?? (() => null)}
              />
            ) : null}
            {spec.item.kind === "question" ? (
              <Checkbox checked={spec.csv} onCheckedChange={(csv) => change({ csv })}>
                {t("Attach all rows as CSV")}
              </Checkbox>
            ) : null}
            <Checkbox
              checked={spec.people.includes(me.user.id)}
              onCheckedChange={(on) => toggle("people", me.user.id, on)}
            >
              {t("Send to me")}
            </Checkbox>
            {choices.length ? (
              <>
                <Field label={t("People and groups")}>
                  <TextField
                    type="search"
                    placeholder={t("Search")}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </Field>
                <div className="reports__people">
                  {choices
                    .filter((p) => p.name.toLowerCase().includes(search.toLowerCase()))
                    .map((p) => (
                      <Checkbox
                        key={p.id}
                        checked={spec[p.field].includes(p.id)}
                        onCheckedChange={(on) => toggle(p.field, p.id, on)}
                      >
                        {p.name}
                        {p.field === "groups" ? t(" (group)") : ""}
                      </Checkbox>
                    ))}
                </div>
              </>
            ) : null}
          </fieldset>
          {submit.error ? <DialogError error={submit.error} /> : null}
          <DialogFooter>
            <Button onClick={close} disabled={submit.busy}>
              {t("Cancel")}
            </Button>
            <Button
              variant="primary"
              loading={submit.busy}
              disabled={!spec.people.length && !spec.groups.length}
              onClick={save}
            >
              {edit ? t("Save") : t("Subscribe")}
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}

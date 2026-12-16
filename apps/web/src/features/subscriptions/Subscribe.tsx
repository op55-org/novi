import "./subscriptions.css";
import {
  dashboardRoutes,
  type HistoryTarget,
  type Parameter,
  type ParameterValues,
  questionRoutes,
  type RouteResponse,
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
  useToast,
} from "../../ui/index.ts";
import { FilterBar } from "../dashboards/filterbar/FilterBar.tsx";
import { filterValuesSource } from "../dashboards/saved-values.ts";
import { Recipients } from "./Recipients.tsx";
import { When } from "./Schedule.tsx";

/** Check when the menu opens, without loading people or groups. */
export function useSubscriptionEntry(kind: HistoryTarget["kind"], id?: string) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({ ...apiQuery(routes.status), enabled: open && !!id, staleTime: 0 });
  const failed = data?.failed.some((item) => item.kind === kind && item.id === id);
  return {
    onOpenChange: setOpen,
    label:
      data?.ready === false
        ? t("Subscribe · Delivery isn’t set up")
        : failed
          ? t("Subscribe · Delivery failed")
          : t("Subscribe"),
  };
}

interface Props {
  item: HistoryTarget;
  tabId?: string | null;
  parameters?: readonly Parameter[];
  values?: ParameterValues;
  edit?: SubscriptionRow;
  close: () => void;
}

/** Create from the open item's tab and filters or edit a frozen account row. */
export function Subscribe(props: Props) {
  if (!props.edit) return <Editor {...props} />;
  return <Edit {...props} edit={props.edit} />;
}
function Edit(props: Props & { edit: SubscriptionRow }) {
  const read = useQuery({
    ...apiQuery(routes.definition, { params: { id: props.edit.id } }),
    gcTime: 0,
    staleTime: 0,
  });
  if (read.data) return <Editor {...props} definition={read.data} />;
  return (
    <Dialog
      open
      title={t("Edit subscription")}
      onOpenChange={(open) => {
        if (!open) props.close();
      }}
    >
      {read.isError ? (
        <ErrorState
          title={t("Could not load subscription")}
          error={read.error}
          onRetry={() => void read.refetch()}
        />
      ) : (
        <Loading label={t("Loading subscription")}>
          <SkeletonText lines={3} />
        </Loading>
      )}
    </Dialog>
  );
}
function Editor({
  item,
  tabId,
  parameters,
  values,
  edit,
  definition,
  close,
}: Props & { definition?: RouteResponse<typeof routes.definition> }) {
  const me = useMe();
  const client = useQueryClient();
  const submit = useSubmit();
  const toast = useToast();
  const [revision] = useState(definition?.revision);
  const [fields] = useState(parameters);
  const [spec, setSpec] = useState<SubscriptionSpec>(
    () =>
      definition?.spec ?? {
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
  const preview = useQuery({
    queryKey: [...apiKey(routes.preview), spec.schedule],
    queryFn: ({ signal }) => call(routes.preview, { body: spec.schedule }, { signal }),
    enabled: !!read.data?.channels.length,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: 5000,
  });
  const data = read.data;
  const channel = spec.channel || data?.channels[0]?.id || "";
  const change = (patch: Partial<SubscriptionSpec>) =>
    setSpec((before) => ({ ...before, ...patch }));
  const toggle = (field: "people" | "groups", id: string, on: boolean) =>
    change({ [field]: on ? [...spec[field], id] : spec[field].filter((i) => i !== id) });
  const save = () => {
    const body = {
      edit: edit && revision !== undefined ? { id: edit.id, revision } : null,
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
              preview={preview.isError ? undefined : preview.data}
              change={(schedule) => change({ schedule })}
            />
            {preview.isError ? <DialogError error={preview.error} /> : null}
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
                timeZone={preview.data?.zone ?? data.zone}
                sourceFor={(p) =>
                  spec.item.kind === "dashboard"
                    ? filterValuesSource(spec.item.id, p, spec.parameters)
                    : null
                }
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
            <Recipients spec={spec} toggle={toggle} others={data.others} definition={definition} />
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

import "./subscriptions.css";
import {
  dashboardRoutes,
  type HistoryTarget,
  isNoviError,
  type Parameter,
  type ParameterValues,
  questionRoutes,
  type RouteInput,
  type RouteResponse,
  subscriptionRoutes as routes,
  type SubscriptionRow,
  type SubscriptionSpec,
  tagParameter,
} from "@novi/core";
import { hasValue } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Mail } from "lucide-react";
import { useState } from "react";
import { apiKey, apiQuery, call, useMe } from "../../api/index.ts";
import { lateLine, useSubmit } from "../../app/saving.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  ErrorState,
  Field,
  Link,
  Loading,
  type MenuEntry,
  Select,
  SkeletonText,
  useToast,
} from "../../ui/index.ts";
import { FilterBar } from "../dashboards/filterbar/FilterBar.tsx";
import { currentValue } from "../dashboards/filters.ts";
import { filterValuesSource } from "../dashboards/saved-values.ts";
import { Recipients } from "./Recipients.tsx";
import { When } from "./Schedule.tsx";

/**
 * What the menu of a question or a dashboard offers of subscriptions, known
 * before it opens: `subscribe`, where Novi can send reports; otherwise, for
 * an administrator, `setUp`, for the menu's end, which leads to where that
 * is set up.
 */
export function useSubscriptionEntries(
  kind: HistoryTarget["kind"],
  id: string | undefined,
  onSubscribe: () => void,
): { subscribe: MenuEntry[]; setUp: MenuEntry[] } {
  const { delivery, isAdmin } = useMe();
  const navigate = useNavigate();
  const { data } = useQuery({ ...apiQuery(routes.status), enabled: delivery && !!id });
  if (!id) return { subscribe: [], setUp: [] };
  if (!delivery) {
    const setUp: MenuEntry = {
      label: t("Set up email"),
      icon: <Mail aria-hidden />,
      onSelect: () => void navigate({ to: "/admin/subscriptions" }),
    };
    return { subscribe: [], setUp: isAdmin ? [{ kind: "separator" }, setUp] : [] };
  }
  const failed = data?.failed.some((item) => item.kind === kind && item.id === id);
  const subscribe: MenuEntry = {
    label: failed ? t("Subscribe · Needs attention") : t("Subscribe"),
    icon: <Mail aria-hidden />,
    onSelect: onSubscribe,
  };
  return { subscribe: [subscribe], setUp: [] };
}

/** What a save sends, held as it was asked about while a person answers. */
type SaveBody = RouteInput<typeof routes.save>["body"];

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
  const [removing, setRemoving] = useState<string | null>(null);
  const [widening, setWidening] = useState<{ filters: Parameter[]; body: SaveBody } | null>(null);
  // Filters a person agreed to save without; a save that fails does not ask again.
  const [agreed, setAgreed] = useState<readonly string[]>([]);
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
    queryKey: [...apiKey(routes.options), spec.item, edit?.id],
    queryFn: async ({ signal }) => {
      const options = await call(routes.options, { body: spec.item }, { signal });
      const input = { params: { id: spec.item.id } };
      if (spec.item.kind === "dashboard") {
        const dashboard = await call(dashboardRoutes.get, input, { signal });
        return { ...options, filters: dashboard.parameters, tabs: dashboard.tabs };
      }
      const { query } = await call(questionRoutes.get, input, { signal });
      return {
        ...options,
        filters: query.type === "native" ? query.tags.map((tag) => tagParameter(tag)) : [],
        tabs: [],
      };
    },
    refetchOnMount: "always",
  });
  const previewKey = [...apiKey(routes.preview), spec.schedule, edit?.id];
  const preview = useQuery({
    queryKey: previewKey,
    queryFn: ({ signal }) =>
      call(
        routes.preview,
        { body: { schedule: spec.schedule, edit: edit?.id ?? null } },
        { signal },
      ),
    enabled: !!read.data?.channels.length,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: 5000,
  });
  // What saving leads to, as the page says it: a save goes with it, and waits for it.
  const foreseen = preview.isError ? undefined : preview.data;
  const data = read.data;
  const missingTab =
    data &&
    (data.tabs.length ? !data.tabs.some((tab) => tab.id === spec.tabId) : spec.tabId !== null);
  const filterIds = new Set(data?.filters.map((p) => p.id));
  const missing = Object.entries(spec.parameters).filter(([id]) => !filterIds.has(id));
  const available = Object.fromEntries(
    Object.entries(spec.parameters).filter(([id]) => filterIds.has(id)),
  );
  // A report keeps something for every filter: neither a value nor a default is how one starts.
  const started = (data?.filters ?? []).filter(
    (p) => !hasValue(available[p.id]) && !hasValue(p.default),
  );
  const given = Object.fromEntries(
    Object.entries(available).filter(([id]) => !started.some((p) => p.id === id)),
  );
  const channel = spec.channel || data?.channels[0]?.id || "";
  const change = (patch: Partial<SubscriptionSpec>) =>
    setSpec((before) => ({ ...before, ...patch }));
  const toggle = (field: "people" | "groups", id: string, on: boolean) =>
    change({ [field]: on ? [...spec[field], id] : spec[field].filter((i) => i !== id) });
  const save = () => {
    if (!foreseen) return;
    const { nextAt, due } = foreseen;
    const body: SaveBody = {
      edit: edit && revision !== undefined ? { id: edit.id, revision } : null,
      spec: { ...spec, channel },
      expected: { nextAt, due },
    };
    // A filter the item no longer has was asked about when it was removed.
    const saved = definition?.spec.parameters;
    const dropped = (saved && data ? data.filters : []).filter(
      (p) =>
        hasValue(currentValue(p, saved ?? {})) &&
        !hasValue(currentValue(p, spec.parameters)) &&
        !agreed.includes(p.id),
    );
    if (dropped.length) setWidening({ filters: dropped, body });
    else send(body);
  };
  const send = (body: SaveBody) => {
    const work = async ({ signal }: { signal: AbortSignal }) => {
      try {
        return await call(routes.save, { body }, { signal });
      } catch (error) {
        // Refused because the preview no longer holds: what does is shown, to be confirmed.
        const now = routes.preview.response.safeParse(isNoviError(error) ? error.details : null);
        if (now.success) {
          await client.cancelQueries({ queryKey: previewKey });
          client.setQueryData(previewKey, now.data);
        }
        throw error;
      }
    };
    void submit.run(work, {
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
      late={lateLine(submit)}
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
              preview={foreseen}
              change={(schedule) => change({ schedule })}
            />
            {preview.isError ? <DialogError error={preview.error} /> : null}
            {missingTab ? (
              <p role="alert">
                {spec.tabId
                  ? t("Unavailable tab. Choose what to send instead.")
                  : t("This dashboard has tabs. Choose one to send.")}
              </p>
            ) : null}
            {data.tabs.length ? (
              <Field label={t("Dashboard tab")}>
                <Select
                  value={missingTab ? "" : spec.tabId}
                  placeholder={t("Choose a tab")}
                  options={data.tabs.map((tab) => ({ value: tab.id, label: tab.name }))}
                  onValueChange={(tabId) => change({ tabId })}
                />
              </Field>
            ) : missingTab ? (
              <Button onClick={() => change({ tabId: null })}>{t("Use the dashboard")}</Button>
            ) : null}
            {missing.map(([id, value]) => (
              <div className="reports__gone" key={id}>
                <p>
                  {t("Unavailable filter · {id} · {value}", {
                    id,
                    value: typeof value === "string" ? value : JSON.stringify(value),
                  })}
                </p>
                <Button size="compact" onClick={() => setRemoving(id)}>
                  {t("Remove filter")}
                </Button>
              </div>
            ))}
            {data.filters.length ? (
              <FilterBar
                parameters={data.filters}
                values={given}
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
                    parameters: {
                      ...spec.parameters,
                      ...Object.fromEntries(data.filters.map((p) => [p.id, p.default ?? null])),
                    },
                  })
                }
                opened={null}
                editing={false}
                timeZone={preview.data?.zone ?? data.zone}
                sourceFor={(p) =>
                  spec.item.kind === "dashboard"
                    ? filterValuesSource(spec.item.id, p, available)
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
          {removing !== null ? (
            <ConfirmDialog
              open
              title={t("Remove filter “{id}”?", { id: removing })}
              description={t(
                "Without this filter the report may include more rows for everyone who receives it.",
              )}
              confirmLabel={t("Remove and continue")}
              onOpenChange={(open) => {
                if (!open) setRemoving(null);
              }}
              onConfirm={async () => {
                const parameters = { ...spec.parameters };
                delete parameters[removing];
                change({ parameters });
              }}
            />
          ) : null}
          {widening ? (
            <ConfirmDialog
              open
              title={t("Save without {names}?", {
                names: new Intl.ListFormat(locale(), { type: "conjunction" }).format(
                  widening.filters.map((p) => p.name),
                ),
              })}
              description={t("The report may include more rows for everyone who receives it.")}
              confirmLabel={
                widening.filters.length === 1 ? t("Save without it") : t("Save without them")
              }
              onOpenChange={(open) => {
                if (!open) setWidening(null);
              }}
              onConfirm={async () => {
                setAgreed([...agreed, ...widening.filters.map((p) => p.id)]);
                send(widening.body);
              }}
            />
          ) : null}
          {submit.error ? <DialogError error={submit.error} /> : null}
          <DialogFooter>
            <Button onClick={close} disabled={submit.busy}>
              {t("Cancel")}
            </Button>
            <Button
              variant="primary"
              loading={submit.busy}
              disabled={
                !foreseen ||
                !!missingTab ||
                missing.length > 0 ||
                (!spec.people.length && !spec.groups.length)
              }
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

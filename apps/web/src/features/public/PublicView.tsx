import "../dashboards/dashboard.css";
import "./public.css";
import {
  CLOSED_LINK,
  col,
  isNoviError,
  NoviError,
  type ParameterValues,
  type PublicPage,
  type ResultSet,
  visitorRoutes,
} from "@novi/core";
import { parameterFilter } from "@novi/query";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type ApiClient, createApiClient } from "../../api/client.ts";
import { t } from "../../i18n/index.ts";
import { Button, Loading, SkeletonText, TooltipProvider } from "../../ui/index.ts";
import { DashboardTabs } from "../dashboards/DashboardTabs.tsx";
import { currentTab } from "../dashboards/document.ts";
import { FilterBar } from "../dashboards/filterbar/FilterBar.tsx";
import { needsValue } from "../dashboards/filters.ts";
import { ViewGrid } from "../dashboards/grid/ViewGrid.tsx";
import { DEFAULT_SIZES, readingOrder } from "../dashboards/layout.ts";
import { StaticCard } from "../dashboards/StaticCard.tsx";
import { drawingShape, phoneHeight } from "../dashboards/shape.ts";
import {
  useVisualizationRegistry,
  VisualizationRegistryProvider,
} from "../visualization/registry.tsx";
import { Visualization } from "../visualization/Visualization.tsx";

type Question = Extract<PublicPage["cards"][number], { kind: "question" }>;

/** One isolated client per fragment. The token is never in a URL, a query key or persistent storage. */
export function PublicView({
  token,
  visualizations,
}: {
  token: string;
  /** The visualizations its cards are drawn with; the built-in ones when absent. */
  visualizations?: VisualizationRegistry | undefined;
}) {
  const [closed, setClosed] = useState(false);
  const [reading, setReading] = useState({ number: 0, automatic: false, blocked: false });
  const reload = () =>
    setReading((r) => ({ number: r.number + 1, automatic: false, blocked: false }));
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            gcTime: 0,
          },
        },
      }),
  );
  const [registry] = useState(
    () => visualizations ?? createVisualizationRegistry(builtinVisualizations()),
  );
  const [api] = useState(() => {
    const visitor = createApiClient({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("X-Novi-Link", token);
        const response = await fetch(url, {
          ...init,
          headers,
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
        });
        if (!init?.signal?.aborted) {
          if (response.status === 404) setClosed(true);
          if (response.status === 409 && init?.method === "POST") {
            // All cards and choice lists belong to this reading. Abort together
            // before another response can schedule a second document read.
            visitor.endRequests();
            setReading((r) => ({ number: r.number + 1, automatic: true, blocked: r.automatic }));
          }
        }
        return response;
      },
    });
    return visitor;
  });
  useEffect(
    () => () => {
      api.endRequests();
      client.clear();
    },
    [api, client],
  );
  return (
    <QueryClientProvider client={client}>
      <VisualizationRegistryProvider registry={registry}>
        <TooltipProvider>
          {closed ? (
            <main className="public-state">
              <p>{CLOSED_LINK}</p>
            </main>
          ) : (
            <Page api={api} reading={reading.number} blocked={reading.blocked} reload={reload} />
          )}
        </TooltipProvider>
      </VisualizationRegistryProvider>
    </QueryClientProvider>
  );
}

function Page({
  api,
  reading,
  blocked,
  reload,
}: {
  api: ApiClient;
  reading: number;
  blocked: boolean;
  reload: () => void;
}) {
  const [selected, select] = useState<string>();
  const [values, setValues] = useState<ParameterValues>({});
  const registry = useVisualizationRegistry();
  const query = useQuery({
    queryKey: ["page", reading],
    enabled: !blocked,
    queryFn: ({ signal }) => api.call(visitorRoutes.page, {}, { signal }),
  });
  const title = query.data?.name;
  useEffect(() => {
    document.title = title ?? t("Shared view");
    return () => {
      document.title = t("Shared view");
    };
  }, [title]);
  if (blocked || (reading > 0 && query.isError))
    return (
      <main className="public-state">
        <p>{t("This page changed. Reload it to see the latest version.")}</p>
        <Button onClick={reload}>{t("Reload")}</Button>
      </main>
    );
  if (query.isPending)
    return (
      <main className="public-page">
        <Loading label={t("Loading")}>
          <SkeletonText lines={3} />
        </Loading>
      </main>
    );
  if (query.isError)
    return (
      <main className="public-state">
        <p>{busy(query.error) ?? t("The page could not be loaded.")}</p>
        <Button loading={query.isFetching} onClick={() => void query.refetch()}>
          {t("Retry")}
        </Button>
      </main>
    );
  const page = query.data;
  // A removed filter must not return with its old value on a later publication.
  const choices = Object.entries(values).filter(([id, value]) => {
    const parameter = page.parameters.find((p) => p.id === id);
    if (!parameter) return false;
    const filter = parameterFilter(parameter, col("value"), value);
    return !filter || !("error" in filter);
  });
  if (choices.length !== Object.keys(values).length) {
    setValues(Object.fromEntries(choices));
    return null;
  }

  const tab = currentTab(page.tabs, selected);
  const items = readingOrder(page.cards.filter((c) => !tab || c.tabId === tab)).map((c) => ({
    ...c,
    phoneHeight: phoneHeight(
      // A visitor receives no saved column metadata. Keep compact automatic cards
      // at the height their author chose, without moving the grid when rows arrive.
      c.kind !== "question"
        ? c.kind
        : c.visualization.type === "auto" && c.h <= DEFAULT_SIZES.number.h
          ? "number"
          : drawingShape(registry, c.visualization, []),
    ),
  }));
  const single = page.kind === "question";
  return (
    <main className="dash public-page" data-single={single ? "" : undefined}>
      <h1>{page.name}</h1>
      <FilterBar
        parameters={page.parameters}
        values={values}
        timeZone={page.timeZone}
        editing={false}
        opened={null}
        onChange={(p, value) =>
          setValues((current) => {
            const next = { ...current };
            if (value === undefined) delete next[p.id];
            else next[p.id] = value;
            return next;
          })
        }
        onReset={() => setValues({})}
        sourceFor={(p) =>
          p.values
            ? {
                key: ["public-values", page.publicationId, p.id, values],
                whole: true,
                list: (search, limit, signal) =>
                  api.call(
                    visitorRoutes.values,
                    {
                      body: {
                        publicationId: page.publicationId,
                        filterId: p.id,
                        parameters: values,
                        search,
                        limit,
                      },
                    },
                    { signal },
                  ),
              }
            : null
        }
      />
      <DashboardTabs
        tabs={page.tabs}
        current={tab}
        onSelect={select}
        editing={false}
        dispatch={() => {}}
        cardCount={(id) => page.cards.filter((c) => c.tabId === id).length}
      />
      <ViewGrid
        items={items}
        renderItem={(id) => {
          const card = items.find((c) => c.id === id);
          if (!card) return null;
          if (card.kind !== "question") return <StaticCard card={card} />;
          return <Answer api={api} card={card} values={values} page={page} />;
        }}
      />
      {!items.length ? <p>{t("Nothing here yet.")}</p> : null}
    </main>
  );
}

function busy(error: unknown) {
  return isNoviError(error) && error.code === "rate-limited"
    ? t("Busy. Try again in a moment.")
    : null;
}

function Answer({
  api,
  card,
  values,
  page,
}: {
  api: ApiClient;
  card: Question;
  values: ParameterValues;
  page: PublicPage;
}) {
  const element = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !element.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setSeen(true);
      },
      { rootMargin: "100% 0px" },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [seen]);
  const missing = page.parameters.some((p) => card.filters.includes(p.id) && needsValue(p, values));
  const parameters = Object.fromEntries(
    Object.entries(values).filter(([id]) => card.filters.includes(id)),
  );
  const body = { cardId: card.id, publicationId: page.publicationId, parameters };
  const query = useQuery({
    queryKey: ["answer", body],
    enabled: seen && !missing,
    queryFn: async ({ signal }) => {
      let answer: ResultSet | undefined;
      await api.runStream(visitorRoutes.run.path, body, {
        signal,
        onEvent: (event) => {
          if (event.type === "result") answer = event.result;
          if (event.type === "error")
            throw new NoviError(
              event.error.code === "rate-limited" ? "rate-limited" : "unavailable",
              event.error.message,
            );
        },
      });
      if (!answer) throw new Error("The answer did not arrive.");
      return answer;
    },
  });
  const error = query.error;
  return (
    <section ref={element} className="dash-card" aria-label={card.title}>
      {page.kind === "dashboard" ? (
        <header className="dash-card__header">
          <h2 className="dash-card__title">{card.title}</h2>
        </header>
      ) : null}
      <div className="dash-card__body">
        {missing ? (
          <p className="dash-card__state">{t("Choose a value for the required filter.")}</p>
        ) : error ? (
          <div className="dash-card__state">
            <span>{busy(error) ?? t("This question cannot be shown.")}</span>
            <Button
              size="compact"
              variant="quiet"
              onClick={() => void query.refetch()}
              loading={query.isFetching}
            >
              {t("Retry")}
            </Button>
          </div>
        ) : (
          <Visualization
            visitor
            {...card.visualization}
            label={card.title}
            run={query.data ? { status: "done", result: query.data } : { status: "waiting" }}
          />
        )}
      </div>
    </section>
  );
}

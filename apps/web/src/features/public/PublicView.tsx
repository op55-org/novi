import "../dashboards/dashboard.css";
import "./public.css";
import {
  CLOSED_LINK,
  isNoviError,
  NoviError,
  type ParameterValues,
  type PublicPage,
  type ResultSet,
  visitorRoutes,
} from "@novi/core";
import { unmetNeed, visitorMayAsk } from "@novi/query";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import {
  keepPreviousData,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  type FocusEvent,
  type MouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type ApiClient, createApiClient } from "../../api/client.ts";
import { t } from "../../i18n/index.ts";
import { Button, Loading, SkeletonText, TooltipProvider } from "../../ui/index.ts";
import { CardNeeds } from "../dashboards/cards/CardNeeds.tsx";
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
import { SignedInProvider } from "../visualization/signedIn.tsx";
import { Visualization } from "../visualization/Visualization.tsx";
import { CardLine } from "./line.ts";

type Question = Extract<PublicPage["cards"][number], { kind: "question" }>;

/** Why a copy's requests are stopped: the link was published again, and a new copy is read, or it closed. */
const REPLACED = new DOMException("The page is no longer this one.", "AbortError");

/**
 * What a card or a list asks of its copy of the page. Asked of a copy that
 * has been replaced, it neither comes nor fails: what asked goes on waiting
 * until the new copy asks in its place.
 */
async function ofCopy<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error === REPLACED || (isNoviError(error) && error.code === "conflict")) {
      return new Promise<T>(() => {});
    }
    throw error;
  }
}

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
  const [{ api, line }] = useState(() => {
    const line = new CardLine();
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
          const replaced = response.status === 409 && init?.method === "POST";
          if (response.status === 404 || replaced) {
            // All cards and choice lists belong to this reading. Abort together
            // before another response can schedule a second document read, or
            // another card be asked of a link that closed.
            visitor.endRequests(REPLACED);
            line.drop(REPLACED);
          }
          if (response.status === 404) setClosed(true);
          if (replaced) {
            setReading((r) => ({ number: r.number + 1, automatic: true, blocked: r.automatic }));
          }
        }
        return response;
      },
    });
    return { api: visitor, line };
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
      <SignedInProvider signedIn={false}>
        <VisualizationRegistryProvider registry={registry}>
          <TooltipProvider>
            {closed ? (
              <main className="public-state">
                <p>{CLOSED_LINK}</p>
              </main>
            ) : (
              <Page
                api={api}
                line={line}
                reading={reading.number}
                automatic={reading.automatic}
                blocked={reading.blocked}
                reload={reload}
              />
            )}
          </TooltipProvider>
        </VisualizationRegistryProvider>
      </SignedInProvider>
    </QueryClientProvider>
  );
}

/**
 * Keeps the keyboard's place as a new copy takes the old one's. What had
 * focus stays, and keeps it, wherever the new copy has it too. Where it went
 * (a value of an open filter, whose list is read again; a filter there is no
 * more), focus goes to the filter it was in, if that is still open, or else
 * to the page: never to the top of the document.
 */
function useKeptPlace(publicationId: string | undefined) {
  const page = useRef<HTMLElement>(null);
  const last = useRef<{ element: Element; filter: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    const was = last.current;
    if (!was || was.element.isConnected || document.activeElement !== document.body) return;
    const place = was.filter?.isConnected ? was.filter : page.current;
    place?.focus({ preventScroll: true });
  }, [publicationId]);
  return {
    ref: page,
    // An open filter, though drawn over the page, is within it here too.
    onFocusCapture: ({ target }: FocusEvent) => {
      last.current = { element: target, filter: target.closest<HTMLElement>("[role=dialog]") };
    },
  };
}

/**
 * The page as its publisher last published it. When it is published again,
 * the copy on screen stays while the new one is read, out of date: it takes
 * no clicks and asks for nothing more. The new copy then takes its place in
 * one step, so focus and an open filter stay where what they are on remains.
 */
function Page({
  api,
  line,
  reading,
  automatic,
  blocked,
  reload,
}: {
  api: ApiClient;
  line: CardLine;
  reading: number;
  /** Whether the page is being read again of itself, not because someone asked. */
  automatic: boolean;
  blocked: boolean;
  reload: () => void;
}) {
  const [selected, select] = useState<string>();
  const [values, setValues] = useState<ParameterValues>({});
  const [opened, setOpened] = useState<{ id: string; nonce: number } | null>(null);
  const registry = useVisualizationRegistry();
  const query = useQuery({
    queryKey: ["page", reading],
    enabled: !blocked,
    queryFn: ({ signal }) => api.call(visitorRoutes.page, {}, { signal }),
    placeholderData: automatic ? keepPreviousData : undefined,
  });
  const outdated = query.isPlaceholderData;
  const place = useKeptPlace(query.data?.publicationId);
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
  // A removed filter or choice must not return with its old value on a later publication.
  const choices = Object.entries(values).filter(([id, value]) => {
    const parameter = page.parameters.find((p) => p.id === id);
    return parameter !== undefined && visitorMayAsk(parameter, value);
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
    <main
      {...place}
      tabIndex={-1}
      className="dash public-page"
      data-single={single ? "" : undefined}
      aria-busy={outdated || undefined}
      onClickCapture={outdated ? stop : undefined}
    >
      <p className="visually-hidden" role="status">
        {outdated ? t("Loading the latest version") : null}
      </p>
      <h1>{page.name}</h1>
      <FilterBar
        parameters={page.parameters}
        values={values}
        timeZone={page.timeZone}
        editing={false}
        opened={opened}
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
                  ofCopy(
                    outdated
                      ? Promise.reject(REPLACED)
                      : api.call(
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
                  ),
              }
            : null
        }
      />
      <DashboardTabs
        tabs={page.tabs}
        current={tab}
        onSelect={(id) => {
          if (!outdated) select(id);
        }}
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
          return (
            <Answer
              api={api}
              line={line}
              card={card}
              values={values}
              page={page}
              outdated={outdated}
              onChoose={(id) => setOpened((before) => ({ id, nonce: (before?.nonce ?? 0) + 1 }))}
            />
          );
        }}
      />
      {!items.length ? <p>{t("Nothing here yet.")}</p> : null}
    </main>
  );
}

/** Takes a click before anything it was meant for. */
function stop(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function busy(error: unknown) {
  return isNoviError(error) && error.code === "rate-limited"
    ? t("Busy. Try again in a moment.")
    : null;
}

function Answer({
  api,
  line,
  card,
  values,
  page,
  outdated,
  onChoose,
}: {
  api: ApiClient;
  line: CardLine;
  card: Question;
  values: ParameterValues;
  page: PublicPage;
  outdated: boolean;
  /** Opens a filter's control. */
  onChoose: (filterId: string) => void;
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
  // The filter whose value the card waits for: a required one, or one that gives what it needs.
  const lacking =
    page.parameters.find((p) => card.filters.includes(p.id) && needsValue(p, values)) ??
    unmetNeed(
      (card.needs ?? []).map(({ filters, hasDefault }) => ({
        hasDefault,
        filters: filters.flatMap((id) => page.parameters.filter((p) => p.id === id)),
      })),
      values,
    )?.filter;
  const parameters = Object.fromEntries(
    Object.entries(values).filter(([id]) => card.filters.includes(id)),
  );
  const body = { cardId: card.id, publicationId: page.publicationId, parameters };
  const query = useQuery({
    queryKey: ["answer", body],
    enabled: seen && !lacking && !outdated,
    queryFn: async ({ signal }) => {
      let answer: ResultSet | undefined;
      const run = () =>
        api.runStream(visitorRoutes.run.path, body, {
          signal,
          onEvent: (event) => {
            if (event.type === "result") answer = event.result;
            if (event.type === "error") {
              const { code, message } = event.error;
              const told = code === "rate-limited" || code === "invalid-query";
              throw new NoviError(told ? code : "unavailable", message);
            }
          },
        });
      await ofCopy(line.ask(element.current, signal, run));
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
        {lacking ? (
          <div className="dash-card__state">
            <CardNeeds lack={{ filter: lacking }} onChoose={onChoose} />
          </div>
        ) : isNoviError(error) && error.code === "invalid-query" ? (
          <p className="dash-card__state">{error.message}</p>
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
            {...card.visualization}
            label={card.title}
            run={query.data ? { status: "done", result: query.data } : { status: "waiting" }}
          />
        )}
      </div>
    </section>
  );
}

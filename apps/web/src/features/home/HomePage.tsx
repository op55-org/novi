import "./home.css";
import { type Home, type Item, searchRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";
import { apiQuery, keptRead, useMe } from "../../api/index.ts";
import { anyToAskQuery, useOffersQuestion } from "../../app/building.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  LinkList,
  Loading,
  PageHeader,
  Skeleton,
} from "../../ui/index.ts";
import { ItemRow } from "../collections/ItemRow.tsx";

/**
 * Home: the dashboards others share first, then what the person opened,
 * or, for someone with nothing there, what was changed. Above them, while
 * an installation holds nothing but its sample data, the way to connect
 * more for whoever may.
 */
export function HomePage() {
  const me = useMe();
  // Read at each visit and kept for none: what was opened since is in it.
  const home = useQuery({ ...apiQuery(searchRoutes.home), staleTime: 0, gcTime: 0 });
  const kept = keptRead(home);
  const firstName = me.user.name.split(/\s+/)[0] ?? me.user.name;

  return (
    <Page title={t("Home")} unread={kept.unread}>
      <PageHeader title={t("Hello, {name}", { name: firstName })} />
      {kept.state === "pending" ? (
        <HomeLoading />
      ) : kept.state === "lost" ? (
        <ErrorState
          title={t("Novi could not load what is on Home")}
          error={kept.error}
          onRetry={kept.retry}
          retrying={kept.retrying}
        />
      ) : (
        <HomeContents home={kept.data} />
      )}
    </Page>
  );
}

function HomeContents({ home }: { home: Home }) {
  const builds = useOffersQuestion();
  // Not answered yet, nor failed once, now or before: what there is to press may still change.
  const { isPending, failureCount, errorUpdateCount } = useQuery(anyToAskQuery());
  const waits = isPending && failureCount + errorUpdateCount === 0;
  const { dashboards, opened, changed } = home;
  const nothing = dashboards.length + opened.length + changed.length === 0;
  // Only the starts below differ by whether the person may build a question.
  if ((nothing || home.connectData) && waits) return <HomeLoading />;
  return (
    <div className="home">
      {home.connectData ? <ConnectData builds={builds} /> : null}
      {dashboards.length > 0 ? (
        <Section
          title={t("Dashboards")}
          link={
            home.moreDashboards ? <Link to="/dashboards">{t("All dashboards")}</Link> : undefined
          }
          items={dashboards}
        />
      ) : null}
      {opened.length > 0 ? (
        <Section title={t("Recently opened")} items={opened} when={(item) => item.openedAt} />
      ) : null}
      {changed.length > 0 ? (
        <Section title={t("Recently changed")} items={changed} when={(item) => item.updatedAt} />
      ) : null}
      {!nothing || home.connectData ? null : builds ? (
        <EmptyState
          title={t("Ask your first question")}
          action={
            <ButtonLink to="/question/new" search={{}} variant="primary">
              {t("New question")}
            </ButtonLink>
          }
        />
      ) : (
        <EmptyState title={t("No dashboards yet.")} />
      )}
    </div>
  );
}

/** One of Home's lists, each thing with where it is and, where the list is about it, when. */
function Section<T extends Item>({
  title,
  link,
  items,
  when,
}: {
  title: string;
  link?: ReactNode;
  items: readonly T[];
  when?: (item: T) => string;
}) {
  const id = useId();
  return (
    <section className="home__section" aria-labelledby={id}>
      <div className="home__section-head">
        <h2 id={id}>{title}</h2>
        {link}
      </div>
      <LinkList label={title}>
        {items.map((item) => (
          <ItemRow
            key={`${item.type}:${item.id}`}
            item={item}
            when={when ? formatRelative(when(item)) : undefined}
          />
        ))}
      </LinkList>
    </section>
  );
}

/** The next step while there is nothing but the sample data: data of one's own. */
function ConnectData({ builds }: { builds: boolean }) {
  const me = useMe();
  return (
    <EmptyState
      title={t("Connect your data")}
      action={
        <>
          <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
            {t("Add a data source")}
          </ButtonLink>
          {me.can.uploadFiles ? (
            <ButtonLink to="/upload" search={{}}>
              {t("Upload a file")}
            </ButtonLink>
          ) : null}
          {builds ? (
            <ButtonLink to="/question/new" search={{}}>
              {t("New question")}
            </ButtonLink>
          ) : null}
        </>
      }
    />
  );
}

function HomeLoading() {
  return (
    <Loading label={t("Loading Home")}>
      <div className="app-list-skeleton">
        {[48, 36, 42].map((width) => (
          <div key={width}>
            <Skeleton width={16} height={16} />
            <Skeleton width={`${width}%`} />
          </div>
        ))}
      </div>
    </Loading>
  );
}

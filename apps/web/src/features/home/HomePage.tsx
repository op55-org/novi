import "./home.css";
import { datasourceRoutes, type Item, searchRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChartColumnBig, Database, Sparkles } from "lucide-react";
import { apiQuery, useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import { ButtonLink, EmptyState, ErrorState, Link, Loading, Skeleton } from "../../ui/index.ts";
import { collectionParam, itemIcon, itemKind } from "../collections/items.tsx";

/** Home: what the person opened recently; for someone new, the one obvious next step. */
export function HomePage() {
  const me = useMe();
  const recents = useQuery(apiQuery(searchRoutes.recents));
  const firstName = me.user.name.split(/\s+/)[0] ?? me.user.name;

  return (
    <Page title={t("Home")}>
      <div className="home__greeting">
        <h1>{t("Hello, {name}", { name: firstName })}</h1>
      </div>
      {recents.isPending ? (
        <Loading label={t("Loading recent items")}>
          <div className="home__skeleton">
            <Skeleton radius="card" />
            <Skeleton radius="card" />
            <Skeleton radius="card" />
          </div>
        </Loading>
      ) : recents.isError ? (
        <ErrorState
          title={t("Novi could not load what you opened recently")}
          error={recents.error}
          onRetry={() => void recents.refetch()}
          retrying={recents.isRefetching}
        />
      ) : recents.data.items.length === 0 ? (
        <GettingStarted />
      ) : (
        <section aria-labelledby="home-recents">
          <h2 className="home__section-title" id="home-recents">
            {t("Recently opened")}
          </h2>
          <ul className="home__recents">
            {recents.data.items.map((item) => (
              <li key={`${item.type}:${item.id}`}>
                <RecentItem item={item} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}

function RecentItem({ item }: { item: Item }) {
  const body = (
    <>
      <span className="home__recent-icon" aria-hidden>
        {itemIcon(item.type)}
      </span>
      <span className="home__recent-name">{item.name}</span>
      <span className="home__recent-meta">
        {itemKind(item.type)} · {t("changed {when}", { when: formatRelative(item.updatedAt) })}
      </span>
    </>
  );
  if (item.type === "collection") {
    return (
      <Link
        to="/collection/$id"
        params={{ id: collectionParam(item.id) }}
        className="home__recent"
        data-quiet=""
      >
        {body}
      </Link>
    );
  }
  if (item.type === "dashboard") {
    return (
      <Link to="/dashboard/$id" params={{ id: item.id }} className="home__recent" data-quiet="">
        {body}
      </Link>
    );
  }
  return (
    <Link to="/question/$id" params={{ id: item.id }} className="home__recent" data-quiet="">
      {body}
    </Link>
  );
}

/**
 * The first step for someone with nothing opened yet: an administrator
 * without a data source connects one; everyone else asks a question.
 */
function GettingStarted() {
  const me = useMe();
  const canConnect = me.isAdmin || me.can.manageDataSources;
  const sources = useQuery({ ...apiQuery(datasourceRoutes.list), enabled: canConnect });
  if (canConnect && sources.isPending) {
    return (
      <Loading>
        <Skeleton height={180} radius="card" />
      </Loading>
    );
  }
  const noData = canConnect && sources.data?.datasources.length === 0;
  return (
    <div className="home__start">
      {noData ? (
        <EmptyState
          icon={<Database />}
          tone="mimosa"
          title={t("Connect your data")}
          description={t(
            "Novi answers questions about the data in your databases. Connect one to begin: you need its address, a database name, and an account that can read it.",
          )}
          action={
            <ButtonLink to="/admin/datasources" variant="primary" icon={<Database />}>
              {t("Connect your data")}
            </ButtonLink>
          }
        />
      ) : (
        <EmptyState
          icon={<Sparkles />}
          tone="mimosa"
          title={t("Ask your first question")}
          description={t(
            "Pick a table and Novi shows what is in it. Then sum, group, filter, and chart it, without writing SQL. What you open shows up here.",
          )}
          action={
            <>
              <ButtonLink
                to="/question/new"
                search={{}}
                variant="primary"
                icon={<ChartColumnBig />}
              >
                {t("Ask a question")}
              </ButtonLink>
              <ButtonLink to="/browse">{t("Browse data")}</ButtonLink>
            </>
          }
        />
      )}
    </div>
  );
}
